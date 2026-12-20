import { z } from 'zod';
import { readFileSync } from 'node:fs';

const optionalPositiveInt = z.preprocess(
  (value) => value === '' || value === undefined ? undefined : Number(value),
  z.number().int().positive().optional(),
);

const positiveInt = (fallback: number, max: number) => z.preprocess(
  (value) => value === '' || value === undefined ? undefined : Number(value),
  z.number().int().min(1).max(max).default(fallback),
);

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SAPIENS_HOST: z.string().default('127.0.0.1'),
  SAPIENS_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  DATABASE_URL: z.string().url(),
  INFERENCE_BASE_URL: z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional()),
  INFERENCE_API_TOKEN: z.preprocess((value) => value === '' ? undefined : value, z.string().min(1).max(4096).optional()),
  INFERENCE_MODEL: z.string().default('qwen3.5:9b-mlx'),
  EMBEDDING_BASE_URL: z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional()),
  EMBEDDING_API_TOKEN: z.preprocess((value) => value === '' ? undefined : value, z.string().min(1).max(4096).optional()),
  EMBEDDING_MODEL: z.string().optional(),
  EMBEDDING_DIMENSIONS: optionalPositiveInt,
  EMBEDDING_MIN_SIMILARITY: z.preprocess((value) => value === undefined || value === '' ? undefined : Number(value), z.number().min(0).max(1).default(0.7)),
  SAPIENS_BLOB_DIR: z.string().default('./data/blobs'),
  SAPIENS_RATE_LIMIT_WINDOW_MS: positiveInt(60_000, 3_600_000),
  SAPIENS_RATE_LIMIT_MAX: positiveInt(120, 100_000),
  SAPIENS_IP_RATE_LIMIT_MAX: positiveInt(300, 100_000),
  SAPIENS_MAX_INFERENCE_CONCURRENCY: positiveInt(2, 32),
  SAPIENS_MAX_INFERENCE_PENDING: z.preprocess((value) => value === '' || value === undefined ? undefined : Number(value), z.number().int().min(0).max(256).default(8)),
  SAPIENS_MAX_INFERENCE_PER_CLIENT: positiveInt(1, 8),
  SAPIENS_MAX_INFERENCE_PENDING_PER_CLIENT: z.preprocess((value) => value === '' || value === undefined ? undefined : Number(value), z.number().int().min(0).max(64).default(2)),
  SAPIENS_METRICS_TOKEN: z.preprocess((value) => value === '' ? undefined : value, z.string().min(32).max(512).optional()),
  SAPIENS_MAX_DOCUMENT_BYTES: positiveInt(10 * 1024 * 1024, 50 * 1024 * 1024),
  SAPIENS_MAX_DOCUMENT_PAGES: positiveInt(100, 500),
  SAPIENS_CHANGE_FEED_RETENTION_DAYS: positiveInt(90, 3650),
  SAPIENS_SUPPRESSION_HMAC_KEY: z.preprocess((value) => value === '' ? undefined : value,
    z.string().min(32).max(512).optional()),
  SAPIENS_OCR_ENABLED: z.preprocess((value) => {
    if (value === undefined || value === '') return undefined;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    return value;
  }, z.boolean().default(true)),
  SAPIENS_TRUST_PROXY: z.preprocess((value) => {
    if (value === undefined || value === '') return undefined;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    return value;
  }, z.boolean().default(false)),
});

export type Config = z.infer<typeof configSchema>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const values = { ...env };
  if (!values.DATABASE_URL && values.DATABASE_URL_FILE) {
    values.DATABASE_URL = readFileSync(values.DATABASE_URL_FILE, 'utf8').trim();
  }
  if (!values.INFERENCE_BASE_URL && values.LLM_ENDPOINT) values.INFERENCE_BASE_URL = values.LLM_ENDPOINT;
  if (!values.INFERENCE_API_TOKEN && values.LLM_API_KEY) values.INFERENCE_API_TOKEN = values.LLM_API_KEY;
  if (!values.INFERENCE_MODEL && values.LLM_MODEL) values.INFERENCE_MODEL = values.LLM_MODEL;
  if (!values.EMBEDDING_BASE_URL && values.LLM_EMBED_ENDPOINT) values.EMBEDDING_BASE_URL = values.LLM_EMBED_ENDPOINT;
  if (!values.EMBEDDING_API_TOKEN && values.LLM_EMBED_API_KEY) values.EMBEDDING_API_TOKEN = values.LLM_EMBED_API_KEY;
  if (!values.EMBEDDING_MODEL && values.LLM_EMBED_MODEL) values.EMBEDDING_MODEL = values.LLM_EMBED_MODEL;
  return configSchema.parse(values);
}

export function embeddingEndpoint(config: Config): string | undefined {
  return config.EMBEDDING_BASE_URL ?? config.INFERENCE_BASE_URL;
}

export function embeddingToken(config: Config): string | undefined {
  return config.EMBEDDING_BASE_URL ? config.EMBEDDING_API_TOKEN : config.EMBEDDING_API_TOKEN ?? config.INFERENCE_API_TOKEN;
}
