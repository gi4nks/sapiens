import { writeFile } from 'node:fs/promises';
import { Client } from 'pg';
import { readConfig } from './config.js';
import { FileBlobStore } from './documents/blob-store.js';
import { inventoryBlobs, type BlobReference } from './documents/blob-inventory.js';

const [option, output, ...extra] = process.argv.slice(2);
if (option !== '--output' || !output || extra.length) {
  process.stderr.write('usage: npm run blobs:inventory -- --output <new-private-manifest.json>\n');
  process.exit(2);
}
const config = readConfig();
const db = new Client({ connectionString: config.DATABASE_URL, application_name: 'sapiens-blob-inventory' });
await db.connect();
try {
  await db.query('BEGIN READ ONLY');
  const { rows } = await db.query<BlobReference>(
    `SELECT id, scope, content_sha256 AS "contentSha256", blob_key AS "blobKey" FROM documents ORDER BY id`,
  );
  const manifest = await inventoryBlobs(rows, new FileBlobStore(config.SAPIENS_BLOB_DIR));
  await db.query('COMMIT');
  await writeFile(output, JSON.stringify({ ...manifest, createdAt: new Date().toISOString() }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  process.stdout.write(`Inventory written; documents=${manifest.entries.length}, collisions=${manifest.collisions.length}, blockers=${manifest.blockers.length}. No data changed.\n`);
  if (manifest.blockers.length) process.exitCode = 1;
} finally {
  await db.end();
}
