import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  canonicalFactsQuerySchema,
  contextSchema,
  capturePreviewRequestSchema,
  knowledgePackResolveSchema,
  extractionRequestSchema,
  memorySuppressionListQuerySchema,
  feedbackListQuerySchema,
  idSchema,
  listMemoriesQuerySchema,
  searchSchema,
} from '../contracts.js';
import {
  memoryCorrectionSchema,
  memoryCreateRequestSchema,
  evidenceSourceRequestSchema,
  memoryConflictOpenSchema,
  memoryConflictResolveSchema,
  rejectionFeedbackSchema,
  retrievalFeedbackSchema,
  memoryReviewActionSchema,
  memorySuppressionWriteSchema,
  knowledgePackWriteSchema,
  canonicalFactKeySchema,
  canonicalFactWriteSchema,
  MemoryRevisionConflict,
  type ConnectorIdentity,
  type MemoryRecord,
  type MemoryProposal,
  type KnowledgePackDefinition,
} from '../memory/types.js';
import { InferenceUnavailableError } from '../inference/ollama.js';
import { MemoryProposalSuppressed } from '../memory/suppression.js';
import { InferenceBusyError } from '../inference/concurrency-gate.js';
import type { RouteContext } from './context.js';

/** Compatibility policy: only operations that historically used memory grants
 * continue accepting them. Corpus reads always require document:read. */
function authorizedDocumentScopes(identity: ConnectorIdentity, action: 'read' | 'write' | 'delete' | 'manage'): string[] {
  const current = `document:${action}:`;
  const legacy = action === 'write' ? 'memory:write:' : action === 'delete' ? 'memory:delete:' : null;
  return [...new Set(identity.scopes.flatMap((grant) => {
    if (grant.startsWith(current)) return [grant.slice(current.length)];
    return legacy && grant.startsWith(legacy) ? [grant.slice(legacy.length)] : [];
  }))];
}

function suppressionConfigError(error: unknown): boolean {
  return error instanceof Error && (error.message === 'suppression_key_unavailable' || error.message === 'suppression_key_mismatch');
}

/** Memory routes: CRUD/list/search/context/confirm/reject/review/versions/sources,
 * suppressions, conflicts, feedback, maintenance, canonical facts, knowledge packs. */
export async function memoryRoutes(app: FastifyInstance, context: RouteContext): Promise<void> {
  const { telemetry, inferenceGate, options,
    observedRevision, idempotencyKey, payloadDigest, requireCapability, recall,
    embedRecordBestEffort, embedQueryBestEffort } = context;

  app.post('/v1/memories', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = memoryCreateRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (!request.sapiensIdentity.scopes.includes(`memory:write:${parsed.data.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const key = idempotencyKey(request);
    if (key === 'invalid') return reply.code(400).send({ error: 'invalid_idempotency_key' });
    let operationId: string | undefined;
    if (key) {
      if (!options.repository.startClientOperation || !options.repository.completeClientOperation) return reply.code(503).send({ error: 'operation_ledger_unavailable' });
      const started = await options.repository.startClientOperation({ client: request.sapiensIdentity.client, key: createHash('sha256').update(key).digest('hex'),
        operation: 'memory.create', scope: parsed.data.scope, payloadSha256: payloadDigest(parsed.data) });
      if (started.conflict) return reply.code(409).send({ error: 'idempotency_key_conflict' });
      operationId = started.operation.id;
      if (!started.created) {
        if (started.operation.status === 'complete') return reply.code(200).send(started.operation.result);
        return reply.code(202).send({ operationId, status: started.operation.status, statusUrl: `/v1/operations/${operationId}` });
      }
    }
    let record: MemoryRecord;
    try {
      record = await options.repository.propose({ ...parsed.data, source: { ...parsed.data.source, client: request.sapiensIdentity.client } });
      await embedRecordBestEffort(record);
      if (operationId) await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'complete', record);
    } catch (error) {
      if (error instanceof MemoryProposalSuppressed) {
        if (operationId) await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'failed',
          { error: 'proposal_suppressed', reason: 'owner_policy', ruleKind: error.kind });
        return reply.code(409).send({ error: 'proposal_suppressed', reason: 'owner_policy', ruleKind: error.kind,
          message: 'An owner-authored suppression rule prevents this proposal in the requested scope.' });
      }
      if (suppressionConfigError(error)) {
        if (operationId) await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'failed', { error: 'suppression_unavailable' });
        return reply.code(503).send({ error: 'suppression_unavailable' });
      }
      if (operationId) {
        await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'failed', { error: 'operation_failed' });
        return reply.code(500).send({ error: 'operation_failed', operationId });
      }
      throw error;
    }
    return reply.code(201).send(record);
  });

  app.post('/v1/memories/capture-preview', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = capturePreviewRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    const { scope, source, selectedText } = parsed.data;
    if (!request.sapiensIdentity.scopes.includes(`memory:infer:${scope}`) || !request.sapiensIdentity.scopes.includes(`memory:write:${scope}`)) {
      return reply.code(403).send({ error: 'forbidden_scope' });
    }
    if (options.repository.isInferenceAllowed && !await options.repository.isInferenceAllowed(scope)) return reply.code(403).send({ error: 'inference_disabled' });
    if (!options.inference) return reply.code(503).send({ error: 'inference_unavailable' });
    if (!options.repository.checkMemorySuppression) return reply.code(503).send({ error: 'suppression_unavailable' });
    try {
      const candidates = await inferenceGate.run(() => options.inference!.extract(selectedText), request.sapiensIdentity.client);
      const reviewed = await Promise.all(candidates.map(async (candidate) => {
        const proposal: MemoryProposal = { ...candidate, scope, source: { ...source, client: request.sapiensIdentity!.client } };
        const suppression = await options.repository.checkMemorySuppression!(proposal);
        return suppression ? null : { ...candidate, scope, source: { ...source } };
      }));
      const items = reviewed.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
      const suppressedCandidates = reviewed.length - items.length;
      return reply.send({ status: 'preview_only', scope, items, suppressedCandidates,
        ...(suppressedCandidates ? { suppressionNotice: 'owner_policy' } : {}) });
    } catch (error) {
      if (error instanceof InferenceBusyError) return reply.code(503).send({ error: 'inference_busy' });
      if (error instanceof InferenceUnavailableError) return reply.code(503).send({ error: 'inference_unavailable' });
      if (suppressionConfigError(error)) return reply.code(503).send({ error: 'suppression_unavailable' });
      throw error;
    }
  });

  app.get('/v1/memory-suppressions', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = memorySuppressionListQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    const { scope } = parsed.data;
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.listMemorySuppressions) return reply.code(503).send({ error: 'suppression_unavailable' });
    return reply.send({ scope, items: await options.repository.listMemorySuppressions(scope) });
  });

  app.post('/v1/memory-suppressions', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = memorySuppressionWriteSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${parsed.data.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.addMemorySuppression) return reply.code(503).send({ error: 'suppression_unavailable' });
    try { return reply.code(201).send(await options.repository.addMemorySuppression(parsed.data, request.sapiensIdentity.client)); }
    catch (error) { if (suppressionConfigError(error)) return reply.code(503).send({ error: 'suppression_unavailable' }); throw error; }
  });

  app.delete<{ Params: { id: string } }>('/v1/memory-suppressions/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsedId = idSchema.safeParse(request.params.id);
    const parsedQuery = memorySuppressionListQuerySchema.safeParse(request.query);
    if (!parsedId.success || !parsedQuery.success) return reply.code(400).send({ error: 'validation_failed' });
    const { scope } = parsedQuery.data;
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.revokeMemorySuppression) return reply.code(503).send({ error: 'suppression_unavailable' });
    const revoked = await options.repository.revokeMemorySuppression(parsedId.data, scope, request.sapiensIdentity.client);
    return revoked ? reply.send(revoked) : reply.code(404).send({ error: 'not_found' });
  });

  app.post('/v1/memories/extract', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = extractionRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (!request.sapiensIdentity.scopes.includes(`memory:infer:${parsed.data.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (options.repository.isInferenceAllowed && !await options.repository.isInferenceAllowed(parsed.data.scope)) return reply.code(403).send({ error: 'inference_disabled' });
    if (!options.inference) return reply.code(503).send({ error: 'inference_unavailable' });
    const key = idempotencyKey(request);
    if (key === 'invalid') return reply.code(400).send({ error: 'invalid_idempotency_key' });
    let operationId: string | undefined;
    if (key) {
      if (!options.repository.startClientOperation || !options.repository.completeClientOperation) return reply.code(503).send({ error: 'operation_ledger_unavailable' });
      const started = await options.repository.startClientOperation({ client: request.sapiensIdentity.client, key: createHash('sha256').update(key).digest('hex'),
        operation: 'memory.extract', scope: parsed.data.scope, payloadSha256: payloadDigest(parsed.data) });
      if (started.conflict) return reply.code(409).send({ error: 'idempotency_key_conflict' });
      operationId = started.operation.id;
      if (!started.created) {
        if (started.operation.status === 'complete' || started.operation.status === 'partial' || started.operation.status === 'failed') return reply.code(started.operation.status === 'partial' ? 207 : started.operation.status === 'failed' ? 503 : 200).send(started.operation.result);
        return reply.code(202).send({ operationId, status: started.operation.status, statusUrl: `/v1/operations/${operationId}` });
      }
    }
    try {
      const candidates = await inferenceGate.run(() => options.inference!.extract(parsed.data.text), request.sapiensIdentity.client);
      const settled = await Promise.allSettled(candidates.map((candidate) => options.repository.propose({
        ...candidate,
        scope: parsed.data.scope,
        source: {
          type: parsed.data.source.type,
          client: request.sapiensIdentity!.client,
          ...(parsed.data.source.reference ? { reference: parsed.data.source.reference } : {}),
          ...(parsed.data.source.capturedAt ? { capturedAt: parsed.data.source.capturedAt } : {}),
        },
      })));
      const proposals = settled.flatMap((item) => item.status === 'fulfilled' ? [item.value] : []);
      const suppressedCandidates = settled.filter((item) => item.status === 'rejected' && item.reason instanceof MemoryProposalSuppressed).length;
      const suppressionUnavailable = settled.some((item) => item.status === 'rejected' && suppressionConfigError(item.reason));
      if (suppressionUnavailable) {
        if (operationId) await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'failed', { error: 'suppression_unavailable' });
        return reply.code(503).send({ error: 'suppression_unavailable' });
      }
      const failureCount = settled.length - proposals.length - suppressedCandidates;
      await Promise.all(proposals.map((proposal) => embedRecordBestEffort(proposal)));
      const result = { items: proposals, failedCandidates: failureCount, suppressedCandidates,
        ...(suppressedCandidates ? { suppressionNotice: 'owner_policy' } : {}), operationId: operationId ?? null,
        status: failureCount ? 'partial' : 'complete' };
      if (operationId) await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, failureCount ? 'partial' : 'complete', result);
      return reply.code(failureCount ? 207 : 201).send(result);
    } catch (error) {
      if (error instanceof InferenceBusyError) {
        telemetry.increment('inference_busy');
        if (operationId) await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'failed', { error: 'inference_busy' });
        return reply.code(503).send({ error: 'inference_busy', ...(operationId ? { operationId } : {}) });
      }
      if (error instanceof InferenceUnavailableError) {
        telemetry.increment('inference_failure');
        if (operationId) await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'failed', { error: 'inference_unavailable' });
        return reply.code(503).send({ error: 'inference_unavailable', ...(operationId ? { operationId } : {}) });
      }
      if (operationId) {
        await options.repository.completeClientOperation!(operationId, request.sapiensIdentity.client, 'failed', { error: 'operation_failed' });
        return reply.code(500).send({ error: 'operation_failed', operationId });
      }
      throw error;
    }
  });

  app.get('/v1/memories', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const allowedScopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = listMemoriesQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (parsed.data.scope && !allowedScopes.includes(parsed.data.scope)) return reply.code(403).send({ error: 'forbidden_scope' });
    return reply.send(await options.repository.list(parsed.data, allowedScopes));
  });

  app.get<{ Params: { id: string } }>('/v1/memories/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const allowedScopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const record = await options.repository.get(id.data, allowedScopes);
    return record ? reply.send(record) : reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string } }>('/v1/memories/:id/sources', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:write:')).map((scope) => scope.slice('memory:write:'.length));
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = evidenceSourceRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (parsed.data.documentId) {
      const documentScopes = authorizedDocumentScopes(request.sapiensIdentity, 'read');
      if (!documentScopes.length) return reply.code(403).send({ error: 'forbidden_document_scope' });
      // Repository additionally binds the source document to the memory scope.
    }
    if (!options.repository.addEvidenceSource) return reply.code(503).send({ error: 'evidence_storage_unavailable' });
    try {
      const sourceId = await options.repository.addEvidenceSource(id.data, scopes, parsed.data, request.sapiensIdentity.client);
      return sourceId ? reply.code(201).send({ sourceId }) : reply.code(404).send({ error: 'not_found' });
    } catch (error) {
      if (error instanceof Error && error.message === 'evidence_document_version_unavailable') return reply.code(409).send({ error: error.message });
      throw error;
    }
  });

  app.get<{ Querystring: { status?: string } }>('/v1/memory-conflicts', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    const status = request.query.status;
    if (status && status !== 'unresolved' && status !== 'resolved') return reply.code(400).send({ error: 'validation_failed' });
    if (!options.repository.listMemoryConflicts) return reply.code(503).send({ error: 'conflict_storage_unavailable' });
    return reply.send({ items: await options.repository.listMemoryConflicts(scopes, status as 'unresolved' | 'resolved' | undefined) });
  });

  app.post('/v1/memory-conflicts', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = memoryConflictOpenSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:approve:')).map((scope) => scope.slice('memory:approve:'.length));
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.openMemoryConflict) return reply.code(503).send({ error: 'conflict_storage_unavailable' });
    const groupId = await options.repository.openMemoryConflict(parsed.data.memoryIds, scopes, request.sapiensIdentity.client, parsed.data.note);
    return groupId ? reply.code(201).send({ groupId }) : reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string } }>('/v1/memory-conflicts/:id/resolve', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    const parsed = memoryConflictResolveSchema.safeParse(request.body);
    if (!id.success || !parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.success ? undefined : parsed.error.issues });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:approve:')).map((scope) => scope.slice('memory:approve:'.length));
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.resolveMemoryConflict) return reply.code(503).send({ error: 'conflict_storage_unavailable' });
    const resolved = await options.repository.resolveMemoryConflict(id.data, parsed.data.selectedMemoryId, scopes,
      request.sapiensIdentity.client, parsed.data.note, parsed.data.validFrom, parsed.data.validUntil ?? null);
    return resolved ? reply.send({ status: 'resolved' }) : reply.code(404).send({ error: 'not_found_or_unresolved' });
  });

  app.get<{ Params: { id: string } }>('/v1/memories/:id/versions', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const allowedScopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const versions = await options.repository.versions(id.data, allowedScopes);
    return versions ? reply.send({ items: versions }) : reply.code(404).send({ error: 'not_found' });
  });

  app.post('/v1/maintenance/expire', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:approve:')).map((scope) => scope.slice('memory:approve:'.length));
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const expiredCount = await options.repository.expireDue(request.sapiensIdentity.client, scopes);
    return reply.send({ expiredCount });
  });

  app.post('/v1/maintenance/reindex', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:approve:')).map((scope) => scope.slice('memory:approve:'.length));
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    if (
      !options.embedding
      || !options.repository.ensureEmbeddingProfile
      || !options.repository.listMemoriesMissingEmbedding
      || !options.repository.setMemoryEmbedding
      || !options.repository.listChunksMissingEmbedding
      || !options.repository.setChunkEmbedding
      || !options.repository.enqueueEmbeddingBackfill
    ) {
      return reply.code(503).send({ error: 'embedding_unavailable' });
    }
    try {
      const job = await options.repository.enqueueEmbeddingBackfill(scopes);
      return reply.code(202).send({ jobId: job.id, status: job.status, kind: job.kind });
    } catch (error) {
      if (error instanceof InferenceUnavailableError) return reply.code(503).send({ error: 'embedding_unavailable' });
      throw error;
    }
  });

  app.post('/v1/memories/search', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const allowedScopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = searchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (parsed.data.scope && !allowedScopes.includes(parsed.data.scope)) return reply.code(403).send({ error: 'forbidden_scope' });
    if ((parsed.data.mode === 'recent' || parsed.data.fallback === 'recent') && !requireCapability(reply, 'recent', 'recall_unavailable')) return;
    const result = await recall(reply, parsed.data.query, parsed.data.limit, parsed.data.scope ? [parsed.data.scope] : allowedScopes,
      request.sapiensIdentity.client, parsed.data.mode, parsed.data.fallback);
    if (result === undefined) return;
    return reply.send(result);
  });

  app.post('/v1/context', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = contextSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (!request.sapiensIdentity.scopes.includes(`memory:read:${parsed.data.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const documentScopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('document:read:')).map((scope) => scope.slice('document:read:'.length));
    if (parsed.data.includeDocuments && !documentScopes.includes(parsed.data.scope)) return reply.code(403).send({ error: 'forbidden_document_scope' });
    const recentForFallback = parsed.data.fallback === 'recent' ? requireCapability(reply, 'recent', 'recall_unavailable') : undefined;
    if (parsed.data.fallback === 'recent' && !recentForFallback) return;
    const searchDocuments = parsed.data.includeDocuments ? requireCapability(reply, 'searchDocuments', 'document_search_unavailable') : undefined;
    if (parsed.data.includeDocuments && !searchDocuments) return;
    const timeSnapshot = new Date().toISOString();
    const timeSnapshotMs = Date.parse(timeSnapshot);
    const embedding = await embedQueryBestEffort(parsed.data.query, [parsed.data.scope], request.sapiensIdentity.client);
    let memoryItems = (await options.repository.search(parsed.data.query, parsed.data.limit, [parsed.data.scope], embedding))
      .filter((item) => item.scope === parsed.data.scope && item.status === 'confirmed'
        && Date.parse(item.validFrom) <= timeSnapshotMs
        && (!item.validUntil || Date.parse(item.validUntil) > timeSnapshotMs));
    let fallbackUsed = false;
    let recallMode: 'query' | 'recent' = 'query';
    if (!memoryItems.length && parsed.data.fallback === 'recent' && recentForFallback) {
      memoryItems = (await recentForFallback(parsed.data.limit, [parsed.data.scope]))
        .filter((item) => item.scope === parsed.data.scope && item.status === 'confirmed'
          && Date.parse(item.validFrom) <= timeSnapshotMs
          && (!item.validUntil || Date.parse(item.validUntil) > timeSnapshotMs));
      fallbackUsed = true;
      recallMode = 'recent';
    }
    const documentHits = parsed.data.includeDocuments && searchDocuments
      ? (await searchDocuments(parsed.data.query, parsed.data.documentLimit, [parsed.data.scope], embedding))
        .filter((item) => item.scope === parsed.data.scope)
      : [];
    const memoryCandidates = memoryItems.map((item) => ({
      ...item,
      channel: 'memory' as const,
      evidenceVersion: `revision:${item.revision}`,
      selectionReason: fallbackUsed ? 'recent_fallback' as const : 'query_relevance' as const,
    }));
    const documentCandidates = documentHits.map((item) => ({
      ...item,
      channel: 'document' as const,
      evidenceVersion: `generation:${item.generation};sha256:${item.contentSha256}`,
      selectionReason: 'query_relevance' as const,
    }));
    const canonicalFacts =
      parsed.data.includeCanonical && options.repository.listCanonicalFacts
        ? await options.repository.listCanonicalFacts(parsed.data.scope, { alwaysIncludeOnly: true })
        : [];
    const contextTextParts = [`## Sapiens context (as of: ${timeSnapshot})`];
    const selectedMemoryIds = new Set<string>();
    const selectedChunkIds = new Set<string>();
    const omittedCounts = { memories: 0, documents: 0 };
    const includedCanonicalFacts: typeof canonicalFacts = [];
    const formatMemory = (item: (typeof memoryCandidates)[number]) => `- [memory ${item.topic}; ${item.horizon}; ${item.selectionReason}; revision ${item.revision}; id ${item.id}] ${item.content}`;
    const formatDocument = (item: (typeof documentCandidates)[number]) => `- [document ${item.documentTitle}; document ${item.documentId}; chunk ${item.chunkId}; ordinal ${item.ordinal}; ${item.selectionReason}; ${item.evidenceVersion}; locator ${JSON.stringify(item.locator)}] ${item.textContent}`;
    let usedTokens = Buffer.byteLength(contextTextParts[0]!);
    if (canonicalFacts.length > 0) {
      const canonicalHeader = '## Canonical facts (verified, verbatim)';
      const headerSize = Buffer.byteLength(`\n${canonicalHeader}`);
      if (usedTokens + headerSize <= parsed.data.tokenBudget) {
        contextTextParts.push(canonicalHeader);
        usedTokens += headerSize;
        for (const fact of canonicalFacts) {
          const line = `- [canonical ${fact.factKey}; revision ${fact.revision}] ${fact.valueText}`;
          const size = Buffer.byteLength(`\n${line}`);
          if (usedTokens + size > parsed.data.tokenBudget) break;
          contextTextParts.push(line);
          usedTokens += size;
          includedCanonicalFacts.push(fact);
        }
      }
    }
    for (const item of memoryCandidates) {
      const line = formatMemory(item);
      const size = Buffer.byteLength(`\n${line}`);
      if (usedTokens + size > parsed.data.tokenBudget) { omittedCounts.memories++; continue; }
      contextTextParts.push(line);
      usedTokens += size;
      selectedMemoryIds.add(item.id);
    }
    for (const item of documentCandidates) {
      const line = formatDocument(item);
      const size = Buffer.byteLength(`\n${line}`);
      if (usedTokens + size > parsed.data.tokenBudget) { omittedCounts.documents++; continue; }
      contextTextParts.push(line);
      usedTokens += size;
      selectedChunkIds.add(item.chunkId);
    }
    const contextText = contextTextParts.join('\n');
    return reply.send({
      purpose: parsed.data.purpose,
      scope: parsed.data.scope,
      ...(options.repository.listCanonicalFacts ? { canonicalFacts: includedCanonicalFacts } : {}),
      items: memoryCandidates.filter((item) => selectedMemoryIds.has(item.id)),
      documents: documentCandidates.filter((item) => selectedChunkIds.has(item.chunkId)),
      sourceIds: memoryCandidates.filter((item) => selectedMemoryIds.has(item.id)).map((item) => item.id),
      contextText,
      timeSnapshot,
      fallbackUsed,
      recallMode,
      budget: { requestedTokens: parsed.data.tokenBudget, usedTokens, tokenizer: 'utf8-byte-upper-bound-v1', estimationMarginTokens: 0 },
      candidateCounts: { memories: memoryCandidates.length, documents: documentCandidates.length },
      omittedCounts,
    });
  });

  app.get('/v1/facts/canonical', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = canonicalFactsQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (!request.sapiensIdentity.scopes.includes(`memory:read:${parsed.data.scope}`)) {
      return reply.code(403).send({ error: 'forbidden_scope' });
    }
    if (!options.repository.listCanonicalFacts) {
      return reply.code(503).send({ error: 'canonical_facts_unavailable' });
    }
    let keys: string[] | undefined;
    if (parsed.data.keys) {
      const rawKeys = [...new Set(parsed.data.keys.split(',').map((k) => k.trim()).filter(Boolean))];
      for (const k of rawKeys) {
        if (!canonicalFactKeySchema.safeParse(k).success) {
          return reply.code(400).send({ error: 'validation_failed', details: [{ message: `Invalid factKey: ${k}` }] });
        }
      }
      keys = rawKeys;
    }
    const items = await options.repository.listCanonicalFacts(parsed.data.scope, {
      ...(keys ? { keys } : {}),
      ...(parsed.data.alwaysIncludeOnly !== undefined ? { alwaysIncludeOnly: parsed.data.alwaysIncludeOnly } : {}),
    });
    const facts: Record<string, {
      value: string;
      valueJson: Record<string, unknown>;
      revision: number;
      validFrom: string;
      alwaysInclude: boolean;
      verified: true;
    }> = {};
    for (const item of items) {
      facts[item.factKey] = {
        value: item.valueText,
        valueJson: item.valueJson,
        revision: item.revision,
        validFrom: item.validFrom,
        alwaysInclude: item.alwaysInclude,
        verified: true,
      };
    }
    const missingKeys = (keys ?? []).filter((k) => !(k in facts));
    return reply.send({
      scope: parsed.data.scope,
      groundingPolicy: 'strict_verbatim',
      facts,
      items,
      missingKeys,
      timeSnapshot: new Date().toISOString(),
    });
  });

  app.put<{ Params: { factKey: string } }>('/v1/facts/canonical/:factKey', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsedKey = canonicalFactKeySchema.safeParse(request.params.factKey);
    if (!parsedKey.success) return reply.code(400).send({ error: 'validation_failed', details: parsedKey.error.issues });
    const parsedBody = canonicalFactWriteSchema.safeParse(request.body);
    if (!parsedBody.success) return reply.code(400).send({ error: 'validation_failed', details: parsedBody.error.issues });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${parsedBody.data.scope}`)) {
      return reply.code(403).send({ error: 'forbidden_scope' });
    }
    if (!options.repository.upsertCanonicalFact) {
      return reply.code(503).send({ error: 'canonical_facts_unavailable' });
    }
    const fact = await options.repository.upsertCanonicalFact(parsedKey.data, parsedBody.data, request.sapiensIdentity.client);
    return reply.code(200).send({ fact });
  });

  app.delete<{ Params: { factKey: string }; Querystring: { scope?: string } }>('/v1/facts/canonical/:factKey', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsedKey = canonicalFactKeySchema.safeParse(request.params.factKey);
    if (!parsedKey.success) return reply.code(400).send({ error: 'validation_failed', details: parsedKey.error.issues });
    const scope = (request.query?.scope ?? 'personal').trim() || 'personal';
    if (!request.sapiensIdentity.scopes.includes(`memory:delete:${scope}`)) {
      return reply.code(403).send({ error: 'forbidden_scope' });
    }
    if (!options.repository.deleteCanonicalFact) {
      return reply.code(503).send({ error: 'canonical_facts_unavailable' });
    }
    const deleted = await options.repository.deleteCanonicalFact(scope, parsedKey.data, request.sapiensIdentity.client);
    if (!deleted) return reply.code(404).send({ error: 'not_found' });
    return reply.code(204).send();
  });

  const canManageKnowledgePack = (identity: ConnectorIdentity, pack: Pick<KnowledgePackDefinition, 'memoryScopes' | 'documentScopes'>) =>
    pack.memoryScopes.every((scope) => identity.scopes.includes(`memory:approve:${scope}`)) &&
    pack.documentScopes.every((scope) => identity.scopes.includes(`document:manage:${scope}`));

  app.put('/v1/knowledge-packs', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = knowledgePackWriteSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (!canManageKnowledgePack(request.sapiensIdentity, parsed.data)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.upsertKnowledgePack) return reply.code(503).send({ error: 'knowledge_pack_unavailable' });
    return reply.code(200).send(await options.repository.upsertKnowledgePack(parsed.data, request.sapiensIdentity.client));
  });

  app.delete<{ Params: { id: string } }>('/v1/knowledge-packs/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsedId = idSchema.safeParse(request.params.id);
    if (!parsedId.success) return reply.code(400).send({ error: 'validation_failed' });
    const getKnowledgePack = requireCapability(reply, 'getKnowledgePack', 'knowledge_pack_unavailable');
    const deleteKnowledgePack = requireCapability(reply, 'deleteKnowledgePack', 'knowledge_pack_unavailable');
    if (!getKnowledgePack || !deleteKnowledgePack) return;
    const pack = await getKnowledgePack(parsedId.data);
    if (!pack) return reply.code(404).send({ error: 'not_found' });
    if (!canManageKnowledgePack(request.sapiensIdentity, pack)) return reply.code(403).send({ error: 'forbidden_scope' });
    return (await deleteKnowledgePack(parsedId.data, request.sapiensIdentity.client))
      ? reply.code(204).send() : reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string } }>('/v1/knowledge-packs/:id/resolve', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsedId = idSchema.safeParse(request.params.id);
    const parsed = knowledgePackResolveSchema.safeParse(request.body);
    if (!parsedId.success || !parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.success ? undefined : parsed.error.issues });
    const getKnowledgePack = requireCapability(reply, 'getKnowledgePack', 'knowledge_pack_unavailable');
    if (!getKnowledgePack) return;
    const pack = await getKnowledgePack(parsedId.data);
    if (!pack) return reply.code(404).send({ error: 'not_found' });
    if (!pack.memoryScopes.every((scope) => request.sapiensIdentity!.scopes.includes(`memory:read:${scope}`)) ||
        !pack.documentScopes.every((scope) => request.sapiensIdentity!.scopes.includes(`document:read:${scope}`))) {
      return reply.code(403).send({ error: 'forbidden_scope' });
    }
    const packSearch = requireCapability(reply, 'search', 'context_unavailable');
    const packSearchDocuments = requireCapability(reply, 'searchDocuments', 'context_unavailable');
    if (!packSearch || !packSearchDocuments) return;
    const recentForFallback = pack.fallback === 'recent' ? requireCapability(reply, 'recent', 'recall_unavailable') : undefined;
    if (pack.fallback === 'recent' && !recentForFallback) return;
    const timeSnapshot = new Date().toISOString();
    const timeSnapshotMs = Date.parse(timeSnapshot);
    const sourceScopes = [...pack.memoryScopes, ...pack.documentScopes];
    const embedding = await embedQueryBestEffort(parsed.data.query, sourceScopes, request.sapiensIdentity.client);
    let memories = (await options.repository.search(parsed.data.query, pack.memoryLimit, pack.memoryScopes, embedding))
      .filter((item) => pack.memoryScopes.includes(item.scope) && item.status === 'confirmed' && Date.parse(item.validFrom) <= timeSnapshotMs
        && (!item.validUntil || Date.parse(item.validUntil) > timeSnapshotMs));
    let fallbackUsed = false;
    if (!memories.length && pack.fallback === 'recent' && recentForFallback) {
      memories = (await recentForFallback(pack.memoryLimit, pack.memoryScopes))
        .filter((item) => pack.memoryScopes.includes(item.scope) && item.status === 'confirmed' && Date.parse(item.validFrom) <= timeSnapshotMs
          && (!item.validUntil || Date.parse(item.validUntil) > timeSnapshotMs));
      fallbackUsed = true;
    }
    const documents = (await packSearchDocuments(parsed.data.query, pack.documentLimit, pack.documentScopes, embedding))
      .filter((item) => pack.documentScopes.includes(item.scope));
    const items = memories.map((item) => ({ ...item, channel: 'memory' as const, evidenceVersion: `revision:${item.revision}`,
      selectionReason: fallbackUsed ? 'recent_fallback' as const : 'query_relevance' as const }));
    const citations = documents.map((item) => ({ ...item, channel: 'document' as const,
      evidenceVersion: `generation:${item.generation};sha256:${item.contentSha256}`, selectionReason: 'query_relevance' as const }));
    const contextTextParts = ['## Sapiens curated context'];
    const includedMemoryIds = new Set<string>();
    const includedChunkIds = new Set<string>();
    const omittedCounts = { memories: 0, documents: 0 };
    const memoryLine = (item: (typeof items)[number]) => `- [memory scope=${item.scope}; id=${item.id}; revision=${item.revision}; ${item.selectionReason}] ${item.content}`;
    const documentLine = (item: (typeof citations)[number]) => `- [document scope=${item.scope}; document=${item.documentId}; chunk=${item.chunkId}; generation=${item.generation}; sha256=${item.contentSha256}; locator=${JSON.stringify(item.locator)}] ${item.textContent}`;
    let usedBytes = Buffer.byteLength(contextTextParts[0]!);
    for (const item of items) {
      const line = memoryLine(item);
      const bytes = Buffer.byteLength(`\n${line}`);
      if (usedBytes + bytes > pack.maxContextBytes) { omittedCounts.memories++; continue; }
      contextTextParts.push(line); usedBytes += bytes; includedMemoryIds.add(item.id);
    }
    for (const item of citations) {
      const line = documentLine(item);
      const bytes = Buffer.byteLength(`\n${line}`);
      if (usedBytes + bytes > pack.maxContextBytes) { omittedCounts.documents++; continue; }
      contextTextParts.push(line); usedBytes += bytes; includedChunkIds.add(item.chunkId);
    }
    return reply.send({ pack: { id: pack.id, kind: pack.kind, externalId: pack.externalId, label: pack.label, version: pack.version },
      purpose: parsed.data.purpose, timeSnapshot, contextText: contextTextParts.join('\n'),
      budget: { maxContextBytes: pack.maxContextBytes, usedBytes, metric: 'utf8-bytes' },
      scopes: { memories: pack.memoryScopes, documents: pack.documentScopes },
      items: items.filter((item) => includedMemoryIds.has(item.id)),
      documents: citations.filter((item) => includedChunkIds.has(item.chunkId)),
      sourceIds: items.filter((item) => includedMemoryIds.has(item.id)).map((item) => item.id),
      citationIds: citations.filter((item) => includedChunkIds.has(item.chunkId)).map((item) => item.chunkId), omittedCounts });
  });

  app.patch<{ Params: { id: string } }>('/v1/memories/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    let scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:write:')).map((scope) => scope.slice('memory:write:'.length));
    const editMode = request.headers['x-sapiens-edit-mode'];
    if (editMode !== undefined && editMode !== 'owner' && editMode !== 'review') return reply.code(400).send({ error: 'invalid_edit_mode' });
    if (editMode === 'owner') scopes = scopes.filter((scope) => request.sapiensIdentity!.scopes.includes(`memory:edit-confirmed:${scope}`));
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const id = idSchema.safeParse(request.params.id);
    const correction = memoryCorrectionSchema.safeParse(request.body);
    if (!id.success || !correction.success) return reply.code(400).send({ error: 'validation_failed' });
    const revision = observedRevision(request);
    const current = await options.repository.get(id.data, scopes);
    if (current?.revision !== undefined && revision.expectedRevision !== undefined && current.revision !== revision.expectedRevision) return reply.code(409).send({ error: 'memory_revision_conflict' });
    if (current?.status === 'confirmed' && editMode !== 'owner') return reply.code(403).send({ error: 'confirmed_edit_forbidden' });
    const updated = await options.repository.correct(id.data, correction.data, request.sapiensIdentity.client, scopes, { ...revision, ownerDirect: editMode === 'owner' });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    await embedRecordBestEffort(updated);
    return reply.send(updated);
  });

  app.delete<{ Params: { id: string } }>('/v1/memories/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:delete:')).map((scope) => scope.slice('memory:delete:'.length));
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const receipt = await options.repository.forget(id.data, request.sapiensIdentity.client, scopes);
    return receipt ? reply.send(receipt) : reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string } }>('/v1/memories/:id/confirm', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:approve:')).map((scope) => scope.slice('memory:approve:'.length));
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const updated = await options.repository.transition(id.data, 'confirmed', request.sapiensIdentity.client, scopes, observedRevision(request));
    return updated ? reply.send(updated) : reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string } }>('/v1/memories/:id/reject', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:approve:')).map((scope) => scope.slice('memory:approve:'.length));
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const feedback = request.body === undefined ? undefined : rejectionFeedbackSchema.safeParse(request.body);
    if (feedback && !feedback.success) return reply.code(400).send({ error: 'validation_failed', details: feedback.error.issues });
    const feedbackOption = feedback?.success
      ? { feedback: { label: feedback.data.label, ...(feedback.data.note !== undefined ? { note: feedback.data.note } : {}) } }
      : {};
    const updated = await options.repository.transition(id.data, 'rejected', request.sapiensIdentity.client, scopes, {
      ...observedRevision(request), ...feedbackOption,
    });
    return updated ? reply.send(updated) : reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string } }>('/v1/memories/:id/review', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    const parsed = memoryReviewActionSchema.safeParse(request.body);
    if (!id.success || !parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.success ? undefined : parsed.error.issues });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:approve:')).map((scope) => scope.slice('memory:approve:'.length));
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.updateMemoryReview) return reply.code(503).send({ error: 'review_unavailable' });
    try {
      const updated = await options.repository.updateMemoryReview(id.data, parsed.data.action, parsed.data.reviewDueAt,
        request.sapiensIdentity.client, scopes, observedRevision(request));
      return updated ? reply.send(updated) : reply.code(404).send({ error: 'not_found_or_not_confirmed' });
    } catch (error) {
      if (error instanceof Error && ['review_due_must_be_future','review_after_memory_expiry'].includes(error.message)) return reply.code(400).send({ error: error.message });
      if (error instanceof Error && error.message === 'memory_review_policy_disabled') return reply.code(409).send({ error: error.message });
      if (error instanceof MemoryRevisionConflict) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });

  app.get<{ Querystring: { limit?: string } }>('/v1/memory-feedback', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const query = feedbackListQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    const limit = query.data.limit;
    if (!options.repository.listFeedback) return reply.code(503).send({ error: 'feedback_storage_unavailable' });
    return reply.send({ items: await options.repository.listFeedback(scopes, limit) });
  });

  app.post('/v1/memory-feedback', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = retrievalFeedbackSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    const scopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:feedback:')).map((scope) => scope.slice('memory:feedback:'.length));
    if (!scopes.includes(parsed.data.scope)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.recordRetrievalFeedback) return reply.code(503).send({ error: 'feedback_storage_unavailable' });
    const feedbackId = await options.repository.recordRetrievalFeedback(parsed.data, scopes, request.sapiensIdentity.client);
    return feedbackId ? reply.code(201).send({ feedbackId, retentionDays: 90 }) : reply.code(404).send({ error: 'not_found' });
  });
}
