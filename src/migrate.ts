import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { readConfig } from './config.js';
import { listMigrationFiles } from './migrations.js';

const config = readConfig();
const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));
const client = new Client({ connectionString: config.DATABASE_URL, application_name: 'sapiens-migrations' });

await client.connect();
try {
  await client.query('SELECT pg_advisory_lock(841927615)');
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const files = await listMigrationFiles(migrationsDir);
  for (const file of files) {
    const { rows } = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
    if (rows.length) continue;
    const sql = await readFile(join(migrationsDir, file), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [basename(file)]);
      await client.query('COMMIT');
      process.stdout.write(`applied ${file}\n`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }
} finally {
  await client.query('SELECT pg_advisory_unlock(841927615)').catch(() => undefined);
  await client.end();
}
