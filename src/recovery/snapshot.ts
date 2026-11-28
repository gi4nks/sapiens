import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import type { BlobStore } from '../documents/blob-store.js';
import { DOCUMENT_STORAGE_BARRIER_KEY } from '../documents/storage-protocol.js';
import { recoveryManifestSchema, type RecoveryManifest } from './manifest.js';

export interface RecoverySnapshot {
  snapshotId: string;
  stageDir: string;
  manifest: RecoveryManifest;
  /** Only after pg_dump --snapshot has completed successfully. */
  finishDump(): Promise<void>;
  /** Idempotently closes snapshot and removes only its private staging directory. */
  dispose(): Promise<void>;
}

/** Coordinates a logical PostgreSQL snapshot and immutable original copies.
 * The caller must keep this handle alive until pg_dump imports/completes the
 * exported snapshot. No credentials or original text are put in stdout/logs. */
export async function createRecoverySnapshot(options: {
  databaseUrl: string;
  blobStore: BlobStore;
  stagingRoot?: string;
  signal?: AbortSignal;
}): Promise<RecoverySnapshot> {
  const client = new Client({ connectionString: options.databaseUrl,
    application_name: 'sapiens-recovery-snapshot', connectionTimeoutMillis: 15000, query_timeout: 30000 });
  let connected = false;
  let transaction = false;
  let barrier = false;
  let closed = false;
  let stageDir: string | undefined;
  const check = () => options.signal?.throwIfAborted();
  const closeDatabase = async (commit: boolean) => {
    if (closed) return;
    closed = true;
    try {
      if (transaction) { await client.query(commit ? 'COMMIT' : 'ROLLBACK'); transaction = false; }
    } finally {
      try {
        if (barrier) { await client.query('SELECT pg_advisory_unlock($1)', [DOCUMENT_STORAGE_BARRIER_KEY]); barrier = false; }
      } finally { if (connected) await client.end(); }
    }
  };
  const dispose = async () => {
    try { await closeDatabase(false); }
    finally { if (stageDir) await rm(stageDir, { recursive: true, force: true }); }
  };
  try {
    check();
    await client.connect(); connected = true;
    await client.query("SELECT set_config('lock_timeout','30s',false)");
    // Acquire BEFORE starting the snapshot transaction, avoiding a view captured
    // while waiting for an in-flight original deletion to release its lock.
    await client.query('SELECT pg_advisory_lock($1)', [DOCUMENT_STORAGE_BARRIER_KEY]); barrier = true;
    check();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); transaction = true;
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const captured = (await client.query<{ snapshot: string; captured_at: Date }>('SELECT pg_export_snapshot() AS snapshot,clock_timestamp() AS captured_at')).rows[0]!;
    const snapshotId = captured.snapshot;
    const serverVersion = (await client.query<{ server_version: string }>('SHOW server_version')).rows[0]!.server_version;
    const migrations = (await client.query<{ name: string; applied_at: Date }>('SELECT name,applied_at FROM schema_migrations ORDER BY name')).rows
      .map((row) => ({ name: row.name, appliedAt: row.applied_at.toISOString() }));
    const extensions = (await client.query<{ name: string; version: string }>('SELECT extname AS name,extversion AS version FROM pg_extension ORDER BY extname')).rows;
    const tableCounts: Record<string, string> = Object.create(null) as Record<string, string>;
    const tableHashes: Record<string, string> = Object.create(null) as Record<string, string>;
    const tables = (await client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    for (const table of tables) {
      check();
      const quoted = '"' + table.tablename.replace(/"/g, '""') + '"';
      tableCounts[table.tablename] = (await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM public.${quoted}`)).rows[0]!.count;
      const hash = createHash('sha256');
      await client.query(`DECLARE recovery_rows NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS row FROM public.${quoted} t ORDER BY row_to_json(t)::text COLLATE "C"`);
      for (;;) {
        check();
        const batch = await client.query<{ row: string }>('FETCH FORWARD 100 FROM recovery_rows');
        for (const row of batch.rows) hash.update(row.row, 'utf8').update('\n');
        if (!batch.rows.length) break;
      }
      await client.query('CLOSE recovery_rows');
      tableHashes[table.tablename] = hash.digest('hex');
    }
    const references = (await client.query<{ id: string; scope: string; blob_key: string; content_sha256: string }>(
      'SELECT id,scope,blob_key,content_sha256 FROM documents ORDER BY id',
    )).rows;
    stageDir = await mkdtemp(join(options.stagingRoot ?? tmpdir(), 'sapiens-recovery-'));
    await mkdir(join(stageDir, 'originals'), { mode: 0o700 });
    const originals: RecoveryManifest['originals'] = [];
    const copied = new Set<string>();
    const binaryStore = options.blobStore as typeof options.blobStore & { getBytes?: (blobKey: string) => Promise<Buffer | null> };
    for (const reference of references) {
      check();
      const stored = binaryStore.getBytes ? await binaryStore.getBytes(reference.blob_key) : await options.blobStore.get(reference.blob_key);
      const content = typeof stored === 'string' ? Buffer.from(stored, 'utf8') : stored;
      if (content === null) throw new Error('recovery_blob_missing');
      const actualHash = createHash('sha256').update(content).digest('hex');
      if (actualHash !== reference.content_sha256.trim()) throw new Error('recovery_blob_hash_mismatch');
      const archivePath = `originals/${createHash('sha256').update(reference.blob_key, 'utf8').digest('hex')}`;
      if (!copied.has(archivePath)) {
        await writeFile(join(stageDir, archivePath), content, { mode: 0o600, flag: 'wx' });
        copied.add(archivePath);
      }
      originals.push({ documentId: reference.id, scope: reference.scope, blobKey: reference.blob_key,
        contentSha256: actualHash, archivePath, bytes: content.byteLength });
    }
    check();
    const manifest = recoveryManifestSchema.parse({ format: 'sapiens-recovery-v1', createdAt: captured.captured_at.toISOString(),
      snapshotId, serverVersion, migrations, extensions, tableCounts, tableHashes, originals });
    await writeFile(join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    // Originals are now independent copies. Writers can resume while the logical
    // snapshot remains open for pg_dump; later mutations cannot change this set.
    await client.query('SELECT pg_advisory_unlock($1)', [DOCUMENT_STORAGE_BARRIER_KEY]); barrier = false;
    return { snapshotId, stageDir, manifest, finishDump: () => closeDatabase(true), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
