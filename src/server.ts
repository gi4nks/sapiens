import { buildApp } from './app.js';
import { embeddingEndpoint, embeddingToken, readConfig } from './config.js';
import { FileBlobStore } from './documents/blob-store.js';
import { PostgresMemoryRepository } from './memory/postgres.js';
import { OllamaEmbedding, OllamaInference } from './inference/ollama.js';

const config = readConfig();
const repository = new PostgresMemoryRepository(config.DATABASE_URL, config.SAPIENS_SUPPRESSION_HMAC_KEY);
const blobStore = new FileBlobStore(config.SAPIENS_BLOB_DIR);
const embeddingUrl = embeddingEndpoint(config);
const app = buildApp({
  repository,
  blobStore,
  ...(config.INFERENCE_BASE_URL ? { inference: new OllamaInference(config.INFERENCE_BASE_URL, config.INFERENCE_MODEL, fetch, config.INFERENCE_API_TOKEN) } : {}),
  ...(embeddingUrl && config.EMBEDDING_MODEL
    ? { embedding: new OllamaEmbedding(embeddingUrl, config.EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS, fetch, embeddingToken(config)) }
    : {}),
  embeddingMinSimilarity: config.EMBEDDING_MIN_SIMILARITY,
  ...(config.SAPIENS_METRICS_TOKEN ? { metricsToken: config.SAPIENS_METRICS_TOKEN } : {}),
  maxDocumentBytes: config.SAPIENS_MAX_DOCUMENT_BYTES,
  maxDocumentPages: config.SAPIENS_MAX_DOCUMENT_PAGES,
  changeFeedRetentionDays: config.SAPIENS_CHANGE_FEED_RETENTION_DAYS,
  ocrEnabled: config.SAPIENS_OCR_ENABLED,
  trustProxy: config.SAPIENS_TRUST_PROXY,
  rateLimitWindowMs: config.SAPIENS_RATE_LIMIT_WINDOW_MS,
  rateLimitMax: config.SAPIENS_RATE_LIMIT_MAX,
  ipRateLimitMax: config.SAPIENS_IP_RATE_LIMIT_MAX,
  inferenceMaxConcurrent: config.SAPIENS_MAX_INFERENCE_CONCURRENCY,
  inferenceMaxPending: config.SAPIENS_MAX_INFERENCE_PENDING,
  inferenceMaxPerClient: config.SAPIENS_MAX_INFERENCE_PER_CLIENT,
  inferencePendingPerClient: config.SAPIENS_MAX_INFERENCE_PENDING_PER_CLIENT,
  ready: async () => {
    try {
      await repository.ping();
      return (await repository.getSchemaStatus()).ready;
    } catch {
      return false;
    }
  },
});

const close = async () => {
  await app.close();
  await repository.close();
  process.exit(0);
};
process.once('SIGINT', close);
process.once('SIGTERM', close);

await app.listen({ host: config.SAPIENS_HOST, port: config.SAPIENS_PORT });
