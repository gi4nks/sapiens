import { Client } from 'pg';
import { createHash } from 'node:crypto';
import { FileBlobStore, documentBlobKey } from '../dist/documents/blob-store.js';
const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  const memory = (await db.query("INSERT INTO memory_items(content,kind,horizon,topic,status,scope,confidence) VALUES ('Synthetic recovery fact','fact','long','recovery','confirmed','drill',1) RETURNING id")).rows[0].id;
  await db.query("INSERT INTO memory_sources(memory_id,source_type,client,reference) VALUES ($1,'user_input','recovery-drill','synthetic')", [memory]);
  await db.query("INSERT INTO memory_versions(memory_id,content,changed_by) VALUES ($1,'Synthetic previous fact','recovery-drill')", [memory]);
  await db.query("INSERT INTO memory_audit(actor_client,action,memory_id) VALUES ('recovery-drill','create',$1)", [memory]);
  const blobs = new FileBlobStore(process.env.SAPIENS_BLOB_DIR);
  for (const scope of ['drill', 'drill/😀']) {
    const content = `Synthetic original for ${scope}\nProvenance preserved.`;
    const sha = createHash('sha256').update(content).digest('hex');
    const key = documentBlobKey(scope, sha);
    await blobs.put(key, content);
    await db.query("INSERT INTO documents(title,mime_type,content_sha256,blob_key,scope) VALUES ('Synthetic document','text/plain',$1,$2,$3)", [sha, key, scope]);
  }
} finally { await db.end(); }
