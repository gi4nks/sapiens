import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { BlobStore } from '../src/documents/blob-store.js';
import { chunkDocumentText } from '../src/documents/chunker.js';
import type { DocumentRecord, JobRecord, MemoryRecord, MemoryRepository } from '../src/memory/types.js';
import { ingestDocument, processNextJob } from '../src/worker.js';
import { DocumentExtractionError } from '../src/documents/extract.js';

vi.mock('../src/worker.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/worker.js')>();
  return { ...actual, ingestDocument: vi.fn(actual.ingestDocument) };
});

const token = 'test-token-that-is-long-enough-for-this-suite';
const identity = {
  client: 'consumer',
  scopes: ['memory:read:personal', 'memory:write:personal', 'memory:delete:personal', 'document:read:personal'],
};

function createInMemoryBlobStore(): BlobStore & { keys(): string[] } {
  const store = new Map<string, string>();
  return {
    async put(key, content) { store.set(key, content); },
    async get(key) { return store.get(key) ?? null; },
    async delete(key) { store.delete(key); },
    keys() { return [...store.keys()]; },
  };
}

describe('document ingestion and async jobs worker', () => {
  it('indexes a no-inference scope lexically without calling embedding provider', async () => {
    const embed = vi.fn(async () => [1, 0]);
    let saved: Array<{ textContent: string }> = [];
    const repository = {
      async getDocument() { return { id: 'doc-1', title: 'private', mimeType: 'text/plain', contentSha256: 'hash', blobKey: 'blob', scope: 'private', status: 'pending', createdAt: new Date().toISOString(), generation: 1 }; },
      async replaceDocumentChunks(_id: string, chunks: Array<{ textContent: string }>) { saved = chunks; return true; },
      async isInferenceAllowed() { return false; },
    } as unknown as MemoryRepository;
    const result = await ingestDocument('doc-1', ['private'], {
      repository,
      blobStore: { async get() { return 'Private note that remains searchable lexically.'; }, async put() {}, async delete() {} },
      embedding: { provider: 'test', model: 'test', embed },
    });
    expect(result.chunkCount).toBeGreaterThan(0);
    expect(saved.length).toBe(result.chunkCount);
    expect(embed).not.toHaveBeenCalled();
  });

  it('preserves exact normalized-text coordinates across whitespace, CRLF and Unicode boundaries', () => {
    for (const text of [
      'ABCDEFGH  IJKLMNOP',
      'A'.repeat(800) + '  ' + 'B'.repeat(20),
      'A'.repeat(799) + '😀' + 'B'.repeat(20),
      '  First.\r\n\r\n   Second.\r\n\r\n\r\nFirst.   ',
      'A'.repeat(800) + ' '.repeat(1600) + 'tail',
    ]) {
      const normalized = text.replace(/\r\n/g, '\n').trim();
      const chunks = chunkDocumentText(text);
      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        expect(normalized.slice(chunk.locator.startOffset, chunk.locator.endOffset)).toBe(chunk.textContent);
        expect(Buffer.from(chunk.textContent, 'utf8').toString('utf8')).toBe(chunk.textContent);
        expect(chunk.locator.endOffset - chunk.locator.startOffset).toBeLessThanOrEqual(800);
      }
    }
    expect(() => chunkDocumentText('text', 0)).toThrow('invalid_chunk_size');
    expect(() => chunkDocumentText('text', 1)).toThrow('invalid_chunk_size');
  });

  it('chunks text deterministically with paragraph and offset locators', () => {
    const chunks = chunkDocumentText('Primo paragrafo.\n\nSecondo paragrafo.');
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.locator).toEqual({ paragraph: 0, startOffset: 0, endOffset: 16 });
    expect(chunks[1]?.locator).toEqual({ paragraph: 1, startOffset: 18, endOffset: 36 });
  });

  it('registers, ingests via worker job, searches, and deletes documents with blob cleanup', async () => {
    const blobs = createInMemoryBlobStore();
    const docs = new Map<string, DocumentRecord>();
    const chunksByDoc = new Map<string, Array<{ ordinal: number; textContent: string; locator: Record<string, unknown> }>>();
    const jobs: JobRecord[] = [];
    let completedJobId: string | null = null;

    const repository: MemoryRepository = {
      async authenticate(val) { return val === token ? identity : null; },
      async ping() {},
      async propose() { throw new Error('unused'); },
      async get() { return null; },
      async versions() { return null; },
      async list() { return { items: [], total: 0, limit: 25, offset: 0 }; },
      async stats() { throw new Error('unused'); },
      async search() { return [] as MemoryRecord[]; },
      async transition() { return null; },
      async correct() { return null; },
      async forget() { return null; },
      async expireDue() { return 0; },
      async export() { return []; },
      async registerDocument(input) {
        const doc: DocumentRecord = {
          id: '11111111-1111-4111-8111-111111111111',
          title: input.title,
          mimeType: input.mimeType,
          contentSha256: input.contentSha256,
          blobKey: input.blobKey,
          scope: input.scope,
          status: 'registered',
          createdAt: '2026-11-20T10:00:00.000Z',
        };
        docs.set(doc.id, doc);
        return doc;
      },
      async registerDocumentWithJob(input, publish) {
        await publish();
        const document = await this.registerDocument!(input);
        const job = await this.enqueueJob!('document_ingest', { documentId: document.id, scope: document.scope, generation: 1 });
        return { document, jobId: job.id };
      },
      async getDocument(id, scopes) {
        const d = docs.get(id);
        return d && scopes.includes(d.scope) ? d : null;
      },
      async listDocuments(scopes, limit) {
        return { items: [...docs.values()].filter((d) => scopes.includes(d.scope)).slice(0, limit), nextCursor: null };
      },
      async replaceDocumentChunks(docId, chunks, status) {
        chunksByDoc.set(docId, chunks);
        const doc = docs.get(docId);
        if (doc) doc.status = status;
      },
      async searchDocuments(query, _limit, scopes) {
        const hits = [];
        for (const [docId, doc] of docs.entries()) {
          if (!scopes.includes(doc.scope)) continue;
          for (const c of chunksByDoc.get(docId) ?? []) {
            if (c.textContent.toLowerCase().includes(query.toLowerCase())) {
              hits.push({
                chunkId: `${docId}-${c.ordinal}`,
                documentId: docId,
                documentTitle: doc.title,
                scope: doc.scope,
                ordinal: c.ordinal,
                textContent: c.textContent,
                locator: c.locator,
              });
            }
          }
        }
        return hits;
      },
      async deleteDocument(id, _actor, scopes) {
        const d = docs.get(id);
        if (!d || !scopes.includes(d.scope)) return null;
        docs.delete(id);
        chunksByDoc.delete(id);
        const cleanup = await this.enqueueJob!('blob_cleanup', { blobKey: d.blobKey, scope: d.scope });
        return { deleted: true, blobKey: d.blobKey, cleanupJobId: cleanup.id, receipt: {
          id: '55555555-5555-4555-8555-555555555555', cursor: 'WzIwMjYtMTEtMjRUMDA6MDA6MDAuMDAwWiw1NTU1NTU1NS01NTU1LTQ1NTUtODU1NS01NTU1NTU1NTU1NTVd', targetKind: 'document', targetId: id, scope: d.scope,
          currentStore: 'pending', original: 'pending', backup: 'retained_until_expiry', requestedAt: '2026-11-24T00:00:00.000Z', completedAt: null,
        } };
      },
      async cleanupBlob(key, _fence, remove) {
        if (![...docs.values()].some((doc) => doc.blobKey === key)) await remove();
      },
      async enqueueJob(kind, payload) {
        const job: JobRecord = { id: jobs.length ? '33333333-3333-4333-8333-333333333333' : '22222222-2222-4222-8222-222222222222', kind, payload, status: 'pending', attempts: 0, leaseToken: '44444444-4444-4444-8444-444444444444' };
        jobs.push(job);
        return job;
      },
      async claimNextJob() {
        const next = jobs.find((j) => j.status === 'pending');
        if (!next) return null;
        next.status = 'running';
        next.attempts++;
        return next;
      },
      async completeJob(id) {
        completedJobId = id;
        jobs.find((job) => job.id === id)!.status = 'complete';
      },
      async failJob() {},
    };

    const app = buildApp({ repository, blobStore: blobs });

    const created = await app.inject({
      method: 'POST',
      url: '/v1/documents',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        title: 'Appunti Architettura',
        mimeType: 'text/markdown',
        content: 'Sezione uno.\n\nPostgreSQL resta la fonte canonica di Sapiens.',
        scope: 'personal',
      },
    });
    expect(created.statusCode).toBe(201);
    const docId = created.json().document.id as string;
    const originalBlobKey = blobs.keys()[0]!;
    expect(created.json().document).not.toHaveProperty('blobKey');

    const worked = await processNextJob({ repository, blobStore: blobs });
    expect(worked).toBe(true);
    expect(completedJobId).toBe('22222222-2222-4222-8222-222222222222');

    const search = await app.inject({
      method: 'POST',
      url: '/v1/documents/search',
      headers: { authorization: `Bearer ${token}` },
      payload: { query: 'canonica' },
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().items).toHaveLength(1);
    expect(search.json().items[0].locator.paragraph).toBe(1);

    const listed = await app.inject({ method: 'GET', url: '/v1/documents?scope=personal&limit=10', headers: { authorization: `Bearer ${token}` } });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items[0]).toMatchObject({ id: docId, status: 'indexed' });
    expect(listed.json().items[0]).not.toHaveProperty('blobKey');
    const detail = await app.inject({ method: 'GET', url: `/v1/documents/${docId}`, headers: { authorization: `Bearer ${token}` } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ id: docId, status: 'indexed' });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/v1/documents/${docId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ targetKind: 'document', currentStore: 'pending', original: 'pending' });
    expect(await processNextJob({ repository, blobStore: blobs })).toBe(true);
    expect(await blobs.get(originalBlobKey)).toBeNull();
    await app.close();
  });
});

describe('ingest endpoint error mapping', () => {
  const repository = {
    async authenticate(val) { return val === token ? identity : null; },
    async getDocument() { return { id: 'doc-1', title: 't', mimeType: 'text/plain', contentSha256: 'hash', blobKey: 'blob', scope: 'personal', status: 'pending', createdAt: new Date().toISOString(), generation: 1 }; },
    async replaceDocumentChunks() { return true; },
    async isInferenceAllowed() { return false; },
  } as unknown as MemoryRepository;

  async function buildIngestApp() {
    return buildApp({ repository, blobStore: createInMemoryBlobStore() });
  }

  it('maps document_too_large extraction errors to 413', async () => {
    vi.mocked(ingestDocument).mockRejectedValueOnce(new DocumentExtractionError('document_too_large'));
    const app = await buildIngestApp();
    const response = await app.inject({ method: 'POST', url: '/v1/documents/55555555-5555-4555-8555-555555555555/ingest', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toEqual({ error: 'document_too_large' });
    await app.close();
  });

  it('maps unsupported_document_format extraction errors to 415', async () => {
    vi.mocked(ingestDocument).mockRejectedValueOnce(new DocumentExtractionError('unsupported_document_format'));
    const app = await buildIngestApp();
    const response = await app.inject({ method: 'POST', url: '/v1/documents/55555555-5555-4555-8555-555555555555/ingest', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(415);
    expect(response.json()).toEqual({ error: 'unsupported_document_format' });
    await app.close();
  });

  it('maps other extraction errors to 400', async () => {
    vi.mocked(ingestDocument).mockRejectedValueOnce(new DocumentExtractionError('malformed_document'));
    const app = await buildIngestApp();
    const response = await app.inject({ method: 'POST', url: '/v1/documents/55555555-5555-4555-8555-555555555555/ingest', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'malformed_document' });
    await app.close();
  });

  it('maps stale_document_generation to 409', async () => {
    vi.mocked(ingestDocument).mockRejectedValueOnce(new Error('stale_document_generation'));
    const app = await buildIngestApp();
    const response = await app.inject({ method: 'POST', url: '/v1/documents/55555555-5555-4555-8555-555555555555/ingest', headers: { authorization: `Bearer ${token}` } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'stale_document_generation' });
    await app.close();
  });
});
