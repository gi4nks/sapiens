import { z } from 'zod';
import {
  contextSchema,
  documentCreateSchema,
  documentSearchSchema,
  documentJobActionSchema,
  exportSchema,
  extractionRequestSchema,
  capturePreviewRequestSchema,
  knowledgePackResolveSchema,
  memorySuppressionListQuerySchema,
  searchSchema,
} from './contracts.js';
import {
  memoryCorrectionSchema,
  memoryCreateRequestSchema,
  evidenceSourceRequestSchema,
  memoryConflictOpenSchema,
  memoryConflictResolveSchema,
  rejectionFeedbackSchema,
  retrievalFeedbackSchema,
  memoryReviewActionSchema,
  memoryHorizonSchema,
  memoryRecordSchema,
  memorySuppressionWriteSchema,
  knowledgePackWriteSchema,
  canonicalFactRecordSchema,
  canonicalFactWriteSchema,
  scopeHorizonPolicySchema,
} from './memory/types.js';

function toOpenApiSchema(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, { target: 'openapi-3.0' }) as Record<string, unknown>;
  delete jsonSchema.$schema;
  return jsonSchema;
}

const errorSchema = z.object({
  error: z.string(),
  details: z.array(z.unknown()).optional(),
});

const memoryListSchema = z.object({
  items: z.array(memoryRecordSchema),
  fallbackUsed: z.boolean(),
  recallMode: z.enum(['query', 'recent']),
});

const extractionOperationResultSchema = z.object({
  items: z.array(memoryRecordSchema),
  failedCandidates: z.number().int().nonnegative(),
  suppressedCandidates: z.number().int().nonnegative(),
  suppressionNotice: z.literal('owner_policy').optional(),
  operationId: z.string().uuid().nullable(),
  status: z.enum(['complete', 'partial']),
});
const capturePreviewResponseSchema = z.object({
  status: z.literal('preview_only'), scope: z.string(), items: z.array(memoryCreateRequestSchema),
  suppressedCandidates: z.number().int().nonnegative(), suppressionNotice: z.literal('owner_policy').optional(),
});
const memorySuppressionRuleSchema = z.object({ id: z.string().uuid(), scope: z.string(), kind: z.enum(['content','topic','source']),
  active: z.boolean(), createdAt: z.string().datetime(), revokedAt: z.string().datetime().nullable() }).strict();
const knowledgePackSchema = knowledgePackWriteSchema.extend({ id: z.string().uuid(), version: z.number().int().positive(), updatedBy: z.string(), updatedAt: z.string().datetime() }).strict();
const knowledgePackResolveResponseSchema = z.object({
  pack: z.object({ id: z.string().uuid(), kind: z.enum(['book','project']), externalId: z.string(), label: z.string(), version: z.number().int().positive() }).strict(),
  purpose: z.string(), timeSnapshot: z.string().datetime(), contextText: z.string(),
  budget: z.object({ maxContextBytes: z.number().int(), usedBytes: z.number().int(), metric: z.literal('utf8-bytes') }).strict(),
  scopes: z.object({ memories: z.array(z.string()), documents: z.array(z.string()) }).strict(),
  items: z.array(memoryRecordSchema.extend({ channel: z.literal('memory'), evidenceVersion: z.string(), selectionReason: z.enum(['query_relevance','recent_fallback']) })),
  documents: z.array(z.object({ chunkId: z.string().uuid(), documentId: z.string().uuid(), documentTitle: z.string(), scope: z.string(),
    ordinal: z.number().int().nonnegative(), generation: z.number().int().positive(), contentSha256: z.string(), textContent: z.string(),
    locator: z.record(z.string(), z.unknown()), channel: z.literal('document'), evidenceVersion: z.string(), selectionReason: z.literal('query_relevance') })),
  sourceIds: z.array(z.string().uuid()), citationIds: z.array(z.string().uuid()),
  omittedCounts: z.object({ memories: z.number().int().nonnegative(), documents: z.number().int().nonnegative() }).strict(),
}).strict();

const memoryVersionSchema = z.object({
  id: z.number().int().positive(),
  memoryId: z.string().uuid(),
  revision: z.number().int().positive().nullable(),
  snapshot: z.record(z.string(), z.unknown()).nullable(),
  content: z.string(),
  changedBy: z.string(),
  changeReason: z.string().nullable(),
  createdAt: z.string().datetime(),
});

const memoryVersionsResponseSchema = z.object({
  items: z.array(memoryVersionSchema),
});

const expireResponseSchema = z.object({
  expiredCount: z.number().int().nonnegative(),
});

const reindexResponseSchema = z.object({
  jobId: z.string().uuid(),
  status: z.enum(['pending', 'running']),
  kind: z.literal('embedding_backfill'),
});
const scopePolicyResponseSchema = z.object({ scope: z.string(), policies: scopeHorizonPolicySchema });
const scopePolicyPreviewSchema = scopePolicyResponseSchema.extend({
  existingCandidates: z.array(z.object({ horizon: memoryHorizonSchema, candidates: z.number().int().nonnegative() })),
  existingRecordsChanged: z.literal(0),
  mode: z.literal('new_records_only'),
});
const scopePolicyWriteSchema = scopePolicyResponseSchema.extend({ appliesTo: z.literal('new_records_only') });

const documentRecordSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  mimeType: z.string(),
  contentSha256: z.string(),
  blobKey: z.string(),
  scope: z.string(),
  status: z.string(),
  createdAt: z.string().datetime(),
  generation: z.number().int().positive(),
});

const documentRegisterResponseSchema = z.object({
  document: documentRecordSchema,
  jobId: z.string().uuid(),
});
const documentJobSchema = z.object({
  id: z.string().uuid(), kind: z.literal('document_ingest'),
  status: z.enum(['pending', 'running', 'retrying', 'failed', 'complete', 'cancelled']),
  stage: z.enum(['queued', 'starting', 'reading_original', 'extracting', 'chunking', 'embedding', 'publishing', 'retry_wait', 'complete', 'failed', 'cancelled']),
  progressPercent: z.number().int().min(0).max(100), attempts: z.number().int().nonnegative(), maxAttempts: z.number().int().positive(),
  generation: z.number().int().positive(), lastErrorCode: z.string().nullable(), availableAt: z.string().datetime(),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(), startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(), nextAction: z.enum(['wait', 'retry', 'none']),
});
const documentJobsResponseSchema = z.object({ items: z.array(documentJobSchema) });
const documentJobActionResponseSchema = z.object({
  outcome: z.enum(['queued', 'cancelled', 'already_committed', 'already_cancelled', 'already_complete', 'not_retryable', 'stale_generation']),
  job: documentJobSchema,
});

const memoryPageSchema = z.object({
  items: z.array(memoryRecordSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
});

const countItemSchema = z.object({ count: z.number().int().nonnegative() });

const memoryStatsSchema = z.object({
  total: z.number().int().nonnegative(),
  byStatus: z.record(z.string(), z.number().int().nonnegative()),
  byHorizon: z.record(z.string(), z.number().int().nonnegative()),
  byKind: z.record(z.string(), z.number().int().nonnegative()),
  byScope: z.array(countItemSchema.extend({ scope: z.string() })),
  topTopics: z.array(countItemSchema.extend({ topic: z.string() })),
  topClients: z.array(countItemSchema.extend({ client: z.string() })),
  expiredCount: z.number().int().nonnegative(),
  expiringSoonCount: z.number().int().nonnegative(),
  reviewDueCount: z.number().int().nonnegative(),
  reviewUpcomingCount: z.number().int().nonnegative(),
  unresolvedConflictCount: z.number().int().nonnegative(),
  missingEvidenceCount: z.number().int().nonnegative(),
  lastUpdatedAt: z.string().datetime().nullable(),
});

const contextResponseSchema = z.object({
  purpose: z.string(),
  scope: z.string(),
  canonicalFacts: z.array(canonicalFactRecordSchema).optional(),
  items: z.array(memoryRecordSchema.extend({
    channel: z.literal('memory'),
    evidenceVersion: z.string(),
    selectionReason: z.enum(['query_relevance', 'recent_fallback']),
  })),
  documents: z.array(z.object({
    chunkId: z.string().uuid(), documentId: z.string().uuid(), documentTitle: z.string(), scope: z.string(),
    ordinal: z.number().int().nonnegative(), generation: z.number().int().positive(), contentSha256: z.string(),
    textContent: z.string(), locator: z.record(z.string(), z.unknown()), channel: z.literal('document'),
    evidenceVersion: z.string(), selectionReason: z.literal('query_relevance'),
  })),
  sourceIds: z.array(z.string().uuid()),
  contextText: z.string(),
  timeSnapshot: z.string().datetime(),
  fallbackUsed: z.boolean(),
  recallMode: z.enum(['query', 'recent']),
  budget: z.object({ requestedTokens: z.number().int(), usedTokens: z.number().int(), tokenizer: z.string(), estimationMarginTokens: z.number().int().nonnegative() }),
  candidateCounts: z.object({ memories: z.number().int().nonnegative(), documents: z.number().int().nonnegative() }),
  omittedCounts: z.object({ memories: z.number().int().nonnegative(), documents: z.number().int().nonnegative() }),
});

const canonicalFactsResponseSchema = z.object({
  scope: z.string(),
  groundingPolicy: z.literal('strict_verbatim'),
  facts: z.record(z.string(), z.object({
    value: z.string(),
    valueJson: z.record(z.string(), z.unknown()),
    revision: z.number().int().positive(),
    validFrom: z.string().datetime(),
    alwaysInclude: z.boolean(),
    verified: z.literal(true),
  })),
  items: z.array(canonicalFactRecordSchema),
  missingKeys: z.array(z.string()),
  timeSnapshot: z.string().datetime(),
});

const exportResponseSchema = z.object({
  exportedAt: z.string().datetime(),
  scope: z.string(),
  items: z.array(memoryRecordSchema),
});

const healthSchema = z.object({
  status: z.string(),
});

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const jsonContent = (schemaRef: Record<string, unknown>) => ({
  'application/json': { schema: schemaRef },
});

const idParameter = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};

const revisionParameter = {
  name: 'If-Match', in: 'header', required: true,
  description: 'Observed revision, e.g. "revision-3". Required for corrections and approvals; omission returns 428 and stale revisions return 409. Never refresh automatically to approve changed content.',
  schema: { type: 'string', pattern: '^"revision-[1-9][0-9]*"$' },
};
const editModeParameter = {
  name: 'X-Sapiens-Edit-Mode', in: 'header', required: false,
  description: 'review (default) returns confirmed edits to proposed; owner retains confirmation only with memory:edit-confirmed:<scope> plus write grant.',
  schema: { type: 'string', enum: ['review', 'owner'] },
};
const revisionConflict = { '428': { description: 'Observed revision precondition required', content: jsonContent(ref('ErrorResponse')) }, '409': { description: 'Observed memory revision changed', content: jsonContent(ref('ErrorResponse')) } };

const commonErrors = {
  '400': { description: 'Validation failed', content: jsonContent(ref('ErrorResponse')) },
  '401': { description: 'Unauthorized', content: jsonContent(ref('ErrorResponse')) },
  '403': { description: 'Forbidden scope', content: jsonContent(ref('ErrorResponse')) },
};

const secured = [{ bearerAuth: [] }];

/** Builds the OpenAPI 3.0.3 specification derived from the runtime Zod contracts. */
export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Sapiens API',
      version: '0.1.0',
      description: 'Personal, private, and verifiable memory service.',
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Connector grant token issued via connector:create.',
        },
      },
      schemas: {
        MemoryCreateRequest: toOpenApiSchema(memoryCreateRequestSchema),
        MemoryCorrection: toOpenApiSchema(memoryCorrectionSchema),
        MemoryRecord: toOpenApiSchema(memoryRecordSchema),
        EvidenceSourceRequest: toOpenApiSchema(evidenceSourceRequestSchema),
        MemoryConflictOpenRequest: toOpenApiSchema(memoryConflictOpenSchema),
        MemoryConflictResolveRequest: toOpenApiSchema(memoryConflictResolveSchema),
        RejectionFeedbackRequest: toOpenApiSchema(rejectionFeedbackSchema),
        RetrievalFeedbackRequest: toOpenApiSchema(retrievalFeedbackSchema),
        MemoryReviewActionRequest: toOpenApiSchema(memoryReviewActionSchema),
        MemoryListResponse: toOpenApiSchema(memoryListSchema),
        ExtractionOperationResult: toOpenApiSchema(extractionOperationResultSchema),
        MemoryPageResponse: toOpenApiSchema(memoryPageSchema),
        MemoryStatsResponse: toOpenApiSchema(memoryStatsSchema),
        MemoryVersionsResponse: toOpenApiSchema(memoryVersionsResponseSchema),
        ExpireResponse: toOpenApiSchema(expireResponseSchema),
        ReindexResponse: toOpenApiSchema(reindexResponseSchema),
        ScopeHorizonPolicy: toOpenApiSchema(scopeHorizonPolicySchema),
        ScopeHorizonPolicyResponse: toOpenApiSchema(scopePolicyResponseSchema),
        ScopeHorizonPolicyPreview: toOpenApiSchema(scopePolicyPreviewSchema),
        ScopeHorizonPolicyWrite: toOpenApiSchema(scopePolicyWriteSchema),
        DocumentCreateRequest: toOpenApiSchema(documentCreateSchema),
        DocumentSearchRequest: toOpenApiSchema(documentSearchSchema),
        DocumentRegisterResponse: toOpenApiSchema(documentRegisterResponseSchema),
        DocumentJobsResponse: toOpenApiSchema(documentJobsResponseSchema),
        DocumentJobActionRequest: toOpenApiSchema(documentJobActionSchema),
        DocumentJobActionResponse: toOpenApiSchema(documentJobActionResponseSchema),
        DeletionReceipt: { type: 'object', additionalProperties: false, required: ['id','cursor','targetKind','targetId','scope','currentStore','original','backup','requestedAt','completedAt'], properties: {
          id: { type: 'string', format: 'uuid' }, cursor: { type: 'string' }, targetKind: { type: 'string', enum: ['memory','document'] },
          targetId: { type: 'string', format: 'uuid' }, scope: { type: 'string' }, currentStore: { type: 'string', enum: ['complete','pending'] },
          original: { type: 'string', enum: ['not_applicable','pending','removed','shared'] }, backup: { type: 'string', enum: ['not_applicable','retained_until_expiry'] },
          requestedAt: { type: 'string', format: 'date-time' }, completedAt: { type: 'string', format: 'date-time', nullable: true }, alreadyDeleted: { type: 'boolean' },
        } },
        ScopeChangeEvent: { type: 'object', additionalProperties: false, required: ['scope','kind','sequence','cursor','targetId','action','revision','changedAt'], properties: {
          scope: { type: 'string' }, kind: { type: 'string', enum: ['memory','document'] }, sequence: { type: 'integer', minimum: 1 },
          cursor: { type: 'string' }, targetId: { type: 'string', format: 'uuid' }, action: { type: 'string', enum: ['upsert','delete'] },
          revision: { type: 'integer', minimum: 1 }, changedAt: { type: 'string', format: 'date-time' },
        } },
        ExtractionRequest: toOpenApiSchema(extractionRequestSchema),
        CapturePreviewRequest: toOpenApiSchema(capturePreviewRequestSchema),
        CapturePreviewResponse: toOpenApiSchema(capturePreviewResponseSchema),
        MemorySuppressionWrite: toOpenApiSchema(memorySuppressionWriteSchema),
        MemorySuppressionRule: toOpenApiSchema(memorySuppressionRuleSchema),
        KnowledgePackWrite: toOpenApiSchema(knowledgePackWriteSchema),
        KnowledgePack: toOpenApiSchema(knowledgePackSchema),
        KnowledgePackResolveRequest: toOpenApiSchema(knowledgePackResolveSchema),
        KnowledgePackResolveResponse: toOpenApiSchema(knowledgePackResolveResponseSchema),
        SearchRequest: toOpenApiSchema(searchSchema),
        ContextRequest: toOpenApiSchema(contextSchema),
        ContextResponse: toOpenApiSchema(contextResponseSchema),
        CanonicalFactWrite: toOpenApiSchema(canonicalFactWriteSchema),
        CanonicalFactRecord: toOpenApiSchema(canonicalFactRecordSchema),
        CanonicalFactsResponse: toOpenApiSchema(canonicalFactsResponseSchema),
        ExportQuery: toOpenApiSchema(exportSchema),
        ExportResponse: toOpenApiSchema(exportResponseSchema),
        HealthStatus: toOpenApiSchema(healthSchema),
        ErrorResponse: toOpenApiSchema(errorSchema),
      },
    },
    paths: {
      '/live': {
        get: {
          summary: 'Liveness probe',
          responses: { '200': { description: 'Service is alive', content: jsonContent(ref('HealthStatus')) } },
        },
      },
      '/ready': {
        get: {
          summary: 'Readiness probe',
          responses: {
            '200': { description: 'Service is ready', content: jsonContent(ref('HealthStatus')) },
            '503': { description: 'Dependencies unavailable', content: jsonContent(ref('HealthStatus')) },
          },
        },
      },
      '/metrics': {
        get: {
          summary: 'Read bounded aggregate operational telemetry; disabled unless a metrics token is configured',
          parameters: [{ name: 'x-sapiens-metrics-token', in: 'header', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Route-level request, latency, rate-limit and inference-capacity aggregates', content: jsonContent({ type: 'object' }) },
            '404': { description: 'Metrics endpoint disabled or token invalid', content: jsonContent(ref('ErrorResponse')) } },
        },
      },
      '/openapi.json': {
        get: {
          summary: 'OpenAPI 3.0.3 specification',
          responses: { '200': { description: 'OpenAPI document', content: jsonContent({ type: 'object' }) } },
        },
      },
      '/admin': {
        get: {
          summary: 'Admin web UI shell for inspecting and managing memories',
          responses: { '200': { description: 'HTML dashboard shell', content: { 'text/html': { schema: { type: 'string' } } } } },
        },
      },
      '/admin/jobs': {
        get: {
          summary: 'Self-contained document job console shell',
          responses: { '200': { description: 'HTML job console shell', content: { 'text/html': { schema: { type: 'string' } } } } },
        },
      },
      '/v1/me': {
        get: {
          summary: 'Return authenticated connector identity and granted scopes',
          security: secured,
          responses: {
            '200': { description: 'Connector identity', content: jsonContent({ type: 'object' }) },
            '401': { description: 'Unauthorized', content: jsonContent(ref('ErrorResponse')) },
          },
        },
      },
      '/v1/stats': {
        get: {
          summary: 'Get aggregate memory statistics for authorized scopes',
          security: secured,
          responses: {
            '200': { description: 'Memory statistics', content: jsonContent(ref('MemoryStatsResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/memories': {
        get: {
          summary: 'List and filter memories across authorized scopes',
          security: secured,
          parameters: [
            { name: 'scope', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['proposed', 'confirmed', 'rejected', 'superseded', 'expired'] } },
            { name: 'horizon', in: 'query', required: false, schema: { type: 'string', enum: ['short', 'medium', 'long'] } },
            { name: 'kind', in: 'query', required: false, schema: { type: 'string', enum: ['fact', 'preference', 'episode', 'goal', 'procedure', 'hypothesis'] } },
            { name: 'topic', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'q', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'review', in: 'query', required: false, schema: { type: 'string', enum: ['overdue','upcoming'] } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } },
            { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
          ],
          responses: {
            '200': { description: 'Paginated memory list', content: jsonContent(ref('MemoryPageResponse')) },
            ...commonErrors,
          },
        },
        post: {
          summary: 'Propose a memory item',
          security: secured,
          parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 8, maxLength: 200 } }],
          requestBody: { required: true, content: jsonContent(ref('MemoryCreateRequest')) },
          responses: {
            '201': { description: 'Memory proposal created', content: jsonContent(ref('MemoryRecord')) },
            '202': { description: 'Matching operation remains pending; poll its receipt', content: jsonContent({ type: 'object' }) },
            '409': { description: 'Idempotency key reused with a different operation or payload', content: jsonContent(ref('ErrorResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/memories/extract': {
        post: {
          summary: 'Extract proposed memories from text explicitly selected by the owner',
          security: secured,
          parameters: [{ name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string', minLength: 8, maxLength: 200 } }],
          requestBody: { required: true, content: jsonContent(ref('ExtractionRequest')) },
          responses: {
            '201': { description: 'Extracted memory proposals created', content: jsonContent(ref('ExtractionOperationResult')) },
            '202': { description: 'Matching operation is still pending', content: jsonContent({ type: 'object' }) },
            '207': { description: 'Some extraction candidates failed; receipt is queryable', content: jsonContent(ref('ExtractionOperationResult')) },
            '409': { description: 'Idempotency key reused with a different operation or payload', content: jsonContent(ref('ErrorResponse')) },
            ...commonErrors,
            '503': { description: 'Inference provider unavailable', content: jsonContent(ref('ErrorResponse')) },
          },
        },
      },
      '/v1/memories/capture-preview': {
        post: { summary: 'Preview editable memory candidates from explicitly selected text without persisting input or candidates', security: secured,
          requestBody: { required: true, content: jsonContent(ref('CapturePreviewRequest')) },
          responses: { '200': { description: 'Non-persistent editable candidate preview', content: jsonContent(ref('CapturePreviewResponse')) },
            ...commonErrors,
            '403': { description: 'Inference or write scope denied, or scope inference disabled', content: jsonContent(ref('ErrorResponse')) },
            '503': { description: 'Inference or suppression configuration unavailable', content: jsonContent(ref('ErrorResponse')) } } },
      },
      '/v1/memory-suppressions': {
        get: { summary: 'List active and revoked suppression rules without target values', security: secured,
          parameters: [{ name: 'scope', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 240 } }],
          responses: { '200': { description: 'Suppression rule metadata only', content: jsonContent({ type: 'object' }) }, ...commonErrors } },
        post: { summary: 'Create or reactivate an owner-authored scoped suppression rule', security: secured,
          requestBody: { required: true, content: jsonContent(ref('MemorySuppressionWrite')) },
          responses: { '201': { description: 'Rule metadata; prohibited value is not returned or stored', content: jsonContent(ref('MemorySuppressionRule')) }, ...commonErrors,
            '503': { description: 'Suppression HMAC key is missing or changed', content: jsonContent(ref('ErrorResponse')) } } },
      },
      '/v1/memory-suppressions/{id}': {
        delete: { summary: 'Revoke an owner-authored suppression rule in its exact scope', security: secured,
          parameters: [idParameter, { name: 'scope', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 240 } }],
          responses: { '200': { description: 'Revoked rule metadata', content: jsonContent(ref('MemorySuppressionRule')) }, ...commonErrors } },
      },
      '/v1/operations/{id}': {
        get: {
          summary: 'Read an idempotent operation receipt owned by the authenticated client',
          security: secured,
          parameters: [idParameter],
          responses: { '200': { description: 'Durable operation outcome', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/memories/{id}/sources': {
        post: {
          summary: 'Attach minimal selected evidence to a memory',
          security: secured,
          parameters: [idParameter],
          requestBody: { required: true, content: jsonContent(ref('EvidenceSourceRequest')) },
          responses: { '201': { description: 'Evidence source linked', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/memory-conflicts': {
        get: {
          summary: 'List authorized unresolved or resolved memory conflict groups',
          security: secured,
          parameters: [{ name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['unresolved','resolved'] } }],
          responses: { '200': { description: 'Conflict groups with member IDs for review', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
        post: {
          summary: 'Open an owner-reviewable conflict group for same-scope memory candidates',
          security: secured,
          requestBody: { required: true, content: jsonContent(ref('MemoryConflictOpenRequest')) },
          responses: { '201': { description: 'Conflict group created', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/memory-conflicts/{id}/resolve': {
        post: {
          summary: 'Select a conflict winner and explicit validity window',
          security: secured,
          parameters: [idParameter],
          requestBody: { required: true, content: jsonContent(ref('MemoryConflictResolveRequest')) },
          responses: { '200': { description: 'Conflict resolved and competing claims superseded', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/memory-feedback': {
        get: {
          summary: 'List scoped, retention-bounded review and retrieval feedback for evaluation',
          security: secured,
          parameters: [{ name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100 } }],
          responses: { '200': { description: 'Feedback records; no raw queries or document payloads', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
        post: {
          summary: 'Record retrieval feedback using a query fingerprint rather than raw query text',
          security: secured,
          requestBody: { required: true, content: jsonContent(ref('RetrievalFeedbackRequest')) },
          responses: { '201': { description: 'Feedback recorded with 90-day retention', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/memories/{id}': {
        get: {
          summary: 'Get a memory item by ID',
          security: secured,
          parameters: [idParameter],
          responses: {
            '200': { description: 'Memory record', content: jsonContent(ref('MemoryRecord')) },
            ...commonErrors,
            '404': { description: 'Not found', content: jsonContent(ref('ErrorResponse')) },
          },
        },
        patch: {
          summary: 'Correct an existing memory item',
          security: secured,
          parameters: [idParameter, revisionParameter, editModeParameter],
          requestBody: { required: true, content: jsonContent(ref('MemoryCorrection')) },
          responses: {
            '200': { description: 'Updated memory record', content: jsonContent(ref('MemoryRecord')) },
            ...commonErrors,
            ...revisionConflict,
            '404': { description: 'Not found', content: jsonContent(ref('ErrorResponse')) },
          },
        },
        delete: {
          summary: 'Forget (delete) a memory item with audit trail',
          security: secured,
          parameters: [idParameter],
          responses: {
            '200': { description: 'Content-free deletion receipt', content: jsonContent(ref('DeletionReceipt')) },
            ...commonErrors,
            '404': { description: 'Not found', content: jsonContent(ref('ErrorResponse')) },
          },
        },
      },
      '/v1/memories/{id}/versions': {
        get: {
          summary: 'List immutable version history for a memory item',
          security: secured,
          parameters: [idParameter],
          responses: {
            '200': { description: 'Version history', content: jsonContent(ref('MemoryVersionsResponse')) },
            ...commonErrors,
            '404': { description: 'Not found', content: jsonContent(ref('ErrorResponse')) },
          },
        },
      },
      '/v1/maintenance/expire': {
        post: {
          summary: 'Transition past-due memories to expired status with audit trail',
          security: secured,
          responses: {
            '200': { description: 'Expiration summary', content: jsonContent(ref('ExpireResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/maintenance/reindex': {
        post: {
          summary: 'Queue a recoverable memory and document chunk embedding backfill for approved scopes',
          security: secured,
          responses: {
            '202': { description: 'Embedding backfill job queued', content: jsonContent(ref('ReindexResponse')) },
            ...commonErrors,
            '503': { description: 'Embedding provider unavailable', content: jsonContent(ref('ErrorResponse')) },
          },
        },
      },
      '/v1/memory-policies/{scope}': {
        get: {
          summary: 'Read per-horizon validity and review policy for an approved scope',
          security: secured,
          parameters: [{ name: 'scope', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Scope horizon policy', content: jsonContent(ref('ScopeHorizonPolicyResponse')) }, ...commonErrors },
        },
        put: {
          summary: 'Set validity and review policy for future memories only',
          security: secured,
          parameters: [{ name: 'scope', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: jsonContent(ref('ScopeHorizonPolicy')) },
          responses: { '200': { description: 'Policy saved', content: jsonContent(ref('ScopeHorizonPolicyWrite')) }, ...commonErrors },
        },
      },
      '/v1/memory-policies/{scope}/preview': {
        get: {
          summary: 'Preview existing unbounded memory candidates without modifying them',
          security: secured,
          parameters: [{ name: 'scope', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Read-only impact preview', content: jsonContent(ref('ScopeHorizonPolicyPreview')) }, ...commonErrors },
        },
      },
      '/v1/inference-policies/{scope}': {
        get: {
          summary: 'Read explicit per-scope outbound inference consent (absent policy defaults to legacy allow)',
          security: secured,
          parameters: [{ name: 'scope', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Inference consent policy', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
        put: {
          summary: 'Set per-scope outbound chat and embedding consent',
          security: secured,
          parameters: [{ name: 'scope', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: jsonContent({ type: 'object', required: ['inferenceAllowed'], properties: { inferenceAllowed: { type: 'boolean' } }, additionalProperties: false }) },
          responses: { '200': { description: 'Policy saved and audited', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/memories/{id}/review': {
        post: {
          summary: 'Reconfirm, postpone, or disable a review reminder without expiring memory',
          security: secured,
          parameters: [idParameter, revisionParameter],
          requestBody: { required: true, content: jsonContent(ref('MemoryReviewActionRequest')) },
          responses: { '200': { description: 'Updated review schedule and memory revision', content: jsonContent(ref('MemoryRecord')) }, ...commonErrors, ...revisionConflict },
        },
      },
      '/v1/memories/{id}/confirm': {
        post: {
          summary: 'Confirm a proposed memory item',
          security: secured,
          parameters: [idParameter, revisionParameter],
          responses: {
            '200': { description: 'Confirmed memory record', content: jsonContent(ref('MemoryRecord')) },
            ...commonErrors,
            ...revisionConflict,
            '404': { description: 'Not found', content: jsonContent(ref('ErrorResponse')) },
          },
        },
      },
      '/v1/memories/{id}/reject': {
        post: {
          summary: 'Reject a proposed memory item with optional bounded owner feedback',
          security: secured,
          parameters: [idParameter, revisionParameter],
          requestBody: { required: false, content: jsonContent(ref('RejectionFeedbackRequest')) },
          responses: {
            '200': { description: 'Rejected memory record', content: jsonContent(ref('MemoryRecord')) },
            ...commonErrors,
            ...revisionConflict,
            '404': { description: 'Not found', content: jsonContent(ref('ErrorResponse')) },
          },
        },
      },
      '/v1/memories/search': {
        post: {
          summary: 'Search confirmed, currently valid memories',
          security: secured,
          requestBody: { required: true, content: jsonContent(ref('SearchRequest')) },
          responses: {
            '200': { description: 'Matching memories', content: jsonContent(ref('MemoryListResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/context': {
        post: {
          summary: 'Retrieve purpose-scoped context',
          security: secured,
          requestBody: { required: true, content: jsonContent(ref('ContextRequest')) },
          responses: {
            '200': { description: 'Context items and source IDs', content: jsonContent(ref('ContextResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/facts/canonical': {
        get: {
          summary: 'Fetch verified deterministic canonical facts verbatim with explicit missingKeys',
          security: secured,
          parameters: [
            { name: 'scope', in: 'query', schema: { type: 'string', default: 'personal' } },
            { name: 'keys', in: 'query', schema: { type: 'string' }, description: 'Comma-separated fact keys' },
            { name: 'alwaysIncludeOnly', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: {
            '200': { description: 'Deterministic canonical facts map and missingKeys', content: jsonContent(ref('CanonicalFactsResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/facts/canonical/{factKey}': {
        put: {
          summary: 'Upsert a canonical fact (superseding any previous active value atomically)',
          security: secured,
          parameters: [{ name: 'factKey', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: jsonContent(ref('CanonicalFactWrite')) },
          responses: {
            '200': {
              description: 'Persisted canonical fact',
              content: jsonContent({ type: 'object', properties: { fact: ref('CanonicalFactRecord') }, required: ['fact'] }),
            },
            ...commonErrors,
          },
        },
        delete: {
          summary: 'Supersede/delete an active canonical fact',
          security: secured,
          parameters: [
            { name: 'factKey', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'scope', in: 'query', schema: { type: 'string', default: 'personal' } },
          ],
          responses: {
            '204': { description: 'Canonical fact superseded' },
            ...commonErrors,
          },
        },
      },
      '/v1/knowledge-packs': {
        put: {
          summary: 'Create or revise an owner-curated project or book context pack',
          security: secured,
          requestBody: { required: true, content: jsonContent(ref('KnowledgePackWrite')) },
          responses: { '200': { description: 'Persisted pack identity and version', content: jsonContent(ref('KnowledgePack')) }, ...commonErrors },
        },
      },
      '/v1/knowledge-packs/{id}/resolve': {
        post: {
          summary: 'Resolve a pack using only its explicitly granted scopes',
          security: secured,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: { required: true, content: jsonContent(ref('KnowledgePackResolveRequest')) },
          responses: { '200': { description: 'Budgeted context with exact memory revisions and document citations', content: jsonContent(ref('KnowledgePackResolveResponse')) }, ...commonErrors },
        },
      },
      '/v1/knowledge-packs/{id}': {
        delete: {
          summary: 'Delete an owner-curated pack definition',
          security: secured,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '204': { description: 'Pack deleted' }, ...commonErrors },
        },
      },
      '/v1/export': {
        get: {
          summary: 'Export all memories for a scope',
          security: secured,
          parameters: [
            { name: 'scope', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 240 } },
          ],
          responses: {
            '200': { description: 'Exported memories', content: jsonContent(ref('ExportResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/documents': {
        get: {
          summary: 'List document metadata with scope filtering and stable cursor pagination',
          security: secured,
          parameters: [
            { name: 'scope', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 240 } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
            { name: 'cursor', in: 'query', required: false, schema: { type: 'string', maxLength: 512 } },
          ],
          responses: { '200': { description: 'Public document metadata and opaque next cursor', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
        post: {
          summary: 'Register a document and enqueue async ingestion',
          security: secured,
          requestBody: { required: true, content: jsonContent(ref('DocumentCreateRequest')) },
          responses: {
            '201': { description: 'Document registered', content: jsonContent(ref('DocumentRegisterResponse')) },
            ...commonErrors,
          },
        },
      },
      '/v1/documents/upload': {
        post: {
          summary: 'Upload bounded binary document bytes and enqueue isolated extraction',
          security: secured,
          parameters: [
            { name: 'title', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 300 } },
            { name: 'scope', in: 'query', required: false, schema: { type: 'string', default: 'personal' } },
          ],
          requestBody: { required: true, content: {
            'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
            'application/pdf': { schema: { type: 'string', format: 'binary' } },
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { schema: { type: 'string', format: 'binary' } },
            'application/epub+zip': { schema: { type: 'string', format: 'binary' } },
          } },
          responses: { '201': { description: 'Original hash/size recorded; extraction queued', content: jsonContent(ref('DocumentRegisterResponse')) }, ...commonErrors },
        },
      },
      '/v1/documents/{id}/original': {
        get: {
          summary: 'Read original document bytes under an explicit document:read scope',
          security: secured,
          parameters: [idParameter],
          responses: { '200': { description: 'Original bytes with x-content-sha256 and content-length headers' }, ...commonErrors },
        },
      },
      '/v1/documents/{id}/ingest': {
        post: {
          summary: 'Idempotently chunk and index a registered document',
          security: secured,
          parameters: [idParameter],
          responses: { '200': { description: 'Document indexed', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/documents/{id}/jobs': {
        get: {
          summary: 'List safe job status for the authorized current document generation',
          security: secured,
          parameters: [idParameter],
          responses: { '200': { description: 'Scoped job status without raw payload or provider error', content: jsonContent(ref('DocumentJobsResponse')) }, ...commonErrors },
        },
      },
      '/v1/jobs/{id}/retry': {
        post: {
          summary: 'Retry a failed document ingestion without changing its scope or generation',
          security: secured,
          parameters: [idParameter],
          requestBody: { required: true, content: jsonContent(ref('DocumentJobActionRequest')) },
          responses: { '200': { description: 'Retry result and safe current job state', content: jsonContent(ref('DocumentJobActionResponse')) },
            ...commonErrors, '409': { description: 'Stale generation or job is not retryable', content: jsonContent(ref('ErrorResponse')) } },
        },
      },
      '/v1/jobs/{id}/cancel': {
        post: {
          summary: 'Cancel a pending/running document ingestion; stale lease cannot publish chunks',
          security: secured,
          parameters: [idParameter],
          requestBody: { required: true, content: jsonContent(ref('DocumentJobActionRequest')) },
          responses: { '200': { description: 'Cancellation or already-committed result', content: jsonContent(ref('DocumentJobActionResponse')) },
            ...commonErrors, '409': { description: 'Stale generation or job is not cancellable', content: jsonContent(ref('ErrorResponse')) } },
        },
      },
      '/v1/documents/{id}/versions/{generation}': {
        get: {
          summary: 'Resolve an immutable document citation under an authorized scope',
          security: secured,
          parameters: [idParameter, { name: 'generation', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
          responses: { '200': { description: 'Available citation or explicit unavailable/tombstone state', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/documents/search': {
        post: {
          summary: 'Search document chunks with citations',
          security: secured,
          requestBody: { required: true, content: jsonContent(ref('DocumentSearchRequest')) },
          responses: { '200': { description: 'Matching chunks', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
      },
      '/v1/documents/{id}': {
        get: {
          summary: 'Read scoped parser, indexing and embedding status without the original storage key',
          security: secured,
          parameters: [idParameter],
          responses: { '200': { description: 'Document detail and current-generation index metadata', content: jsonContent({ type: 'object' }) }, ...commonErrors },
        },
        delete: {
          summary: 'Delete a document and chunks; return a content-free receipt and schedule original cleanup',
          security: secured,
          parameters: [idParameter],
          responses: { '200': { description: 'Content-free deletion receipt', content: jsonContent(ref('DeletionReceipt')) }, ...commonErrors },
        },
      },
      '/v1/deletions/{id}': {
        get: { summary: 'Read a deletion receipt within granted deletion scopes', security: secured, parameters: [idParameter],
          responses: { '200': { description: 'Deletion receipt without deleted content', content: jsonContent(ref('DeletionReceipt')) }, ...commonErrors } },
      },
      '/v1/deletions/events': {
        get: { summary: 'Poll authorized deletion invalidations without content', security: secured, parameters: [
          { name: 'after', in: 'query', schema: { type: 'string', default: '' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 100 } },
        ], responses: { '200': { description: 'Deletion events scoped to granted memory:delete/document:delete scopes', content: jsonContent({ type: 'object' }) }, ...commonErrors } },
      },
      '/v1/changes': {
        get: { summary: 'Poll content-free incremental changes for one authorized scope and resource kind', security: secured, parameters: [
          { name: 'scope', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 240 } },
          { name: 'kind', in: 'query', required: true, schema: { type: 'string', enum: ['memory','document'] } },
          { name: 'after', in: 'query', schema: { type: 'string', description: 'Opaque cursor bound to the exact scope and kind.' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 100 } },
        ], responses: {
          '200': { description: 'At-least-once content-free changes', content: jsonContent({ type: 'object', properties: {
            resyncRequired: { type: 'boolean', enum: [false] }, items: { type: 'array', items: ref('ScopeChangeEvent') }, nextCursor: { type: 'string' },
          } }) },
          '409': { description: 'Initial snapshot required; finish the scoped snapshot then resume after snapshotCursor', content: jsonContent({ type: 'object' }) },
          '410': { description: 'Cursor retention expired; resync this scope/kind and resume after snapshotCursor', content: jsonContent({ type: 'object' }) },
          ...commonErrors,
        } },
      },
    },
  };
}
