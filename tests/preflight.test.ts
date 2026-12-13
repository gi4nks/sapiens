import { describe, expect, it } from 'vitest';
import { embeddingToken, readConfig } from '../src/config.js';
import { redactedEffectiveConfig } from '../src/preflight.js';

describe('deployment preflight configuration', () => {
  it('redacts database URL credentials and supports inference being absent', () => {
    const config = readConfig({ DATABASE_URL: 'postgres://private-user:do-not-print@db.internal:5432/sapiens', INFERENCE_BASE_URL: '' });
    const output = JSON.stringify(redactedEffectiveConfig(config));
    expect(output).toContain('db.internal');
    expect(output).toContain('configured":false');
    expect(output).not.toContain('private-user');
    expect(output).not.toContain('do-not-print');
  });

  it('reports distinct redacted embedding endpoint and credentials', () => {
    const config = readConfig({ DATABASE_URL: 'postgres://user:pass@db.internal/sapiens',
      INFERENCE_BASE_URL: 'http://generation.local:8001', INFERENCE_API_TOKEN: 'generation-secret',
      EMBEDDING_BASE_URL: 'http://embedding.local:8002', EMBEDDING_API_TOKEN: 'embedding-secret',
      EMBEDDING_MODEL: 'embed-v2', EMBEDDING_DIMENSIONS: '768' });
    const output = JSON.stringify(redactedEffectiveConfig(config));
    expect(output).toContain('generation.local');
    expect(output).toContain('embedding.local');
    expect(output).toContain('embed-v2');
    expect(output).not.toContain('generation-secret');
    expect(output).not.toContain('embedding-secret');
    expect(embeddingToken(config)).toBe('embedding-secret');
  });

  it('does not send the generation token to a separately configured embedding endpoint', () => {
    const config = readConfig({ DATABASE_URL: 'postgres://user:pass@db.internal/sapiens',
      INFERENCE_BASE_URL: 'http://generation.local', INFERENCE_API_TOKEN: 'generation-secret',
      EMBEDDING_BASE_URL: 'http://embedding.local', EMBEDDING_MODEL: 'embed-v2' });
    expect(embeddingToken(config)).toBeUndefined();
  });

  it('accepts unified LLM_* environment aliases aligned with lens and ph', () => {
    const config = readConfig({
      DATABASE_URL: 'postgres://user:pass@db.internal/sapiens',
      LLM_ENDPOINT: 'http://omlx.local:8010/v1',
      LLM_MODEL: 'qwen3.5:9b-mlx',
      LLM_API_KEY: 'llm-secret',
      LLM_EMBED_ENDPOINT: 'http://embed.local:8002',
      LLM_EMBED_MODEL: 'bge-m3',
      LLM_EMBED_API_KEY: 'embed-secret',
    });
    expect(config.INFERENCE_BASE_URL).toBe('http://omlx.local:8010/v1');
    expect(config.INFERENCE_MODEL).toBe('qwen3.5:9b-mlx');
    expect(config.INFERENCE_API_TOKEN).toBe('llm-secret');
    expect(config.EMBEDDING_BASE_URL).toBe('http://embed.local:8002');
    expect(config.EMBEDDING_MODEL).toBe('bge-m3');
    expect(embeddingToken(config)).toBe('embed-secret');
  });
});
