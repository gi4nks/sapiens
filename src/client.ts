import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { capturePreviewRequestSchema, contextSchema, documentSearchSchema, knowledgePackResolveSchema, searchSchema } from './contracts.js';
import {
  canonicalFactKeySchema,
  canonicalFactRecordSchema,
  canonicalFactWriteSchema,
  knowledgePackWriteSchema,
  memoryCreateRequestSchema,
  memoryCorrectionSchema,
  memoryRecordSchema,
  memorySuppressionWriteSchema,
} from './memory/types.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

/** Client version derived from package.json so it never drifts. */
export const SAPIENS_CLIENT_VERSION = packageJson.version;

export type MutationOutcome = 'rejected' | 'unknown' | 'not_applicable';

export class SapiensClientError extends Error {
  readonly name = 'SapiensClientError';
  constructor(
    message: string,
    readonly code: string,
    readonly status: number | null,
    readonly outcome: MutationOutcome,
    readonly safeToRetry: boolean,
    readonly details?: Readonly<Record<string, unknown>>,
  ) { super(message); }
}

export interface SapiensClientOptions {
  baseUrl: string;
  token: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export interface RequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
  /** Marks POST-style read endpoints whose failure cannot represent a lost mutation result. */
  readOnly?: boolean;
}

const memorySearchResponseSchema = z.object({
  items: z.array(memoryRecordSchema), fallbackUsed: z.boolean(), recallMode: z.enum(['query', 'recent']),
}).strict();
const contextMemorySchema = memoryRecordSchema.extend({
  channel: z.literal('memory'), evidenceVersion: z.string(), selectionReason: z.enum(['query_relevance', 'recent_fallback']),
});
const contextDocumentSchema = z.object({
  chunkId: z.string().uuid(), documentId: z.string().uuid(), documentTitle: z.string(), scope: z.string(),
  ordinal: z.number().int().nonnegative(), generation: z.number().int().positive(), contentSha256: z.string().length(64),
  textContent: z.string(), locator: z.record(z.string(), z.unknown()), channel: z.literal('document'),
  evidenceVersion: z.string(), selectionReason: z.literal('query_relevance'),
}).strict();
const contextResponseSchema = z.object({
  purpose: z.string(), scope: z.string(),
  canonicalFacts: z.array(canonicalFactRecordSchema).optional(),
  items: z.array(contextMemorySchema), documents: z.array(contextDocumentSchema),
  sourceIds: z.array(z.string().uuid()), contextText: z.string(), timeSnapshot: z.string().datetime(),
  fallbackUsed: z.boolean(), recallMode: z.enum(['query', 'recent']),
  budget: z.object({ requestedTokens: z.number().int(), usedTokens: z.number().int(), tokenizer: z.string(), estimationMarginTokens: z.number().int() }).strict(),
  candidateCounts: z.object({ memories: z.number().int(), documents: z.number().int() }).strict(),
  omittedCounts: z.object({ memories: z.number().int(), documents: z.number().int() }).strict(),
}).strict();
const documentSearchResponseSchema = z.object({ items: z.array(contextDocumentSchema.omit({
  channel: true, evidenceVersion: true, selectionReason: true,
}).strict()) }).strict();
export const deletionReceiptSchema = z.object({
  id: z.string().uuid(), cursor: z.string().min(1).max(512), targetKind: z.enum(['memory','document']),
  targetId: z.string().uuid(), scope: z.string(), currentStore: z.enum(['complete','pending']),
  original: z.enum(['not_applicable','pending','removed','shared']), backup: z.enum(['not_applicable','retained_until_expiry']),
  requestedAt: z.string().datetime(), completedAt: z.string().datetime().nullable(), alreadyDeleted: z.boolean().optional(),
}).strict();
const deletionEventsSchema = z.object({ items: z.array(deletionReceiptSchema), nextCursor: z.string().max(512) }).strict();
const scopeChangeEventSchema = z.object({ scope: z.string(), kind: z.enum(['memory','document']), sequence: z.number().int().positive(),
  cursor: z.string().min(1).max(512), targetId: z.string().uuid(), action: z.enum(['upsert','delete']), revision: z.number().int().positive(),
  changedAt: z.string().datetime() }).strict();
const scopeChangesSchema = z.object({ resyncRequired: z.literal(false), items: z.array(scopeChangeEventSchema), nextCursor: z.string().max(512) }).strict();
const capturePreviewResponseSchema = z.object({ status: z.literal('preview_only'), scope: z.string(),
  items: z.array(memoryCreateRequestSchema), suppressedCandidates: z.number().int().nonnegative(),
  suppressionNotice: z.literal('owner_policy').optional() }).strict();
const memorySuppressionRuleSchema = z.object({ id: z.string().uuid(), scope: z.string(), kind: z.enum(['content','topic','source']),
  active: z.boolean(), createdAt: z.string().datetime(), revokedAt: z.string().datetime().nullable() }).strict();
const memorySuppressionListSchema = z.object({ scope: z.string(), items: z.array(memorySuppressionRuleSchema) }).strict();
const knowledgePackSchema = knowledgePackWriteSchema.extend({ id: z.string().uuid(), version: z.number().int().positive(), updatedBy: z.string(), updatedAt: z.string().datetime() }).strict();
const knowledgePackResolveResponseSchema = z.object({
  pack: z.object({ id: z.string().uuid(), kind: z.enum(['book','project']), externalId: z.string(), label: z.string(), version: z.number().int().positive() }).strict(),
  purpose: z.string(), timeSnapshot: z.string().datetime(), contextText: z.string(),
  budget: z.object({ maxContextBytes: z.number().int(), usedBytes: z.number().int(), metric: z.literal('utf8-bytes') }).strict(),
  scopes: z.object({ memories: z.array(z.string()), documents: z.array(z.string()) }).strict(),
  items: z.array(contextMemorySchema), documents: z.array(contextDocumentSchema), sourceIds: z.array(z.string().uuid()),
  citationIds: z.array(z.string().uuid()), omittedCounts: z.object({ memories: z.number().int().nonnegative(), documents: z.number().int().nonnegative() }).strict(),
}).strict();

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
  }).strict()),
  items: z.array(canonicalFactRecordSchema),
  missingKeys: z.array(z.string()),
  timeSnapshot: z.string().datetime(),
}).strict();
const canonicalFactUpsertResponseSchema = z.object({
  fact: canonicalFactRecordSchema,
}).strict();

function isMutation(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

/** Small versioned REST client. It never retries automatically or treats a transport timeout as a confirmed rollback. */
export class SapiensClient {
  private readonly fetcher: typeof fetch;
  private readonly baseUrl: URL;
  private readonly timeoutMs: number;

  constructor(private readonly options: SapiensClientOptions) {
    this.baseUrl = new URL(options.baseUrl);
    if (!['http:', 'https:'].includes(this.baseUrl.protocol) || this.baseUrl.username || this.baseUrl.password) {
      throw new Error('Sapiens baseUrl must be an HTTP(S) URL without embedded credentials.');
    }
    if (!options.token) throw new Error('Sapiens bearer token is required.');
    this.timeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 120_000) {
      throw new Error('timeoutMs must be an integer between 100 and 120000.');
    }
    this.fetcher = options.fetcher ?? fetch;
  }

  async request<T>(method: string, path: string, body?: unknown, expectedRevision?: number, requestOptions: RequestOptions = {}): Promise<T> {
    const mutating = !requestOptions.readOnly && isMutation(method);
    const safeToRetry = !mutating || Boolean(requestOptions.idempotencyKey);
    const headers: Record<string, string> = { authorization: `Bearer ${this.options.token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (expectedRevision !== undefined) headers['if-match'] = `"revision-${expectedRevision}"`;
    if (requestOptions.idempotencyKey) headers['idempotency-key'] = requestOptions.idempotencyKey;
    const timedSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = requestOptions.signal ? AbortSignal.any([timedSignal, requestOptions.signal]) : timedSignal;
    let response: Response;
    try {
      response = await this.fetcher(new URL(path, this.baseUrl), {
        method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal,
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      const aborted = error instanceof Error && error.name === 'AbortError';
      const code = timedOut ? 'transport_timeout' : aborted ? 'request_aborted' : 'transport_error';
      const message = mutating
        ? `Sapiens mutation outcome is unknown (${code}); it may have committed. Inspect the resource before retrying${requestOptions.idempotencyKey ? ' with the same Idempotency-Key' : ''}.`
        : `Sapiens request could not be completed (${code}).`;
      throw new SapiensClientError(message, code, null, mutating ? 'unknown' : 'not_applicable', safeToRetry);
    }
    if (response.status === 204) {
      const cleanupJobId = response.headers.get('x-sapiens-cleanup-job');
      return { deleted: true, ...(cleanupJobId ? { cleanupJobId, originalCleanup: 'pending' } : {}) } as T;
    }
    let payload: unknown;
    try { payload = await response.json(); }
    catch {
      const outcome = mutating && (response.ok || response.status >= 500) ? 'unknown' : mutating ? 'rejected' : 'not_applicable';
      const code = 'invalid_response';
      const message = outcome === 'unknown'
        ? 'Sapiens mutation outcome is unknown; the server returned an unreadable response and the mutation may have committed.'
        : `Sapiens API returned an unreadable response (${response.status}).`;
      throw new SapiensClientError(message, code, response.status, outcome, safeToRetry);
    }
    if (!response.ok) {
      const bodyError = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error : `http_${response.status}`;
      const outcome = mutating && response.status >= 500 ? 'unknown' : mutating ? 'rejected' : 'not_applicable';
      const message = outcome === 'unknown'
        ? `Sapiens mutation outcome is unknown (${response.status}: ${bodyError}); it may have committed.`
        : `Sapiens API error (${response.status}): ${bodyError}`;
      const detailsBody = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
      const details = detailsBody && (bodyError === 'change_resync_required' || bodyError === 'change_cursor_expired') &&
        typeof detailsBody.snapshotCursor === 'string' && typeof detailsBody.scope === 'string' && typeof detailsBody.kind === 'string'
        ? { snapshotCursor: detailsBody.snapshotCursor, scope: detailsBody.scope, kind: detailsBody.kind } : undefined;
      throw new SapiensClientError(message, bodyError, response.status, outcome, safeToRetry, details);
    }
    return payload as T;
  }

  private async validated<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown,
    expectedRevision?: number, requestOptions: RequestOptions = {}): Promise<T> {
    const raw = await this.request<unknown>(method, path, body, expectedRevision, requestOptions);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
    const mutating = !requestOptions.readOnly && isMutation(method);
      throw new SapiensClientError(
        mutating ? 'Sapiens mutation outcome is unknown; the response did not match the client contract and may have committed.'
          : 'Sapiens API response did not match the client contract.',
        'invalid_response', null, mutating ? 'unknown' : 'not_applicable', !mutating || Boolean(requestOptions.idempotencyKey),
      );
    }
    return parsed.data;
  }

  getMemory(id: string): Promise<z.infer<typeof memoryRecordSchema>> {
    return this.validated('GET', `/v1/memories/${encodeURIComponent(id)}`, memoryRecordSchema);
  }

  searchMemories(input: SapiensSearchInput): Promise<z.infer<typeof memorySearchResponseSchema>> {
    const request = searchSchema.parse(input);
    return this.validated('POST', '/v1/memories/search', memorySearchResponseSchema, request, undefined, { readOnly: true });
  }

  getContext(input: SapiensContextInput): Promise<z.infer<typeof contextResponseSchema>> {
    const request = contextSchema.parse(input);
    return this.validated('POST', '/v1/context', contextResponseSchema, request, undefined, { readOnly: true });
  }

  putKnowledgePack(input: z.input<typeof knowledgePackWriteSchema>): Promise<z.infer<typeof knowledgePackSchema>> {
    const request = knowledgePackWriteSchema.parse(input);
    return this.validated('PUT', '/v1/knowledge-packs', knowledgePackSchema, request);
  }

  resolveKnowledgePack(id: string, input: SapiensKnowledgePackResolveInput): Promise<z.infer<typeof knowledgePackResolveResponseSchema>> {
    if (!z.string().uuid().safeParse(id).success) throw new Error('invalid_knowledge_pack_id');
    const request = knowledgePackResolveSchema.parse(input);
    return this.validated('POST', `/v1/knowledge-packs/${encodeURIComponent(id)}/resolve`, knowledgePackResolveResponseSchema, request, undefined, { readOnly: true });
  }

  deleteKnowledgePack(id: string): Promise<{ deleted: boolean }> {
    if (!z.string().uuid().safeParse(id).success) throw new Error('invalid_knowledge_pack_id');
    return this.validated('DELETE', `/v1/knowledge-packs/${encodeURIComponent(id)}`, z.object({ deleted: z.literal(true) }).strict());
  }

  proposeMemory(input: SapiensProposeInput, options: RequestOptions = {}): Promise<z.infer<typeof memoryRecordSchema>> {
    const request = memoryCreateRequestSchema.parse(input);
    return this.validated('POST', '/v1/memories', memoryRecordSchema, request, undefined, options);
  }

  correctMemory(id: string, input: z.input<typeof memoryCorrectionSchema>, expectedRevision: number): Promise<z.infer<typeof memoryRecordSchema>> {
    const request = memoryCorrectionSchema.parse(input);
    return this.validated('PATCH', `/v1/memories/${encodeURIComponent(id)}`, memoryRecordSchema, request, expectedRevision);
  }

  searchDocuments(input: SapiensDocumentSearchInput): Promise<z.infer<typeof documentSearchResponseSchema>> {
    const request = documentSearchSchema.parse(input);
    return this.validated('POST', '/v1/documents/search', documentSearchResponseSchema, request, undefined, { readOnly: true });
  }

  forgetMemory(id: string): Promise<z.infer<typeof deletionReceiptSchema>> {
    return this.validated('DELETE', `/v1/memories/${encodeURIComponent(id)}`, deletionReceiptSchema);
  }

  getDeletionReceipt(id: string): Promise<z.infer<typeof deletionReceiptSchema>> {
    return this.validated('GET', `/v1/deletions/${encodeURIComponent(id)}`, deletionReceiptSchema, undefined, undefined, { readOnly: true });
  }

  listDeletionEvents(after = '', limit = 100): Promise<z.infer<typeof deletionEventsSchema>> {
    if (after.length > 512 || !/^[A-Za-z0-9_-]*$/.test(after) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid_deletion_event_cursor');
    return this.validated('GET', `/v1/deletions/events?after=${encodeURIComponent(after)}&limit=${limit}`, deletionEventsSchema, undefined, undefined, { readOnly: true });
  }

  listScopeChanges(scope: string, kind: 'memory' | 'document', after: string, limit = 100): Promise<z.infer<typeof scopeChangesSchema>> {
    if (!scope.trim() || scope.length > 240 || after.length > 512 || !/^[A-Za-z0-9_-]*$/.test(after) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('invalid_change_feed_request');
    }
    const query = new URLSearchParams({ scope, kind, after, limit: String(limit) });
    return this.validated('GET', `/v1/changes?${query}`, scopeChangesSchema, undefined, undefined, { readOnly: true });
  }

  previewMemoryCapture(input: z.input<typeof capturePreviewRequestSchema>): Promise<z.infer<typeof capturePreviewResponseSchema>> {
    const request = capturePreviewRequestSchema.parse(input);
    return this.validated('POST', '/v1/memories/capture-preview', capturePreviewResponseSchema, request, undefined, { readOnly: true });
  }

  listMemorySuppressions(scope: string): Promise<z.infer<typeof memorySuppressionListSchema>> {
    if (!scope.trim() || scope.length > 240) throw new Error('invalid_suppression_scope');
    const query = new URLSearchParams({ scope });
    return this.validated('GET', `/v1/memory-suppressions?${query}`, memorySuppressionListSchema, undefined, undefined, { readOnly: true });
  }

  addMemorySuppression(input: z.input<typeof memorySuppressionWriteSchema>): Promise<z.infer<typeof memorySuppressionRuleSchema>> {
    const request = memorySuppressionWriteSchema.parse(input);
    return this.validated('POST', '/v1/memory-suppressions', memorySuppressionRuleSchema, request);
  }

  revokeMemorySuppression(id: string, scope: string): Promise<z.infer<typeof memorySuppressionRuleSchema>> {
    if (!z.string().uuid().safeParse(id).success || !scope.trim() || scope.length > 240) throw new Error('invalid_suppression_target');
    return this.validated('DELETE', `/v1/memory-suppressions/${encodeURIComponent(id)}?${new URLSearchParams({ scope })}`, memorySuppressionRuleSchema);
  }

  getCanonicalFacts(options: { scope?: string; keys?: string[]; alwaysIncludeOnly?: boolean } = {}): Promise<z.infer<typeof canonicalFactsResponseSchema>> {
    const scope = (options.scope ?? 'personal').trim() || 'personal';
    const params = new URLSearchParams({ scope });
    if (options.keys?.length) {
      for (const key of options.keys) canonicalFactKeySchema.parse(key);
      params.set('keys', options.keys.join(','));
    }
    if (options.alwaysIncludeOnly !== undefined) {
      params.set('alwaysIncludeOnly', String(options.alwaysIncludeOnly));
    }
    return this.validated('GET', `/v1/facts/canonical?${params}`, canonicalFactsResponseSchema, undefined, undefined, { readOnly: true });
  }

  setCanonicalFact(factKey: string, input: z.input<typeof canonicalFactWriteSchema>): Promise<z.infer<typeof canonicalFactUpsertResponseSchema>> {
    const key = canonicalFactKeySchema.parse(factKey);
    const body = canonicalFactWriteSchema.parse(input);
    return this.validated('PUT', `/v1/facts/canonical/${encodeURIComponent(key)}`, canonicalFactUpsertResponseSchema, body);
  }
}

export type SapiensSearchInput = z.input<typeof searchSchema>;
export type SapiensContextInput = z.input<typeof contextSchema>;
export type SapiensKnowledgePackResolveInput = z.input<typeof knowledgePackResolveSchema>;
export type SapiensProposeInput = z.input<typeof memoryCreateRequestSchema>;
export type SapiensDocumentSearchInput = z.input<typeof documentSearchSchema>;
