import { createInterface } from 'node:readline';
import { readConfig } from './config.js';
import { FileBlobStore } from './documents/blob-store.js';
import { createRecoverySnapshot, type RecoverySnapshot } from './recovery/snapshot.js';

process.umask(0o077);
const config = readConfig();
const abort = new AbortController();
let archived = false;
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.once('close', () => { if (!archived) abort.abort(); });
const stop = () => { abort.abort(); input.close(); process.stdin.destroy(); };
process.stdout.once('error', stop);
const timeout = setTimeout(stop, 15 * 60 * 1000);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
let snapshot: RecoverySnapshot | undefined;
let dumped = false;
try {
  snapshot = await createRecoverySnapshot({ databaseUrl: config.DATABASE_URL,
    blobStore: new FileBlobStore(config.SAPIENS_BLOB_DIR), signal: abort.signal });
  process.stdout.write(`${snapshot.snapshotId}\t${snapshot.stageDir}\n`);
  for await (const line of input) {
    if (line === 'dump-complete' && !dumped) {
      await snapshot.finishDump(); dumped = true;
      process.stdout.write('dump-released\n');
    } else if (line === 'archive-complete' && dumped) {
      archived = true; break;
    } else throw new Error('invalid_recovery_control');
  }
  if (!archived || abort.signal.aborted) throw new Error('recovery_interrupted');
} catch {
  process.stderr.write('recovery_snapshot_failed\n');
  process.exitCode = 1;
} finally {
  clearTimeout(timeout);
  input.close(); process.stdin.destroy();
  try { await snapshot?.dispose(); }
  catch { process.stderr.write('recovery_cleanup_failed\n'); process.exitCode = 1; }
}
