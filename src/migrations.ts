import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const REQUIRED_SCHEMA_VERSION = '022_memory-feedback-delete-cascade.sql';
const migrationName = /^\d+_[a-z0-9_-]+\.sql$/;

export async function listMigrationFiles(directory = fileURLToPath(new URL('../migrations/', import.meta.url))): Promise<string[]> {
  return (await readdir(directory)).filter((file) => migrationName.test(file)).sort();
}
