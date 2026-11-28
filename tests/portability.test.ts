import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createImportManifest, importOperationKey, previewPortableImport, sealPortablePackage, validatePortablePackage } from '../src/portability/package.js';
import type { MemoryRecord } from '../src/memory/types.js';

const memory = (overrides: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id: '44444444-4444-4444-8444-444444444444', revision: 2, content: 'A portable synthetic preference.', kind: 'preference', horizon: 'long',
  topic: 'style', confidence: 0.9, scope: 'source-scope', source: { type: 'user_input', client: 'source-client', reference: 'owner-note:42' },
  status: 'confirmed', validFrom: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', evidenceSources: [], ...overrides,
});

const buildPackage = (record = memory()) => sealPortablePackage({ format: 'sapiens-portable-v1', packageId: '55555555-5555-4555-8555-555555555555',
  createdAt: '2026-11-25T00:00:00.000Z', sourceSchemaVersion: '020_knowledge-packs.sql',
  selection: { memoryScopes: ['source-scope'], documentScopes: [] },
  memories: [{ record, versions: [{ id: 1, memoryId: record.id, revision: 2, snapshot: { content: record.content, status: 'confirmed' }, content: record.content,
    changedBy: 'owner', changeReason: 'confirmed', createdAt: record.createdAt }] }],
  documents: [], policies: [] });

describe('portable owner packages', () => {
  it('seals canonical content and rejects tampering or unsupported package versions', () => {
    const pkg = buildPackage();
    expect(validatePortablePackage(pkg).integrity.digest).toBe(pkg.integrity.digest);
    expect(() => validatePortablePackage({ ...pkg, memories: [] })).toThrow('portable_integrity_failed');
    expect(() => validatePortablePackage({ ...pkg, format: 'sapiens-portable-v0' })).toThrow('unsupported_portable_format');
  });

  it('previews mappings, duplicates, conflicts and unsupported statuses without writes', () => {
    const pkg = buildPackage();
    const mapping = { memoryScopes: { 'source-scope': 'target-scope' }, documentScopes: {} };
    const empty = previewPortableImport(pkg, mapping, []);
    expect(empty).toMatchObject({ writes: 0, memories: [{ action: 'create', targetScope: 'target-scope' }] });
    expect(previewPortableImport(pkg, mapping, [memory({ ...pkg.memories[0]!.record, scope: 'target-scope' })]).memories[0]?.action).toBe('duplicate');
    expect(previewPortableImport(pkg, mapping, [memory({ ...pkg.memories[0]!.record, scope: 'target-scope', content: 'Different synthetic fact.' })]).memories[0])
      .toMatchObject({ action: 'conflict', reason: 'same_source_identity_different_record' });
    const unsupported = buildPackage(memory({ status: 'expired' }));
    expect(previewPortableImport(unsupported, mapping, []).memories[0]).toMatchObject({ action: 'unsupported', reason: 'status_expired' });
    expect(() => previewPortableImport(pkg, { memoryScopes: {}, documentScopes: {} }, [])).toThrow('portable_scope_mapping_incomplete');
  });

  it('verifies separately carried originals and creates resumable operation identity', () => {
    const bytes = Buffer.from('synthetic portable original');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = randomUUID();
    const pkg = sealPortablePackage({ format: 'sapiens-portable-v1', packageId: id, createdAt: '2026-11-25T00:00:00.000Z',
      sourceSchemaVersion: '020_knowledge-packs.sql', selection: { memoryScopes: [], documentScopes: ['source-docs'] }, memories: [],
      documents: [{ document: { id: '66666666-6666-4666-8666-666666666666', title: 'Synthetic original', mimeType: 'text/plain', contentSha256: sha256,
        scope: 'source-docs', status: 'indexed', createdAt: '2026-11-25T00:00:00.000Z', generation: 1, originalByteLength: bytes.byteLength,
        lexicalChunkCount: 1, embeddedChunkCount: 0 }, versions: [], original: { base64: bytes.toString('base64'), sha256, byteLength: bytes.byteLength } }], policies: [] });
    expect(validatePortablePackage(pkg).documents[0]?.original?.sha256).toBe(sha256);
    const plan = previewPortableImport(pkg, { memoryScopes: {}, documentScopes: { 'source-docs': 'target-docs' } }, []);
    expect(plan.documents[0]).toMatchObject({ action: 'restore', targetScope: 'target-docs' });
    const manifest = createImportManifest(plan);
    expect(manifest).toMatchObject({ format: 'sapiens-import-manifest-v1', packageSha256: pkg.integrity.digest, memories: {}, documents: {} });
    expect(importOperationKey(id, '66666666-6666-4666-8666-666666666666')).toBe(`portable-${id}-66666666-6666-4666-8666-666666666666`);
    expect(() => validatePortablePackage({ ...pkg, documents: [{ ...pkg.documents[0], original: { ...pkg.documents[0]!.original, base64: 'dGFtcGVy' } }] }))
      .toThrow('portable_integrity_failed');
  });
});
