import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readAdminDatabaseUrl } from '../src/admin-database-url.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('owner database credential source', () => {
  it('reads a direct URL or trimmed secret file without falling back to the runtime DB URL', async () => {
    expect(readAdminDatabaseUrl({ SAPIENS_ADMIN_DATABASE_URL: 'postgres://operator@localhost/sapiens' })).toBe('postgres://operator@localhost/sapiens');
    const root = await mkdtemp(join(tmpdir(), 'sapiens-admin-db-'));
    roots.push(root);
    const path = join(root, 'admin-url');
    await writeFile(path, 'postgresql://operator@localhost/sapiens\n', { mode: 0o600 });
    expect(readAdminDatabaseUrl({ SAPIENS_ADMIN_DATABASE_URL_FILE: path, DATABASE_URL: 'postgres://app@localhost/sapiens' }))
      .toBe('postgresql://operator@localhost/sapiens');
  });

  it('rejects missing, ambiguous and non-PostgreSQL credential sources', () => {
    expect(() => readAdminDatabaseUrl({ DATABASE_URL: 'postgres://app@localhost/sapiens' })).toThrow('required');
    expect(() => readAdminDatabaseUrl({ SAPIENS_ADMIN_DATABASE_URL: 'postgres://a/x', SAPIENS_ADMIN_DATABASE_URL_FILE: '/tmp/other' })).toThrow('only_one');
    expect(() => readAdminDatabaseUrl({ SAPIENS_ADMIN_DATABASE_URL: 'https://example.test' })).toThrow('invalid_admin_database_url');
  });
});
