import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { inventoryBlobs } from '../src/documents/blob-inventory.js';
import { documentBlobKey, FileBlobStore, physicalBlobKey } from '../src/documents/blob-store.js';
import { PostgresMemoryRepository } from '../src/memory/postgres.js';
import type { MemoryRepository } from '../src/memory/types.js';

const directories: string[] = [];
const content = 'Synthetic original document.';
const hash = createHash('sha256').update(content).digest('hex');
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'sapiens-storage-test-'));
  directories.push(root);
  return root;
}
afterEach(async () => { await Promise.all(directories.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('scope-preserving original storage', () => {
  it('keeps accepted scope identities separate even for the same content hash', async () => {
    const store = new FileBlobStore(await directory());
    const scopes = ['project:a', 'project_a', 'project/a', 'project.a', 'progetto:è', 'progetto:é'];
    const keys = scopes.map((scope) => documentBlobKey(scope, hash));
    expect(new Set(keys).size).toBe(scopes.length);
    await Promise.all(keys.map((key) => store.put(key, content)));
    await store.delete(keys[0]!);
    expect(await store.get(keys[0]!)).toBeNull();
    for (const key of keys.slice(1)) expect(await store.get(key)).toBe(content);
  });

  it('publishes duplicate originals atomically and never overwrites a corrupt existing original', async () => {
    const root = await directory();
    const store = new FileBlobStore(root);
    const key = documentBlobKey('personal', hash);
    await Promise.all([store.put(key, content), store.put(key, content)]);
    expect(await readdir(join(root, 'v2', key.split('/')[1]!))).toEqual([hash]);
    await writeFile(join(root, key), 'corrupt synthetic original');
    await expect(store.put(key, content)).rejects.toThrow('blob_integrity_failed');
    expect(await readFile(join(root, key), 'utf8')).toBe('corrupt synthetic original');
    await expect(store.get(key)).rejects.toThrow('blob_integrity_failed');
  });

  it('rejects unsafe paths and prevents new writes using legacy aliases', async () => {
    const store = new FileBlobStore(await directory());
    for (const key of ['../outside', '/absolute', 'a/../b', 'a//b', 'a\\b', 'a/./b']) {
      await expect(store.get(key)).rejects.toThrow('invalid_blob_key');
    }
    await expect(store.put(`project:a/${hash}`, content)).rejects.toThrow('invalid_blob_identity');
    await expect(store.put(documentBlobKey('personal', hash), 'different original')).rejects.toThrow('invalid_blob_identity');
  });

  it('reconciles only abandoned staging files for the deleted original identity', async () => {
    const root = await directory();
    const store = new FileBlobStore(root);
    const key = documentBlobKey('personal', hash);
    await store.put(key, content);
    const parent = join(root, 'v2', key.split('/')[1]!);
    const abandoned = `${hash}.11111111-1111-4111-8111-111111111111.incoming`;
    const unrelated = `${'a'.repeat(64)}.11111111-1111-4111-8111-111111111111.incoming`;
    await writeFile(join(parent, abandoned), content);
    await writeFile(join(parent, unrelated), 'other synthetic publication');
    await store.delete(key);
    expect(await readdir(parent)).toEqual([unrelated]);
    await store.delete(key);
  });

  it('reads legacy originals and reports a collision without moving or changing anything', async () => {
    const root = await directory();
    await mkdir(join(root, 'project_a'));
    await writeFile(join(root, 'project_a', hash), content);
    const store = new FileBlobStore(root);
    const references = ['project:a', 'project_a'].map((scope, i) => ({
      id: String(i), scope, contentSha256: hash, blobKey: `${scope}/${hash}`,
    }));
    const result = await inventoryBlobs(references, store);
    expect(result.collisions).toEqual([{ physicalKey: `project_a/${hash}`, documentIds: ['0', '1'] }]);
    expect(result.blockers).toEqual([]);
    expect(result.entries.every((entry) => entry.migrationRequired)).toBe(true);
    expect(new Set(result.entries.map((entry) => entry.targetKey)).size).toBe(2);
    expect(await readdir(root)).toEqual(['project_a']);
    expect(await store.get(references[0]!.blobKey)).toBe(content);
    expect(await store.get(references[1]!.blobKey)).toBe(content);
  });

  it('reports missing, invalid and unreadable inputs using bounded reason codes', async () => {
    const result = await inventoryBlobs([
      { id: 'missing', scope: 'a', contentSha256: hash, blobKey: 'a/missing' },
      { id: 'wrong', scope: 'a', contentSha256: hash, blobKey: 'a/wrong' },
      { id: 'invalid', scope: 'a', contentSha256: hash, blobKey: '../escape' },
      { id: 'denied', scope: 'a', contentSha256: hash, blobKey: 'a/denied' },
    ], {
      async put() { throw new Error('must not write'); },
      async delete() { throw new Error('must not delete'); },
      async get(key) {
        if (key.endsWith('missing')) return null;
        if (key.endsWith('denied')) throw new Error('PRIVATE RAW ERROR');
        return 'wrong hash';
      },
    });
    expect(result.blockers).toEqual([
      { id: 'missing', status: 'missing' }, { id: 'wrong', status: 'integrity_failed' },
      { id: 'invalid', status: 'invalid_key' }, { id: 'denied', status: 'read_failed' },
    ]);
    expect(JSON.stringify(result)).not.toContain('PRIVATE RAW ERROR');
  });
});

describe('legacy shared-original deletion', () => {
  it('retains an original referenced by another legacy scope and records that decision', async () => {
    const repository = new PostgresMemoryRepository('postgres://localhost/synthetic_test');
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT scope FROM documents')) return { rows: [{ scope: 'project:a' }] };
      if (sql.startsWith('DELETE FROM documents')) return { rows: [{
        id: 'doc-a', title: 'Synthetic', mime_type: 'text/plain', content_sha256: hash,
        blob_key: `project:a/${hash}`, scope: 'project:a', status: 'indexed', created_at: new Date(),
      }] };
      if (sql === 'SELECT blob_key FROM documents') return { rows: [{ blob_key: `project_a/${hash}` }] };
      if (sql.includes("VALUES ('blob_cleanup'")) return { rows: [{ id: 'cleanup-synthetic' }] };
      if (sql.includes('INSERT INTO deletion_operations')) return { rows: [{ id: '55555555-5555-4555-8555-555555555555',
        target_kind: 'document', target_id: 'doc-a', scope: 'project:a', current_store_status: 'pending', original_status: 'shared',
        backup_status: 'retained_until_expiry', requested_at: new Date(), completed_at: null }] };
      return { rows: [] };
    });
    (repository as unknown as { pool: unknown }).pool = { connect: async () => ({ query, release() {} }) };
    const deleted = await repository.deleteDocument('doc-a', 'synthetic', ['project:a']);
    expect(deleted?.blobRetained).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes('shared_blob_retained'))).toBe(true);
    expect(physicalBlobKey(deleted!.blobKey)).toBe(`project_a/${hash}`);
  });

  it('does not ask the blob store to remove an original retained by the repository', async () => {
    const remove = vi.fn();
    const repository = {
      async authenticate() { return { client: 'synthetic', scopes: ['memory:delete:project:a'] }; },
      async deleteDocument() { return { deleted: true, blobKey: `project:a/${hash}`, blobRetained: true, receipt: {
        id: '55555555-5555-4555-8555-555555555555', cursor: 'WzIwMjYtMTEtMjRUMDA6MDA6MDAuMDAwWiw1NTU1NTU1NS01NTU1LTQ1NTUtODU1NS01NTU1NTU1NTU1NTVd', targetKind: 'document', targetId: '11111111-1111-4111-8111-111111111111',
        scope: 'project:a', currentStore: 'pending', original: 'shared', backup: 'retained_until_expiry', requestedAt: '2026-11-24T00:00:00.000Z', completedAt: null,
      } }; },
    } as unknown as MemoryRepository;
    const app = buildApp({ repository, blobStore: { put: vi.fn(), get: vi.fn(), delete: remove } });
    try {
      const response = await app.inject({ method: 'DELETE', url: '/v1/documents/11111111-1111-4111-8111-111111111111', headers: { authorization: 'Bearer synthetic' } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ original: 'shared', currentStore: 'pending' });
      expect(remove).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
});
