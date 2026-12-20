import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  documentListCursorSchema,
  documentListQuerySchema,
  documentUploadQuerySchema,
  documentCreateSchema,
  documentJobActionSchema,
  deletionEventQuerySchema,
  changeFeedQuerySchema,
  documentSearchSchema,
  idSchema,
} from './contracts.js';
import type { BinaryBlobStore, BlobStore } from './documents/blob-store.js';
import { documentBlobKey } from './documents/blob-store.js';
import { contentHash, DocumentExtractionError, MAX_DOCUMENT_BYTES, sniffDocumentMime } from './documents/extract.js';
import { ingestDocument } from './worker.js';
import {
  MemoryPermissionDenied,
  MemoryRevisionConflict,
  type ConnectorIdentity,
  type MemoryRepository,
} from './memory/types.js';
import { createRouteContext, type AppOptions } from './routes/context.js';
import { systemRoutes } from './routes/system.js';
import { policyRoutes } from './routes/policies.js';
import { memoryRoutes } from './routes/memories.js';

export type { AppOptions } from './routes/context.js';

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
  const context = createRouteContext(options);
  const { telemetry, clientLimiter, ipLimiter } = context;
  const startedAt = new WeakMap<object, number>();
  app.register(async (instance) => systemRoutes(instance, context));
  app.register(async (instance) => policyRoutes(instance, context));
  app.register(async (instance) => memoryRoutes(instance, context));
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

  const { requireCapability, embedQueryBestEffort } = context;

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
