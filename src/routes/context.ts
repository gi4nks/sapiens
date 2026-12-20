import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { BlobStore } from '../documents/blob-store.js';
import { InferenceBusyError, InferenceConcurrencyGate } from '../inference/concurrency-gate.js';
import type { EmbeddingProvider, OllamaInference } from '../inference/ollama.js';
import type { MemoryRecord, MemoryRepository, SearchEmbedding } from '../memory/types.js';
import { FixedWindowLimiter } from '../request-limiter.js';
import { OperationalTelemetry } from '../telemetry.js';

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

export interface RecallResult {
  items: unknown[];
  fallbackUsed: boolean;
  recallMode: 'query' | 'recent';
}

/** Shared per-request helpers and cross-cutting services used by route plugins. */
export interface RouteContext {
  repository: MemoryRepository;
  options: AppOptions;
  telemetry: OperationalTelemetry;
  inferenceGate: InferenceConcurrencyGate;
  clientLimiter: FixedWindowLimiter;
  ipLimiter: FixedWindowLimiter;
  observedRevision(request: FastifyRequest): { expectedRevision?: number };
  idempotencyKey(request: FastifyRequest): string | null | 'invalid';
  payloadDigest(value: unknown): string;
  embedRecordBestEffort(record: MemoryRecord): Promise<void>;
  embedQueryBestEffort(query: string, scopes: string[], client: string): Promise<SearchEmbedding | undefined>;
  requireCapability<K extends keyof MemoryRepository>(
    reply: FastifyReply,
    capability: K,
    error: string,
  ): NonNullable<MemoryRepository[K]> | undefined;
  recall(
    reply: FastifyReply,
    query: string,
    limit: number,
    scopes: string[],
    client: string,
    mode: 'query' | 'recent',
    fallback: 'none' | 'recent',
  ): Promise<RecallResult | undefined>;
}

export function createRouteContext(options: AppOptions): RouteContext {
  const repository = options.repository;
  const telemetry = new OperationalTelemetry();
  const clientLimiter = new FixedWindowLimiter(options.rateLimitWindowMs ?? 60_000, options.rateLimitMax ?? 120);
  const ipLimiter = new FixedWindowLimiter(options.rateLimitWindowMs ?? 60_000, options.ipRateLimitMax ?? 300);
  const inferenceGate = new InferenceConcurrencyGate(options.inferenceMaxConcurrent ?? 2, options.inferenceMaxPending ?? 8,
    options.inferenceMaxPerClient ?? 1, options.inferencePendingPerClient ?? 2);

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
    if (!options.embedding || !repository.ensureEmbeddingProfile || !repository.setMemoryEmbedding) return;
    try {
      if (repository.isInferenceAllowed && !await repository.isInferenceAllowed(record.scope)) return;
      const embeddingInput = `${record.topic}: ${record.content}`;
      const [vector, modelFingerprint] = await inferenceGate.run(() => Promise.all([
        options.embedding!.embed(embeddingInput),
        options.embedding!.fingerprint
          ? options.embedding!.fingerprint()
          : Promise.resolve(createHash('sha256').update(`${options.embedding!.provider}:${options.embedding!.model}`).digest('hex')),
      ]), record.source.client);
      const profileId = await repository.ensureEmbeddingProfile(
        options.embedding.provider,
        options.embedding.model,
        vector.length,
      );
      await repository.setMemoryEmbedding(record.id, profileId, vector, {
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
    if (!options.embedding || !repository.ensureEmbeddingProfile) return undefined;
    try {
      if (repository.isInferenceAllowed) {
        for (const scope of scopes) if (!await repository.isInferenceAllowed(scope)) return undefined;
      }
      const [vector, modelFingerprint] = await inferenceGate.run(() => Promise.all([
        options.embedding!.embed(query),
        options.embedding!.fingerprint
          ? options.embedding!.fingerprint()
          : Promise.resolve(createHash('sha256').update(`${options.embedding!.provider}:${options.embedding!.model}`).digest('hex')),
      ]), client);
      const profileId = await repository.ensureEmbeddingProfile(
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
    const method = repository[capability];
    if (method == null) {
      if (!reply.sent) reply.code(503).send({ error });
      return undefined;
    }
    return (method as (...args: never[]) => unknown).bind(repository) as NonNullable<MemoryRepository[K]>;
  }

  async function recall(reply: FastifyReply, query: string, limit: number, scopes: string[], client: string, mode: 'query' | 'recent', fallback: 'none' | 'recent'): Promise<RecallResult | undefined> {
    if (mode === 'recent') {
      const recent = requireCapability(reply, 'recent', 'recall_unavailable');
      if (!recent) return undefined;
      return { items: await recent(limit, scopes), fallbackUsed: false, recallMode: 'recent' };
    }
    const embedding = await embedQueryBestEffort(query, scopes, client);
    const items = await repository.search(query, limit, scopes, embedding);
    if (items.length === 0 && fallback === 'recent') {
      const recent = requireCapability(reply, 'recent', 'recall_unavailable');
      if (!recent) return undefined;
      return { items: await recent(limit, scopes), fallbackUsed: true, recallMode: 'recent' };
    }
    return { items, fallbackUsed: false, recallMode: 'query' };
  }

  return {
    repository,
    options,
    telemetry,
    inferenceGate,
    clientLimiter,
    ipLimiter,
    observedRevision,
    idempotencyKey,
    payloadDigest,
    embedRecordBestEffort,
    embedQueryBestEffort,
    requireCapability,
    recall,
  };
}
