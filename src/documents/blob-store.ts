import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';

export interface BlobStore {
  put(blobKey: string, content: string): Promise<void>;
  get(blobKey: string): Promise<string | null>;
  delete(blobKey: string): Promise<void>;
}

export interface BinaryBlobStore extends BlobStore {
  putBytes(blobKey: string, content: Uint8Array): Promise<void>;
  getBytes(blobKey: string): Promise<Buffer | null>;
}

const canonicalPattern = /^v2\/[a-f0-9]{64}\/[a-f0-9]{64}$/;
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** Scope identity is hashed without lossy path-character replacement. */
export function documentBlobKey(scope: string, contentSha256: string): string {
  if (!scope || !/^[a-f0-9]{64}$/.test(contentSha256)) throw new Error('invalid_blob_identity');
  return `v2/${sha256(scope)}/${contentSha256}`;
}

/** Compatibility mapping only: legacy keys must never be used for new writes. */
export function physicalBlobKey(blobKey: string): string {
  if (!blobKey || blobKey.startsWith('/') || blobKey.includes('\\') || blobKey.includes('\0')) {
    throw new Error('invalid_blob_key');
  }
  const key = blobKey.replace(/[^a-zA-Z0-9/_.-]/g, '_');
  if (key.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('invalid_blob_key');
  }
  return key;
}

/** Original payloads are immutable; legacy originals remain readable in place. */
export class FileBlobStore implements BinaryBlobStore {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
  }

  private resolveKey(blobKey: string): string {
    const target = resolve(this.root, physicalBlobKey(blobKey));
    if (!target.startsWith(`${this.root}${sep}`)) throw new Error('invalid_blob_key');
    return target;
  }

  async put(blobKey: string, content: string): Promise<void> {
    return this.putBytes(blobKey, Buffer.from(content, 'utf8'));
  }

  async putBytes(blobKey: string, content: Uint8Array): Promise<void> {
    if (!canonicalPattern.test(blobKey) || blobKey.split('/')[2] !== createHash('sha256').update(content).digest('hex')) {
      throw new Error('invalid_blob_identity');
    }
    const target = this.resolveKey(blobKey);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomUUID()}.incoming`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(content); await file.sync(); }
      finally { await file.close(); }
      try {
        // Atomic publication without replacing an existing original.
        await link(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = await this.getBytes(blobKey);
        if (!existing || !Buffer.from(content).equals(existing)) throw new Error('blob_integrity_failed');
      }
      // Persist both the published directory entry and its namespace parents
      // before the document reference can commit in PostgreSQL.
      for (const directory of [dirname(target), dirname(dirname(target)), this.root]) {
        const handle = await open(directory, 'r');
        try { await handle.sync(); } finally { await handle.close(); }
      }
    } finally {
      await rm(temporary, { force: true });
      const directory = await open(dirname(target), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    }
  }

  async get(blobKey: string): Promise<string | null> {
    const content = await this.getBytes(blobKey);
    return content === null ? null : content.toString('utf8');
  }

  async getBytes(blobKey: string): Promise<Buffer | null> {
    const target = this.resolveKey(blobKey);
    let content: Buffer;
    try {
      content = await readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const expected = blobKey.split('/').at(-1);
    if (/^[a-f0-9]{64}$/.test(expected ?? '') && createHash('sha256').update(content).digest('hex') !== expected) {
      throw new Error('blob_integrity_failed');
    }
    return content;
  }

  /** Callers must check remaining document references before deleting legacy keys. */
  async delete(blobKey: string): Promise<void> {
    const target = this.resolveKey(blobKey);
    const parent = dirname(target);
    await rm(target, { force: true });
    try {
      const prefix = `${basename(target)}.`;
      for (const name of await readdir(parent)) {
        if (name.startsWith(prefix) && /^[0-9a-f-]{36}\.incoming$/.test(name.slice(prefix.length))) {
          await rm(resolve(parent, name), { force: true });
        }
      }
      const directory = await open(parent, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
