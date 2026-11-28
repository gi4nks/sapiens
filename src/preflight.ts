import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { embeddingEndpoint, embeddingToken, readConfig, type Config } from './config.js';
import { OllamaEmbedding } from './inference/ollama.js';
import { PostgresMemoryRepository } from './memory/postgres.js';

function endpointSummary(value: string): { protocol: string; host: string; port: string } {
  const url = new URL(value);
  return { protocol: url.protocol, host: url.hostname, port: url.port || (url.protocol === 'https:' ? '443' : '80') };
}

export function redactedEffectiveConfig(config: Config) {
  const database = new URL(config.DATABASE_URL);
  return {
    runtime: { environment: config.NODE_ENV, bindHost: config.SAPIENS_HOST, port: config.SAPIENS_PORT },
    database: {
      configured: true,
      endpoint: endpointSummary(config.DATABASE_URL),
      database: decodeURIComponent(database.pathname.replace(/^\//, '')),
      credentials: 'redacted',
    },
    blobs: { directory: config.SAPIENS_BLOB_DIR },
    inference: {
      configured: Boolean(config.INFERENCE_BASE_URL),
      ...(config.INFERENCE_BASE_URL ? { endpoint: endpointSummary(config.INFERENCE_BASE_URL) } : {}),
      model: config.INFERENCE_MODEL,
      embedding: { configured: Boolean(embeddingEndpoint(config) && config.EMBEDDING_MODEL),
        ...(embeddingEndpoint(config) ? { endpoint: endpointSummary(embeddingEndpoint(config)!) } : {}), model: config.EMBEDDING_MODEL ?? null,
        dimensions: config.EMBEDDING_DIMENSIONS ?? null, minSimilarity: config.EMBEDDING_MIN_SIMILARITY },
    },
    guards: { rateLimitWindowMs: config.SAPIENS_RATE_LIMIT_WINDOW_MS, requestsPerClient: config.SAPIENS_RATE_LIMIT_MAX,
      requestsPerIp: config.SAPIENS_IP_RATE_LIMIT_MAX, maxInferenceConcurrency: config.SAPIENS_MAX_INFERENCE_CONCURRENCY,
      maxInferencePending: config.SAPIENS_MAX_INFERENCE_PENDING, maxInferencePerClient: config.SAPIENS_MAX_INFERENCE_PER_CLIENT,
      maxInferencePendingPerClient: config.SAPIENS_MAX_INFERENCE_PENDING_PER_CLIENT, metricsTokenConfigured: Boolean(config.SAPIENS_METRICS_TOKEN),
      maxDocumentBytes: config.SAPIENS_MAX_DOCUMENT_BYTES, maxDocumentPages: config.SAPIENS_MAX_DOCUMENT_PAGES,
      changeFeedRetentionDays: config.SAPIENS_CHANGE_FEED_RETENTION_DAYS,
      suppressionHmacKeyConfigured: Boolean(config.SAPIENS_SUPPRESSION_HMAC_KEY),
      ocrEnabled: config.SAPIENS_OCR_ENABLED, ocrLanguage: 'eng' },
  };
}

async function inferenceReadiness(baseUrl: string | undefined, model: string, token?: string): Promise<{ required: false; configured: boolean; ready: boolean | null; code?: string; status?: number }> {
  if (!baseUrl) return { required: false, configured: false, ready: null };
  try {
    const response = await fetch(new URL('/api/tags', baseUrl), { signal: AbortSignal.timeout(3000), ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) });
    if (!response.ok) return { required: false, configured: true, ready: false, code: 'provider_http_error', status: response.status };
    const payload = await response.json().catch(() => null) as { models?: Array<{ model?: string; name?: string }> } | null;
    const found = payload?.models?.some((entry) => [entry.model, entry.name].includes(model) || [entry.model, entry.name].includes(`${model}:latest`));
    return { required: false, configured: true, ready: Boolean(found), ...(found ? {} : { code: 'model_unavailable' }) };
  } catch {
    return { required: false, configured: true, ready: false, code: 'provider_unreachable' };
  }
}

async function embeddingReadiness(config: Config): Promise<{ required: false; configured: boolean; ready: boolean | null; code?: string; model?: string; dimensions?: number }> {
  const baseUrl = embeddingEndpoint(config);
  if (!baseUrl || !config.EMBEDDING_MODEL) return { required: false, configured: false, ready: null };
  try {
    const probe = await new OllamaEmbedding(baseUrl, config.EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS, fetch, embeddingToken(config)).probe();
    return { required: false, configured: true, ...probe };
  } catch {
    return { required: false, configured: true, ready: false, code: 'capability_or_dimension_mismatch' };
  }
}

export async function runPreflight(): Promise<number> {
  let config: Config;
  try {
    config = readConfig();
  } catch (error) {
    const issues = error && typeof error === 'object' && 'issues' in error
      ? (error.issues as Array<{ path?: unknown[]; message?: string }>).map((issue) => ({ path: (issue.path ?? []).join('.'), message: issue.message }))
      : [];
    process.stdout.write(`${JSON.stringify({ configValid: false, issues }, null, 2)}\n`);
    return 1;
  }
  const repository = new PostgresMemoryRepository(config.DATABASE_URL);
  try {
    const [schema, inference, embedding] = await Promise.all([
      repository.getSchemaStatus(), inferenceReadiness(config.INFERENCE_BASE_URL, config.INFERENCE_MODEL, config.INFERENCE_API_TOKEN),
      embeddingReadiness(config),
    ]);
    process.stdout.write(`${JSON.stringify({ configValid: true, effectiveConfig: redactedEffectiveConfig(config), schema, optionalDependencies: { inference, embedding } }, null, 2)}\n`);
    return schema.ready ? 0 : 1;
  } finally {
    await repository.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runPreflight();
}
