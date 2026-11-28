import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { documentBlobKey } from '../src/documents/blob-store.js';
import { contentHash } from '../src/documents/extract.js';
import type { DocumentRecord, MemoryRepository } from '../src/memory/types.js';

const token = 'binary-document-test-token-long-enough';
const documentId = '11111111-1111-4111-8111-111111111111';

function setup(scopes = ['memory:write:personal', 'document:read:personal'], maxDocumentBytes?: number) {
  const originals = new Map<string, Buffer>();
  let record: DocumentRecord | null = null;
  let registeredLength = 0;
  const repository = {
    async authenticate(value: string) { return value === token ? { client: 'binary-test', scopes } : null; },
    async registerDocumentWithJob(input: { title: string; mimeType: string; contentSha256: string; blobKey: string; scope: string; actorClient: string; originalByteLength?: number }, publish: () => Promise<void>) {
      await publish();
      registeredLength = input.originalByteLength ?? 0;
      record = { id: documentId, ...input, status: 'registered', createdAt: new Date().toISOString(), generation: 1 };
      return { document: record, jobId: '22222222-2222-4222-8222-222222222222' };
    },
    async getDocument(id: string, allowedScopes: string[]) { return record?.id === id && allowedScopes.includes(record.scope) ? record : null; },
  } as unknown as MemoryRepository;
  const blobStore = {
    async put() {}, async get() { return null; }, async delete() {},
    async putBytes(key: string, bytes: Uint8Array) { originals.set(key, Buffer.from(bytes)); },
    async getBytes(key: string) { const bytes = originals.get(key); return bytes ? Buffer.from(bytes) : null; },
  };
  const app = buildApp({ repository, blobStore, ...(maxDocumentBytes ? { maxDocumentBytes } : {}) });
  return { app, originals, get registeredLength() { return registeredLength; } };
}

const cleanup: Array<ReturnType<typeof setup>> = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map(({ app }) => app.close())); });

describe('binary document upload and original resolution', () => {
  it('sniffs, hashes, stores, and returns the exact PDF bytes with scope-bound authorization', async () => {
    const fixture = Buffer.from('%PDF-1.7\n\x00\xffbinary fixture');
    const test = setup(); cleanup.push(test);
    const uploaded = await test.app.inject({
      method: 'POST', url: '/v1/documents/upload?title=Binary%20fixture&scope=personal',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/pdf' }, payload: fixture,
    });
    expect(uploaded.statusCode).toBe(201);
    const document = uploaded.json();
    expect(document.document).toMatchObject({ mimeType: 'application/pdf', contentSha256: contentHash(fixture), originalByteLength: fixture.byteLength });
    expect(test.registeredLength).toBe(fixture.byteLength);
    expect([...test.originals.values()][0]).toEqual(fixture);
    const downloaded = await test.app.inject({ method: 'GET', url: `/v1/documents/${document.document.id}/original`, headers: { authorization: `Bearer ${token}` } });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.headers['x-content-sha256']).toBe(createHash('sha256').update(fixture).digest('hex'));
    expect(Buffer.from(downloaded.rawPayload)).toEqual(fixture);

    const denied = setup(['memory:write:personal']); cleanup.push(denied);
    const deniedResponse = await denied.app.inject({ method: 'GET', url: `/v1/documents/${document.document.id}/original`, headers: { authorization: `Bearer ${token}` } });
    expect(deniedResponse.statusCode).toBe(403);
  });

  it('rejects MIME spoofing and enforces the configured byte ceiling', async () => {
    const test = setup(['memory:write:personal', 'document:read:personal'], 16); cleanup.push(test);
    const spoofed = await test.app.inject({
      method: 'POST', url: '/v1/documents/upload?title=spoofed', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, payload: Buffer.from('%PDF-1.7'),
    });
    expect(spoofed.statusCode).toBe(415);
    const oversized = await test.app.inject({
      method: 'POST', url: '/v1/documents/upload?title=too-large', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(32, 65),
    });
    expect(oversized.statusCode).toBe(413);
    expect(JSON.stringify(oversized.json())).not.toContain('A'.repeat(32));
  });

  it('supports document:write without granting memory writes or document reads', async () => {
    const test = setup(['document:write:personal']); cleanup.push(test);
    const memory = await test.app.inject({ method: 'POST', url: '/v1/memories', headers: { authorization: `Bearer ${token}` }, payload: {
      content: 'A synthetic memory proposal.', kind: 'fact', horizon: 'long', scope: 'personal', topic: 'test',
      source: { type: 'user_input' },
    } });
    expect(memory.statusCode).toBe(403);
    const upload = await test.app.inject({ method: 'POST', url: '/v1/documents', headers: { authorization: `Bearer ${token}` }, payload: {
      title: 'Synthetic document', content: 'Synthetic document text.', scope: 'personal',
    } });
    expect(upload.statusCode).toBe(201);
    const list = await test.app.inject({ method: 'GET', url: '/v1/documents', headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(403);
  });

  it('keeps binary keys content-addressed without decoding arbitrary bytes as UTF-8', async () => {
    const bytes = Buffer.from([0, 255, 128, 1, 13, 10]);
    const hash = contentHash(bytes);
    const key = documentBlobKey('personal', hash);
    expect(key).toContain(hash);
  });
});
