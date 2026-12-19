import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryRepository } from '../src/memory/types.js';
import { processNextJob } from '../src/worker.js';

afterEach(() => { vi.useRealTimers(); vi.doUnmock('../src/memory/postgres.js'); vi.doUnmock('../src/config.js'); vi.doUnmock('../src/documents/blob-store.js'); vi.resetModules(); });

describe('worker repository construction', () => {
  it('constructs the memory repository with the suppression hmac key', async () => {
    vi.resetModules();
    const repositoryCtor = vi.fn();
    const close = vi.fn(async () => {});
    const configMock = {
      readConfig: () => ({
        DATABASE_URL: 'postgres://test', SAPIENS_SUPPRESSION_HMAC_KEY: 'suppression-key',
        SAPIENS_BLOB_DIR: '/tmp/blobs', EMBEDDING_MODEL: '', SAPIENS_CHANGE_FEED_RETENTION_DAYS: 7,
        SAPIENS_MAX_DOCUMENT_BYTES: 1024, SAPIENS_MAX_DOCUMENT_PAGES: 1, SAPIENS_OCR_ENABLED: false,
      }),
      embeddingEndpoint: () => undefined,
      embeddingToken: () => undefined,
    };
    vi.doMock('../src/config.js', () => configMock);
    vi.doMock('../src/memory/postgres.js', () => ({
      PostgresMemoryRepository: class {
        constructor(...args: unknown[]) { repositoryCtor(...args); }
        listScopesWithDueMemories = async () => [];
        claimNextJob = async () => null;
        close = close;
      },
    }));
    vi.doMock('../src/documents/blob-store.js', () => ({ FileBlobStore: vi.fn() }));
    const { runWorkerLoop } = await import('../src/worker.js');
    const loop = runWorkerLoop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.emit('SIGINT');
    await loop;
    expect(repositoryCtor).toHaveBeenCalledWith('postgres://test', 'suppression-key');
    expect(close).toHaveBeenCalled();
  });
});

describe('leased worker execution (processNextJob)', () => {
  it('does not claim a job until the required schema migration is present', async () => {
    const claim = vi.fn(async () => null);
    const repository = {
      getSchemaStatus: async () => ({ ready: false, requiredVersion: '022_memory-feedback-delete-cascade.sql', latestApplied: '019_memory-suppression-rules.sql', missing: ['020_knowledge-packs.sql', '021_search_trigram_indexes.sql', '022_memory-feedback-delete-cascade.sql'] }),
      claimNextJob: claim, completeJob: vi.fn(), failJob: vi.fn(),
    } as unknown as MemoryRepository;
    expect(await processNextJob({ repository, blobStore: { get: vi.fn(), put: vi.fn(), delete: vi.fn() } })).toBe(false);
    expect(claim).not.toHaveBeenCalled();
  });

  it('reduces synthetic provider or database exceptions to a stable safe job reason code', async () => {
    const fail = vi.fn();
    const repository = {
      claimNextJob: async () => ({ id: 'failure-job', kind: 'memory_expire', payload: { scopes: ['personal'] }, leaseToken: 'lease' }),
      completeJob: vi.fn(), failJob: fail, expireDue: async () => { throw new Error('Bearer CANARY-SECRET-AND-CONTENT'); },
    } as unknown as MemoryRepository;
    await processNextJob({ repository, blobStore: { get: vi.fn(), put: vi.fn(), delete: vi.fn() } });
    expect(fail).toHaveBeenCalledWith('failure-job', 'job_failed', 60, 'lease', false);
    expect(JSON.stringify(fail.mock.calls)).not.toContain('CANARY-SECRET-AND-CONTENT');
  });

  it('completes a denied-scope embedding backfill without contacting the provider', async () => {
    const embed = vi.fn(async () => [1, 0]);
    const complete = vi.fn();
    const repository = {
      claimNextJob: async () => ({ id: 'denied-backfill', kind: 'embedding_backfill', payload: { scopes: ['private'] }, leaseToken: 'lease' }),
      completeJob: complete, failJob: vi.fn(),
      isInferenceAllowed: async () => false,
      ensureEmbeddingProfile: vi.fn(), listMemoriesMissingEmbedding: vi.fn(), setMemoryEmbedding: vi.fn(),
      listChunksMissingEmbedding: vi.fn(), setChunkEmbedding: vi.fn(),
    } as unknown as MemoryRepository;
    await processNextJob({ repository, blobStore: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
      embedding: { provider: 'test', model: 'test', embed } });
    expect(embed).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledWith('denied-backfill', 'lease');
  });

  it('backfills allowed scopes while skipping denied scopes without aborting the job', async () => {
    const embed = vi.fn(async () => [1, 0]);
    const complete = vi.fn();
    const fail = vi.fn();
    const setMemoryEmbedding = vi.fn();
    let listed = false;
    const repository = {
      claimNextJob: async () => ({ id: 'mixed-backfill', kind: 'embedding_backfill', payload: { scopes: ['allowed-scope', 'denied-scope'] }, leaseToken: 'lease' }),
      completeJob: complete, failJob: fail,
      isInferenceAllowed: async (scope: string) => scope === 'allowed-scope',
      ensureEmbeddingProfile: vi.fn(async () => 'profile'),
      listMemoriesMissingEmbedding: vi.fn(async (_profileId: string, scopes: string[]) => {
        if (listed) return [];
        listed = true;
        expect(scopes).toEqual(['allowed-scope']);
        return [{ id: 'mem-1', topic: 'topic', content: 'content', revision: 1, inputSha256: 'sha' }];
      }),
      setMemoryEmbedding,
      listChunksMissingEmbedding: vi.fn(async () => []), setChunkEmbedding: vi.fn(),
    } as unknown as MemoryRepository;
    expect(await processNextJob({ repository, blobStore: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
      embedding: { provider: 'test', model: 'test', embed } })).toBe(true);
    expect(setMemoryEmbedding).toHaveBeenCalledTimes(1);
    expect(setMemoryEmbedding.mock.calls[0][0]).toBe('mem-1');
    expect(complete).toHaveBeenCalledWith('mixed-backfill', 'lease');
    expect(fail).not.toHaveBeenCalled();
  });

  it('records an embed failure and keeps backfilling after a single transient embed error', async () => {
    const embed = vi.fn(async (text: string) => {
      if (text.includes('flaky')) throw new Error('transient_provider_error');
      return [1, 0];
    });
    const complete = vi.fn();
    const fail = vi.fn();
    const updateJobProgress = vi.fn(async () => true);
    const setChunkEmbedding = vi.fn();
    let memoryListed = false;
    let chunkListed = false;
    const repository = {
      claimNextJob: async () => ({ id: 'flaky-backfill', kind: 'embedding_backfill', payload: { scopes: ['personal'] }, leaseToken: 'lease' }),
      completeJob: complete, failJob: fail, updateJobProgress,
      ensureEmbeddingProfile: vi.fn(async () => 'profile'),
      listMemoriesMissingEmbedding: vi.fn(async () => {
        if (memoryListed) return [];
        memoryListed = true;
        return [{ id: 'mem-1', topic: 'flaky', content: 'content', revision: 1, inputSha256: 'sha' }];
      }),
      setMemoryEmbedding: vi.fn(),
      listChunksMissingEmbedding: vi.fn(async () => {
        if (chunkListed) return [];
        chunkListed = true;
        return [
          { id: 'chunk-1', textContent: 'flaky chunk', generation: 1, inputSha256: 'sha', modelFingerprint: 'fp' },
          { id: 'chunk-2', textContent: 'healthy chunk', generation: 1, inputSha256: 'sha', modelFingerprint: 'fp' },
        ];
      }),
      setChunkEmbedding,
    } as unknown as MemoryRepository;
    expect(await processNextJob({ repository, blobStore: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
      embedding: { provider: 'test', model: 'test', embed } })).toBe(true);
    expect(setChunkEmbedding).toHaveBeenCalledTimes(1);
    expect(setChunkEmbedding.mock.calls[0][0]).toBe('chunk-2');
    expect(updateJobProgress).toHaveBeenCalledWith('flaky-backfill', 'lease', 'embedding', 99);
    expect(complete).toHaveBeenCalledWith('flaky-backfill', 'lease');
    expect(fail).not.toHaveBeenCalled();
  });

  it('does not reinterpret a legacy job as permission to publish a newer generation', async () => {
    const read = vi.fn();
    const fail = vi.fn();
    const repository = {
      claimNextJob: async () => ({ id: 'legacy', kind: 'document_ingest', payload: { documentId: 'doc', scope: 'personal' }, leaseToken: 'lease' }),
      completeJob: vi.fn(), failJob: fail,
      getDocument: async () => ({ id: 'doc', scope: 'personal', generation: 2, blobKey: 'synthetic', mimeType: 'text/plain' }),
      replaceDocumentChunks: vi.fn(),
    } as unknown as MemoryRepository;
    await processNextJob({ repository, blobStore: { get: read, put: vi.fn(), delete: vi.fn() } });
    expect(read).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith('legacy', 'stale_document_generation', 60, 'lease', false);
  });

  it('renews long work, then stops publication permanently after losing its lease', async () => {
    vi.useFakeTimers();
    const job = { id: '11111111-1111-4111-8111-111111111111', kind: 'document_ingest',
      payload: { documentId: 'document', scope: 'personal', generation: 1 }, status: 'running', attempts: 1,
      leaseToken: '22222222-2222-4222-8222-222222222222' };
    let release!: () => void;
    let started!: () => void;
    const active = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const renew = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true);
    const replace = vi.fn();
    const fail = vi.fn();
    const complete = vi.fn();
    const repository = {
      claimNextJob: async () => job, renewJobLease: renew, completeJob: complete, failJob: fail,
      getDocument: async () => ({ id: 'document', scope: 'personal', blobKey: 'synthetic', generation: 1, mimeType: 'text/plain' }),
      ensureEmbeddingProfile: async () => 'profile', replaceDocumentChunks: replace,
    } as unknown as MemoryRepository;
    const processing = processNextJob({ repository,
      blobStore: { get: async () => 'Synthetic long-running original', put: vi.fn(), delete: vi.fn() },
      embedding: { provider: 'synthetic', model: 'synthetic', embed: async () => { started(); await gate; return [1, 0]; } },
    });
    await active;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(renew).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    release();
    expect(await processing).toBe(true);
    expect(replace).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(job.id, 'job_lease_lost', 60, job.leaseToken, false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('persists safe job error classes instead of arbitrary error messages', async () => {
    const fail = vi.fn();
    const repository = {
      claimNextJob: async () => ({ id: 'job', kind: 'document_ingest', payload: { documentId: 'doc', scope: 'personal' }, leaseToken: 'lease' }),
      completeJob: vi.fn(), failJob: fail,
      getDocument: async () => ({ id: 'doc', scope: 'personal', blobKey: 'synthetic', mimeType: 'text/plain' }),
      replaceDocumentChunks: vi.fn(),
    } as unknown as MemoryRepository;
    await processNextJob({ repository, blobStore: {
      put: vi.fn(), delete: vi.fn(), get: async () => { throw new Error('Bearer PRIVATE-CANARY'); },
    } });
    expect(fail).toHaveBeenCalledWith('job', 'job_failed', 60, 'lease', false);
    expect(JSON.stringify(fail.mock.calls)).not.toContain('PRIVATE-CANARY');
  });

  it('marks malformed document jobs terminal with a safe code so later jobs can continue', async () => {
    const fail = vi.fn();
    const complete = vi.fn();
    const jobs = [
      { id: 'bad-pdf-job', kind: 'document_ingest', payload: { documentId: 'bad-doc', scope: 'personal' }, leaseToken: 'lease-bad' },
      { id: 'good-text-job', kind: 'document_ingest', payload: { documentId: 'good-doc', scope: 'personal' }, leaseToken: 'lease-good' },
    ];
    const documents = new Map([
      ['bad-doc', { id: 'bad-doc', scope: 'personal', blobKey: 'bad', mimeType: 'application/pdf', generation: 1 }],
      ['good-doc', { id: 'good-doc', scope: 'personal', blobKey: 'good', mimeType: 'text/plain', generation: 1 }],
    ]);
    const repository = {
      claimNextJob: async () => jobs.shift() ?? null,
      completeJob: complete, failJob: fail,
      getDocument: async (id: string) => documents.get(id) ?? null,
      replaceDocumentChunks: vi.fn(),
    } as unknown as MemoryRepository;
    const blobStore = {
      get: vi.fn(async () => null), getBytes: async (key: string) => key === 'bad' ? Buffer.from('%PDF- malformed') : Buffer.from('Healthy next document.'),
      put: vi.fn(), delete: vi.fn(),
    };
    expect(await processNextJob({ repository, blobStore })).toBe(true);
    expect(fail).toHaveBeenCalledWith('bad-pdf-job', 'malformed_document', 60, 'lease-bad', true);
    expect(complete).not.toHaveBeenCalled();
    expect(await processNextJob({ repository, blobStore })).toBe(true);
    expect(complete).toHaveBeenCalledWith('good-text-job', 'lease-good');
  });
});
