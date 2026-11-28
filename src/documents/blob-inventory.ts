import { createHash } from 'node:crypto';
import { documentBlobKey, physicalBlobKey, type BlobStore } from './blob-store.js';

export interface BlobReference {
  id: string;
  scope: string;
  contentSha256: string;
  blobKey: string;
}

/** Read-only migration preview: no original, reference or directory is changed. */
export async function inventoryBlobs(references: BlobReference[], store: BlobStore) {
  const groups = new Map<string, string[]>();
  const entries = [];
  for (const reference of references) {
    let status: 'verified' | 'missing' | 'invalid_key' | 'integrity_failed' | 'read_failed' = 'verified';
    let physicalKey: string | null = null;
    let targetKey: string | null = null;
    try {
      physicalKey = physicalBlobKey(reference.blobKey);
      targetKey = documentBlobKey(reference.scope, reference.contentSha256);
    } catch {
      status = 'invalid_key';
    }
    if (physicalKey) groups.set(physicalKey, [...(groups.get(physicalKey) ?? []), reference.id]);
    if (status === 'verified') {
      try {
        const binaryStore = store as BlobStore & { getBytes?: (blobKey: string) => Promise<Buffer | null> };
        const stored = binaryStore.getBytes ? await binaryStore.getBytes(reference.blobKey) : await store.get(reference.blobKey);
        const content = typeof stored === 'string' ? Buffer.from(stored, 'utf8') : stored;
        if (content === null) status = 'missing';
        else if (createHash('sha256').update(content).digest('hex') !== reference.contentSha256) {
          status = 'integrity_failed';
        }
      } catch (error) {
        status = error instanceof Error && error.message === 'blob_integrity_failed' ? 'integrity_failed' : 'read_failed';
      }
    }
    entries.push({ ...reference, physicalKey, targetKey, status, migrationRequired: targetKey !== reference.blobKey });
  }
  return {
    formatVersion: 1,
    dryRun: true,
    entries,
    collisions: [...groups.entries()].filter(([, ids]) => ids.length > 1).map(([physicalKey, documentIds]) => ({ physicalKey, documentIds })),
    blockers: entries.filter((entry) => entry.status !== 'verified').map((entry) => ({ id: entry.id, status: entry.status })),
  };
}
