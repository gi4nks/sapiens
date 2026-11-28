import { describe, expect, it, vi } from 'vitest';
import { OllamaEmbedding, OllamaInference } from '../src/inference/ollama.js';

describe('configurable Ollama inference adapter', () => {
  it('requests Qwen with thinking disabled and validates structured output', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model: 'qwen3.5:9b-mlx', message: { content: JSON.stringify({ memories: [{
        content: 'Preferisce risposte concise in italiano.', kind: 'preference', horizon: 'long', topic: 'stile-risposte', confidence: 0.96,
      }] }) },
    }), { status: 200 }));
    const inference = new OllamaInference('http://inference.local:8001', 'qwen3.5:9b-mlx', request);
    const result = await inference.extract('Preferisco risposte concise in italiano.');
    expect(result).toHaveLength(1);
    expect(result[0]?.horizon).toBe('long');
    const [, init] = request.mock.calls[0]!;
    expect(JSON.parse(String(init?.body)).think).toBe(false);
  });

  it('sends independent bearer credentials to separately configured generation and embedding endpoints', async () => {
    const generationRequest = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ model: 'qwen3.5:9b-mlx', message: { content: '{"memories":[]}' } }), { status: 200 }));
    const embeddingRequest = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ embeddings: [[0.1, 0.2]] }), { status: 200 }));
    await new OllamaInference('http://generation.local', 'qwen3.5:9b-mlx', generationRequest, 'gen-secret').extract('test context');
    await new OllamaEmbedding('http://embedding.local', 'embed-v2', 2, embeddingRequest, 'embed-secret').embed('test');
    expect(String(generationRequest.mock.calls[0]?.[0])).toContain('generation.local');
    expect((generationRequest.mock.calls[0]?.[1]?.headers as Record<string, string>).authorization).toBe('Bearer gen-secret');
    expect(String(embeddingRequest.mock.calls[0]?.[0])).toContain('embedding.local');
    expect((embeddingRequest.mock.calls[0]?.[1]?.headers as Record<string, string>).authorization).toBe('Bearer embed-secret');
  });

  it('fails the capability probe on dimension mismatch without including provider credentials', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: 'embed-v2', model: 'embed-v2', digest: 'sha256:abc' }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ embeddings: [[0.1, 0.2]] }), { status: 200 }));
    const embedding = new OllamaEmbedding('http://embedding.local', 'embed-v2', 3, request, 'never-log-this');
    let failure = '';
    try { await embedding.probe(); } catch (error) { failure = error instanceof Error ? error.message : String(error); }
    expect(failure).toBe('inference provider unavailable');
    expect(failure).not.toContain('never-log-this');
  });

  it('fails closed when the model identity or structured response is invalid', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      model: 'other-model', message: { content: '{"memories":[]}' },
    }), { status: 200 }));
    const inference = new OllamaInference('http://inference.local:8001', 'qwen3.5:9b-mlx', request);
    await expect(inference.extract('Ricordo di questa preferenza stabile.')).rejects.toThrow('inference provider unavailable');
  });

  it('requests embeddings and enforces expected dimensions', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ embeddings: [[0.1, 0.2]] }), { status: 200 }));
    const embedding = new OllamaEmbedding('http://inference.local:11434', 'nomic-embed-text', 3, request);
    await expect(embedding.embed('test')).resolves.toEqual([0.1, 0.2, 0.3]);
    await expect(embedding.embed('test')).rejects.toThrow('inference provider unavailable');
  });

  it('uses Ollama model content digest as the embedding fingerprint and refreshes it after the cache window', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest', model: 'nomic-embed-text:latest', digest: 'sha256:first' }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest', model: 'nomic-embed-text:latest', digest: 'sha256:second' }] }), { status: 200 }));
    const embedding = new OllamaEmbedding('http://inference.local:11434', 'nomic-embed-text', 3, request);
    await expect(embedding.fingerprint()).resolves.toBe('sha256:first');
    await expect(embedding.fingerprint()).resolves.toBe('sha256:first');
    expect(request).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 31_000);
      await expect(embedding.fingerprint()).resolves.toBe('sha256:second');
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
