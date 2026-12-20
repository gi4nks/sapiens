import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { buildAdminHtml } from './admin-ui.js';
import { buildJobConsoleHtml } from './job-console-ui.js';
import {
  canonicalFactsQuerySchema,
  contextSchema,
  documentListCursorSchema,
  documentListQuerySchema,
  documentUploadQuerySchema,
  documentCreateSchema,
  documentJobActionSchema,
  deletionEventQuerySchema,
  changeFeedQuerySchema,
  capturePreviewRequestSchema,
  knowledgePackResolveSchema,
  documentSearchSchema,
  exportSchema,
  extractionRequestSchema,
  memorySuppressionListQuerySchema,
  feedbackListQuerySchema,
  idSchema,
  listMemoriesQuerySchema,
  searchSchema,
} from './contracts.js';
import type { BinaryBlobStore, BlobStore } from './documents/blob-store.js';
import { documentBlobKey } from './documents/blob-store.js';
import { contentHash, DocumentExtractionError, MAX_DOCUMENT_BYTES, sniffDocumentMime } from './documents/extract.js';
import { ingestDocument } from './worker.js';
import {
  memoryCorrectionSchema,
  memoryCreateRequestSchema,
  evidenceSourceRequestSchema,
  memoryConflictOpenSchema,
  memoryConflictResolveSchema,
  rejectionFeedbackSchema,
  retrievalFeedbackSchema,
  memoryReviewActionSchema,
  inferencePolicyWriteSchema,
  memorySuppressionWriteSchema,
  knowledgePackWriteSchema,
  canonicalFactKeySchema,
  canonicalFactWriteSchema,
  MemoryPermissionDenied,
  MemoryRevisionConflict,
  scopeHorizonPolicySchema,
  type ConnectorIdentity,
  type MemoryRecord,
  type MemoryProposal,
  type KnowledgePackDefinition,
  type MemoryRepository,
  type SearchEmbedding,
} from './memory/types.js';
import { InferenceUnavailableError, type EmbeddingProvider, type OllamaInference } from './inference/ollama.js';
import { MemoryProposalSuppressed } from './memory/suppression.js';
import { buildOpenApiDocument } from './openapi.js';
import { InferenceBusyError, InferenceConcurrencyGate } from './inference/concurrency-gate.js';
import { FixedWindowLimiter } from './request-limiter.js';
import { OperationalTelemetry } from './telemetry.js';

export interface AppOptions {
  repository: MemoryRepository;
  blobStore?: BlobStore;
  maxDocumentBytes?: number;
  maxDocumentPages?: number;
  ocrEnabled?: boolean;
  trustProxy?: boolean;
  inference?: Pick<OllamaInference, 'extract'>;
  embedding?: EmbeddingProvider;
  embeddingMinSimilarity?: number;
  ready?: () => Promise<boolean>;
  metricsToken?: string;
  rateLimitWindowMs?: number;
  rateLimitMax?: number;
  ipRateLimitMax?: number;
  inferenceMaxConcurrent?: number;
  inferenceMaxPending?: number;
  inferenceMaxPerClient?: number;
  inferencePendingPerClient?: number;
  changeFeedRetentionDays?: number;
}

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

function publicDocument(record: NonNullable<Awaited<ReturnType<NonNullable<MemoryRepository['getDocument']>>>>) {
  const { blobKey: _privateStorageKey, ...metadata } = record;
  return metadata;
}

function suppressionConfigError(error: unknown): boolean {
  return error instanceof Error && (error.message === 'suppression_key_unavailable' || error.message === 'suppression_key_mismatch');
}

declare module 'fastify' {
  interface FastifyRequest {
    sapiensIdentity: ConnectorIdentity | null;
  }
}

export function buildApp(options: AppOptions): FastifyInstance {
  const changeFeedRetentionDays = options.changeFeedRetentionDays ?? 90;
  if (!Number.isInteger(changeFeedRetentionDays) || changeFeedRetentionDays < 1 || changeFeedRetentionDays > 3650) throw new Error('invalid_change_feed_retention');
  const logger = process.env.NODE_ENV === 'test'
    ? false
    : { redact: { paths: ['req.url', 'req.body', 'req.headers.authorization', 'req.headers.cookie', 'req.headers.idempotency-key', 'req.headers.x-sapiens-metrics-token'], remove: true } };
  const app = Fastify({ logger, bodyLimit: 1024 * 1024, requestTimeout: 120_000, trustProxy: options.trustProxy ?? false });
  app.addContentTypeParser(['application/octet-stream', 'text/markdown', 'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/epub+zip'],
  { parseAs: 'buffer', bodyLimit: 50 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  app.decorateRequest('sapiensIdentity', null);
  const telemetry = new OperationalTelemetry();
  const startedAt = new WeakMap<object, number>();
  const clientLimiter = new FixedWindowLimiter(options.rateLimitWindowMs ?? 60_000, options.rateLimitMax ?? 120);
  const ipLimiter = new FixedWindowLimiter(options.rateLimitWindowMs ?? 60_000, options.ipRateLimitMax ?? 300);
  const inferenceGate = new InferenceConcurrencyGate(options.inferenceMaxConcurrent ?? 2, options.inferenceMaxPending ?? 8,
    options.inferenceMaxPerClient ?? 1, options.inferencePendingPerClient ?? 2);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MemoryPermissionDenied) return reply.code(403).send({ error: 'confirmed_edit_forbidden' });
    if (error instanceof MemoryRevisionConflict) return reply.code(409).send({ error: 'memory_revision_conflict' });
    if (error instanceof Error && error.message === 'revision_precondition_required') return reply.code(428).send({ error: error.message });
    if (error instanceof Error && error.message === 'invalid_revision_precondition') return reply.code(400).send({ error: error.message });
    if (error instanceof Error && error.message === 'invalid_temporal_window') return reply.code(400).send({ error: error.message });
    const statusCode = error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode : 500;
    if (statusCode === 400) return reply.code(400).send({ error: 'invalid_request' });
    if (statusCode === 413) return reply.code(413).send({ error: 'payload_too_large' });
    app.log.error({ errorCode: 'internal_error' }, 'request failed');
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.addHook('onRequest', async (request, reply) => {
    startedAt.set(request, Date.now());
    const path = request.url.split('?')[0];
    if (path === '/live' || path === '/ready' || path === '/openapi.json' || path === '/admin' || path === '/admin/jobs' || path === '/metrics') return;
    const ipResult = ipLimiter.take(`ip:${request.ip}`);
    if (!ipResult.allowed) {
      telemetry.increment('rate_limited_ip');
      return reply.header('retry-after', ipResult.retryAfterSeconds).code(429).send({ error: 'rate_limited' });
    }
    const authorization = request.headers.authorization;
    if (!authorization || !authorization.startsWith('Bearer ')) return reply.code(401).send({ error: 'unauthorized' });
    const identity = await options.repository.authenticate(authorization.slice(7));
    if (!identity) return reply.code(401).send({ error: 'unauthorized' });
    const clientResult = clientLimiter.take(`client:${identity.client}`);
    if (!clientResult.allowed) {
      telemetry.increment('rate_limited_client');
      return reply.header('retry-after', clientResult.retryAfterSeconds).code(429).send({ error: 'rate_limited' });
    }
    request.sapiensIdentity = identity;
  });

  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    telemetry.request(request.method, route, reply.statusCode, Math.max(0, Date.now() - (startedAt.get(request) ?? Date.now())));
  });

  function observedRevision(request: FastifyRequest): { expectedRevision?: number } {
    const header = request.headers['if-match'];
    if (header === undefined) throw Object.assign(new Error('revision_precondition_required'), { statusCode: 428 });
    if (typeof header !== 'string' || !/^"revision-[1-9][0-9]*"$/.test(header)) {
      throw Object.assign(new Error('invalid_revision_precondition'), { statusCode: 400 });
    }
    const expectedRevision = Number(header.slice(10, -1));
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision > 2147483647) {
      throw Object.assign(new Error('invalid_revision_precondition'), { statusCode: 400 });
    }
    return { expectedRevision };
  }

  function idempotencyKey(request: FastifyRequest): string | null | 'invalid' {
    const value = request.headers['idempotency-key'];
    if (value === undefined) return null;
    return typeof value === 'string' && /^[\x21-\x7e]{8,200}$/.test(value) ? value : 'invalid';
  }

  function payloadDigest(value: unknown): string {
    const canonical = (item: unknown): unknown => Array.isArray(item)
      ? item.map(canonical)
      : item && typeof item === 'object'
        ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, canonical(child)]))
        : item;
    return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
  }

  async function embedRecordBestEffort(record: MemoryRecord): Promise<void> {
    if (!options.embedding || !options.repository.ensureEmbeddingProfile || !options.repository.setMemoryEmbedding) return;
    try {
      if (options.repository.isInferenceAllowed && !await options.repository.isInferenceAllowed(record.scope)) return;
      const embeddingInput = `${record.topic}: ${record.content}`;
      const [vector, modelFingerprint] = await inferenceGate.run(() => Promise.all([
        options.embedding!.embed(embeddingInput),
        options.embedding!.fingerprint
          ? options.embedding!.fingerprint()
          : Promise.resolve(createHash('sha256').update(`${options.embedding!.provider}:${options.embedding!.model}`).digest('hex')),
      ]), record.source.client);
      const profileId = await options.repository.ensureEmbeddingProfile(
        options.embedding.provider,
        options.embedding.model,
        vector.length,
      );
      await options.repository.setMemoryEmbedding(record.id, profileId, vector, {
        revision: record.revision,
        inputSha256: createHash('sha256').update(`${record.topic}: ${record.content}`).digest('hex'),
        modelFingerprint,
      });
    } catch (error) {
      telemetry.increment(error instanceof InferenceBusyError ? 'inference_busy' : 'inference_failure');
      // Fallback: full-text search remains available when embedding provider is offline
    }
  }

  async function embedQueryBestEffort(query: string, scopes: string[], client: string): Promise<SearchEmbedding | undefined> {
    if (!options.embedding || !options.repository.ensureEmbeddingProfile) return undefined;
    try {
      if (options.repository.isInferenceAllowed) {
        for (const scope of scopes) if (!await options.repository.isInferenceAllowed(scope)) return undefined;
      }
      const [vector, modelFingerprint] = await inferenceGate.run(() => Promise.all([
        options.embedding!.embed(query),
        options.embedding!.fingerprint
          ? options.embedding!.fingerprint()
          : Promise.resolve(createHash('sha256').update(`${options.embedding!.provider}:${options.embedding!.model}`).digest('hex')),
      ]), client);
      const profileId = await options.repository.ensureEmbeddingProfile(
        options.embedding.provider,
        options.embedding.model,
        vector.length,
      );
      return { profileId, vector, modelFingerprint, minSimilarity: options.embeddingMinSimilarity ?? 0.7 };
    } catch (error) {
      telemetry.increment(error instanceof InferenceBusyError ? 'inference_busy' : 'inference_failure');
      return undefined;
    }
  }

  /** Central capability guard: sends 503 with the given error body when the
   * repository does not implement the capability; returns a bound method otherwise. */
  function requireCapability<K extends keyof MemoryRepository>(
    reply: FastifyReply,
    capability: K,
    error: string,
  ): NonNullable<MemoryRepository[K]> | undefined {
    const method = options.repository[capability];
    if (method == null) {
      if (!reply.sent) reply.code(503).send({ error });
      return undefined;
    }
    return (method as (...args: never[]) => unknown).bind(options.repository) as NonNullable<MemoryRepository[K]>;
  }

  async function recall(reply: FastifyReply, query: string, limit: number, scopes: string[], client: string, mode: 'query' | 'recent', fallback: 'none' | 'recent') {
    if (mode === 'recent') {
      const recent = requireCapability(reply, 'recent', 'recall_unavailable');
      if (!recent) return undefined;
      return { items: await recent(limit, scopes), fallbackUsed: false, recallMode: 'recent' as const };
    }
    const embedding = await embedQueryBestEffort(query, scopes, client);
    const items = await options.repository.search(query, limit, scopes, embedding);
    if (items.length === 0 && fallback === 'recent') {
      const recent = requireCapability(reply, 'recent', 'recall_unavailable');
      if (!recent) return undefined;
      return { items: await recent(limit, scopes), fallbackUsed: true, recallMode: 'recent' as const };
    }
    return { items, fallbackUsed: false, recallMode: 'query' as const };
  }

  app.get('/live', async () => ({ status: 'ok' }));
  app.get('/ready', async (_request, reply) => {
    const ready = await (options.ready?.() ?? Promise.resolve(true));
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'unavailable' });
  });
  app.get('/openapi.json', async () => buildOpenApiDocument());
  app.get('/admin', async (_request, reply) => reply.type('text/html; charset=utf-8').send(buildAdminHtml()));
  app.get('/admin/jobs', async (_request, reply) => reply.type('text/html; charset=utf-8').send(buildJobConsoleHtml()));
  app.get('/metrics', async (request, reply) => {
    const received = request.headers['x-sapiens-metrics-token'];
    if (!options.metricsToken || typeof received !== 'string'
      || !timingSafeEqual(createHash('sha256').update(received).digest(), createHash('sha256').update(options.metricsToken).digest())) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.send({ ...telemetry.snapshot(), inference: inferenceGate.snapshot(), uptimeSeconds: Math.floor(process.uptime()) });
  });

  app.get<{ Params: { scope: string } }>('/v1/memory-policies/:scope', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.getHorizonPolicy) return reply.code(503).send({ error: 'policy_unavailable' });
    return reply.send({ scope: request.params.scope, policies: await options.repository.getHorizonPolicy(request.params.scope) });
  });

  app.get<{ Params: { scope: string } }>('/v1/memory-policies/:scope/preview', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.getHorizonPolicy || !options.repository.previewHorizonPolicy) return reply.code(503).send({ error: 'policy_unavailable' });
    return reply.send({
      scope: request.params.scope,
      policies: await options.repository.getHorizonPolicy(request.params.scope),
      existingCandidates: await options.repository.previewHorizonPolicy(request.params.scope),
      existingRecordsChanged: 0,
      mode: 'new_records_only',
    });
  });

  app.put<{ Params: { scope: string } }>('/v1/memory-policies/:scope', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = scopeHorizonPolicySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (!options.repository.setHorizonPolicy) return reply.code(503).send({ error: 'policy_unavailable' });
    await options.repository.setHorizonPolicy(request.params.scope, parsed.data, request.sapiensIdentity.client);
    return reply.code(200).send({ scope: request.params.scope, policies: parsed.data, appliesTo: 'new_records_only' });
  });

  app.get<{ Params: { scope: string } }>('/v1/inference-policies/:scope', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.getInferencePolicy) return reply.code(503).send({ error: 'policy_unavailable' });
    return reply.send(await options.repository.getInferencePolicy(request.params.scope));
  });

  app.put<{ Params: { scope: string } }>('/v1/inference-policies/:scope', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = inferencePolicyWriteSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    if (!options.repository.setInferencePolicy) return reply.code(503).send({ error: 'policy_unavailable' });
    return reply.send(await options.repository.setInferencePolicy(request.params.scope, parsed.data.inferenceAllowed, request.sapiensIdentity.client));
  });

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

  app.get('/v1/me', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    return reply.send({ client: request.sapiensIdentity.client, scopes: request.sapiensIdentity.scopes });
  });

  app.get<{ Params: { id: string } }>('/v1/operations/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    if (!options.repository.getClientOperation) return reply.code(503).send({ error: 'operation_ledger_unavailable' });
    const operation = await options.repository.getClientOperation(id.data, request.sapiensIdentity.client);
    if (!operation) return reply.code(404).send({ error: 'not_found' });
    const scope = operation.scope;
    if (!request.sapiensIdentity.scopes.some((grant) => ['memory:read:', 'memory:write:', 'memory:infer:', 'memory:approve:'].some((prefix) => grant === `${prefix}${scope}`))) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.send({ id: operation.id, operation: operation.operation, scope, status: operation.status,
      result: operation.result, createdAt: operation.createdAt, updatedAt: operation.updatedAt, expiresAt: operation.expiresAt });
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

  app.get('/v1/stats', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const allowedScopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    return reply.send(await options.repository.stats(allowedScopes));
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

  app.get('/v1/export', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = exportSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity.scopes.includes(`memory:export:${parsed.data.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    return reply.send({ exportedAt: new Date().toISOString(), scope: parsed.data.scope, items: await options.repository.export([parsed.data.scope]) });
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

  app.post('/v1/documents', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = documentCreateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (!authorizedDocumentScopes(request.sapiensIdentity, 'write').includes(parsed.data.scope)) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.blobStore || !options.repository.registerDocumentWithJob) {
      return reply.code(503).send({ error: 'document_storage_unavailable' });
    }
    const contentSha256 = createHash('sha256').update(parsed.data.content).digest('hex');
    const blobKey = documentBlobKey(parsed.data.scope, contentSha256);
    const registered = await options.repository.registerDocumentWithJob({
      title: parsed.data.title,
      mimeType: parsed.data.mimeType,
      contentSha256,
      blobKey,
      scope: parsed.data.scope,
      actorClient: request.sapiensIdentity.client,
      originalByteLength: Buffer.byteLength(parsed.data.content, 'utf8'),
    }, () => options.blobStore!.put(blobKey, parsed.data.content));
    return reply.code(201).send({ ...registered, document: publicDocument(registered.document) });
  });

  app.post('/v1/documents/upload', { bodyLimit: options.maxDocumentBytes ?? MAX_DOCUMENT_BYTES }, async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsedQuery = documentUploadQuerySchema.safeParse(request.query);
    const uploadBytes = Buffer.isBuffer(request.body) ? request.body : typeof request.body === 'string' ? Buffer.from(request.body, 'utf8') : null;
    if (!parsedQuery.success || !uploadBytes) return reply.code(400).send({ error: 'invalid_document_upload' });
    const { title, scope } = parsedQuery.data;
    if (!authorizedDocumentScopes(request.sapiensIdentity, 'write').includes(scope)) return reply.code(403).send({ error: 'forbidden_scope' });
    const binaryStore = options.blobStore as (BlobStore & Partial<BinaryBlobStore>) | undefined;
    if (!binaryStore?.putBytes || !options.repository.registerDocumentWithJob) return reply.code(503).send({ error: 'document_storage_unavailable' });
    const declaredMime = String(request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    try {
      const mimeType = sniffDocumentMime(uploadBytes, declaredMime, options.maxDocumentBytes ?? MAX_DOCUMENT_BYTES);
      const digest = contentHash(uploadBytes);
      const blobKey = documentBlobKey(scope, digest);
      const registered = await options.repository.registerDocumentWithJob({ title, mimeType, contentSha256: digest, blobKey,
        scope, actorClient: request.sapiensIdentity.client, originalByteLength: uploadBytes.byteLength },
      () => binaryStore.putBytes!(blobKey, uploadBytes));
      return reply.code(201).send({ ...registered, document: publicDocument(registered.document) });
    } catch (error) {
      if (error instanceof DocumentExtractionError) {
        const status = error.code === 'document_too_large' ? 413 : error.code === 'unsupported_document_format' ? 415 : 400;
        return reply.code(status).send({ error: error.code });
      }
      throw error;
    }
  });

  app.get<{ Params: { id: string } }>('/v1/documents/:id/original', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'read');
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    const binaryStore = options.blobStore as (BlobStore & Partial<BinaryBlobStore>) | undefined;
    if (!binaryStore?.getBytes || !options.repository.getDocument) return reply.code(503).send({ error: 'document_storage_unavailable' });
    const document = await options.repository.getDocument(id.data, scopes);
    if (!document) return reply.code(404).send({ error: 'not_found' });
    const bytes = await binaryStore.getBytes(document.blobKey);
    if (!bytes) return reply.code(404).send({ error: 'original_unavailable' });
    if (contentHash(bytes) !== document.contentSha256) return reply.code(500).send({ error: 'blob_integrity_failed' });
    return reply.type(document.mimeType).header('content-length', bytes.byteLength).header('x-content-sha256', document.contentSha256).send(bytes);
  });

  app.get('/v1/documents', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = documentListQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    const allowedScopes = authorizedDocumentScopes(request.sapiensIdentity, 'read');
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.listDocuments) return reply.code(503).send({ error: 'document_storage_unavailable' });
    const scopes = parsed.data.scope ? [parsed.data.scope] : allowedScopes;
    if (scopes.some((scope) => !allowedScopes.includes(scope))) return reply.code(403).send({ error: 'forbidden_scope' });
    let cursor: { createdAt: string; id: string } | undefined;
    if (parsed.data.cursor) {
      try {
        const decoded = Buffer.from(parsed.data.cursor, 'base64url').toString('utf8');
        if (Buffer.from(decoded).toString('base64url') !== parsed.data.cursor) return reply.code(400).send({ error: 'validation_failed' });
        const cursorResult = documentListCursorSchema.safeParse(JSON.parse(decoded));
        if (!cursorResult.success) return reply.code(400).send({ error: 'validation_failed' });
        cursor = cursorResult.data;
      } catch { return reply.code(400).send({ error: 'validation_failed' }); }
    }
    const page = await options.repository.listDocuments(scopes, parsed.data.limit, cursor);
    return reply.send({ items: page.items.map(publicDocument), nextCursor: page.nextCursor });
  });

  app.get<{ Params: { id: string } }>('/v1/documents/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'read');
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.getDocument) return reply.code(503).send({ error: 'document_storage_unavailable' });
    const document = await options.repository.getDocument(id.data, scopes);
    return document ? reply.send(publicDocument(document)) : reply.code(404).send({ error: 'not_found' });
  });

  app.get<{ Params: { id: string } }>('/v1/documents/:id/jobs', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'read');
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.listDocumentJobs) return reply.code(503).send({ error: 'job_status_unavailable' });
    const jobs = await options.repository.listDocumentJobs(id.data, scopes);
    return jobs ? reply.send({ items: jobs }) : reply.code(404).send({ error: 'not_found' });
  });

  app.post<{ Params: { id: string } }>('/v1/jobs/:id/retry', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    const body = documentJobActionSchema.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'manage');
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.retryDocumentJob) return reply.code(503).send({ error: 'job_management_unavailable' });
    const result = await options.repository.retryDocumentJob(id.data, body.data.expectedGeneration, request.sapiensIdentity.client, scopes);
    if (!result) return reply.code(404).send({ error: 'not_found' });
    if (result.outcome === 'stale_generation') return reply.code(409).send({ error: 'stale_generation' });
    if (result.outcome === 'not_retryable') return reply.code(409).send({ error: 'job_not_retryable' });
    return reply.send(result);
  });

  app.post<{ Params: { id: string } }>('/v1/jobs/:id/cancel', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    const body = documentJobActionSchema.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'manage');
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.cancelDocumentJob) return reply.code(503).send({ error: 'job_management_unavailable' });
    const result = await options.repository.cancelDocumentJob(id.data, body.data.expectedGeneration, request.sapiensIdentity.client, scopes);
    if (!result) return reply.code(404).send({ error: 'not_found' });
    if (result.outcome === 'stale_generation') return reply.code(409).send({ error: 'stale_generation' });
    if (result.outcome === 'not_retryable') return reply.code(409).send({ error: 'job_not_cancellable' });
    return reply.send(result);
  });

  app.post<{ Params: { id: string } }>('/v1/documents/:id/ingest', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'write');
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.blobStore || !options.repository.getDocument || !options.repository.replaceDocumentChunks) {
      return reply.code(503).send({ error: 'document_storage_unavailable' });
    }
    try {
      const result = await ingestDocument(id.data, scopes, {
        repository: options.repository,
        blobStore: options.blobStore,
        ...(options.embedding ? { embedding: options.embedding } : {}),
        ...(options.maxDocumentBytes !== undefined ? { maxDocumentBytes: options.maxDocumentBytes } : {}),
        ...(options.maxDocumentPages !== undefined ? { maxDocumentPages: options.maxDocumentPages } : {}),
        ...(options.ocrEnabled !== undefined ? { ocrEnabled: options.ocrEnabled } : {}),
      });
      return reply.send({ documentId: id.data, status: 'indexed', chunkCount: result.chunkCount });
    } catch (error) {
      if (error instanceof Error && error.message === 'document_not_found') {
        return reply.code(404).send({ error: 'not_found' });
      }
      if (error instanceof DocumentExtractionError) {
        const status = error.code === 'document_too_large' ? 413 : error.code === 'unsupported_document_format' ? 415 : 400;
        return reply.code(status).send({ error: error.code });
      }
      if (error instanceof Error && error.message === 'stale_document_generation') {
        return reply.code(409).send({ error: 'stale_document_generation' });
      }
      throw error;
    }
  });

  app.post('/v1/documents/search', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const allowedScopes = authorizedDocumentScopes(request.sapiensIdentity, 'read');
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = documentSearchSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    if (parsed.data.scope && !allowedScopes.includes(parsed.data.scope)) return reply.code(403).send({ error: 'forbidden_scope' });
    const searchDocuments = requireCapability(reply, 'searchDocuments', 'document_storage_unavailable');
    if (!searchDocuments) return;
    const targetScopes = parsed.data.scope ? [parsed.data.scope] : allowedScopes;
    const embedding = await embedQueryBestEffort(parsed.data.query, targetScopes, request.sapiensIdentity.client);
    return reply.send({ items: await searchDocuments(parsed.data.query, parsed.data.limit, targetScopes, embedding) });
  });

  app.get<{ Params: { id: string; generation: string } }>('/v1/documents/:id/versions/:generation', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    const generation = Number(request.params.generation);
    if (!id.success || !Number.isSafeInteger(generation) || generation < 1) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'read');
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.resolveDocumentVersion) return reply.code(503).send({ error: 'document_version_storage_unavailable' });
    const version = await options.repository.resolveDocumentVersion(id.data, generation, scopes);
    if (!version) return reply.code(404).send({ error: 'not_found' });
    return reply.send(version);
  });

  app.delete<{ Params: { id: string } }>('/v1/documents/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = authorizedDocumentScopes(request.sapiensIdentity, 'delete');
    if (scopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.deleteDocument) return reply.code(503).send({ error: 'document_storage_unavailable' });
    const deleted = await options.repository.deleteDocument(id.data, request.sapiensIdentity.client, scopes);
    if (!deleted) return reply.code(404).send({ error: 'not_found' });
    return reply.send(deleted.receipt);
  });

  app.get<{ Params: { id: string } }>('/v1/deletions/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = [...new Set(request.sapiensIdentity.scopes.flatMap((grant) => grant.startsWith('memory:delete:')
      ? [grant.slice('memory:delete:'.length)] : grant.startsWith('document:delete:') ? [grant.slice('document:delete:'.length)] : []))];
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.getDeletionReceipt) return reply.code(503).send({ error: 'deletion_receipts_unavailable' });
    const receipt = await options.repository.getDeletionReceipt(id.data, scopes);
    return receipt ? reply.send(receipt) : reply.code(404).send({ error: 'not_found' });
  });

  app.get('/v1/deletions/events', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = deletionEventQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    const scopes = [...new Set(request.sapiensIdentity.scopes.flatMap((grant) => grant.startsWith('memory:delete:')
      ? [grant.slice('memory:delete:'.length)] : grant.startsWith('document:delete:') ? [grant.slice('document:delete:'.length)] : []))];
    if (!scopes.length) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.listDeletionEvents) return reply.code(503).send({ error: 'deletion_receipts_unavailable' });
    try { return reply.send(await options.repository.listDeletionEvents(parsed.data.after, scopes, parsed.data.limit)); }
    catch (error) { if (error instanceof Error && error.message === 'invalid_deletion_cursor') return reply.code(400).send({ error: 'validation_failed' }); throw error; }
  });

  app.get('/v1/changes', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = changeFeedQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    const { scope, kind, after, limit } = parsed.data;
    const canRead = kind === 'memory'
      ? request.sapiensIdentity.scopes.includes(`memory:read:${scope}`) || request.sapiensIdentity.scopes.includes(`memory:delete:${scope}`)
      : request.sapiensIdentity.scopes.includes(`document:read:${scope}`) || request.sapiensIdentity.scopes.includes(`document:delete:${scope}`) || request.sapiensIdentity.scopes.includes(`memory:delete:${scope}`);
    if (!canRead) return reply.code(403).send({ error: 'forbidden_scope' });
    if (!options.repository.listScopeChanges) return reply.code(503).send({ error: 'change_feed_unavailable' });
    try {
      const result = await options.repository.listScopeChanges(scope, kind, after, limit, changeFeedRetentionDays);
      if (result.resyncRequired) return reply.code(result.reason === 'initial_sync' ? 409 : 410).send({
        error: result.reason === 'initial_sync' ? 'change_resync_required' : 'change_cursor_expired',
        scope, kind, snapshotCursor: result.snapshotCursor,
      });
      return reply.send(result);
    } catch (error) {
      if (error instanceof Error && error.message === 'invalid_change_cursor') return reply.code(400).send({ error: 'validation_failed' });
      throw error;
    }
  });

  return app;
}
