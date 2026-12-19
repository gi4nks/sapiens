import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PostgresMemoryRepository } from '../src/memory/postgres.js';
import { escapeIlikeTerm } from '../src/memory/postgres.js';

describe('PostgresMemoryRepository temporal validity', () => {
  it('filters search results by valid_from and valid_until', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const querySpy = vi.fn(async () => ({ rows: [] }));
    (repo as unknown as { pool: { query: typeof querySpy; end: () => Promise<void> } }).pool = {
      query: querySpy,
      end: async () => {},
    };

    await repo.search('preferisce', 5, ['personal']);

    expect(querySpy).toHaveBeenCalledTimes(1);
    const [sql, params] = querySpy.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("m.status = 'confirmed'");
    expect(sql).toContain('m.valid_from <= now()');
    expect(sql).toContain('(m.valid_until IS NULL OR m.valid_until > now())');
    expect(params).toEqual(['preferisce', 5, ['personal']]);
  });

  it('escapes ILIKE wildcard characters in the search term and passes an explicit ESCAPE clause', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const querySpy = vi.fn(async () => ({ rows: [] }));
    (repo as unknown as { pool: { query: typeof querySpy; end: () => Promise<void> } }).pool = {
      query: querySpy,
      end: async () => {},
    };

    const wildcardQuery = '100%_test';
    await repo.search(wildcardQuery, 5, ['personal']);
    await repo.search(wildcardQuery, 5, ['personal'], { profileId: 'prof-1', vector: [0.1, 0.2, 0.3] });

    expect(querySpy).toHaveBeenCalledTimes(2);
    for (const [sql, params] of querySpy.mock.calls as [string, unknown[]][]) {
      expect(sql).toContain("ILIKE '%' || $1 || '%' ESCAPE '\\'");
      expect(params[0]).toBe('100\\%\\_test');
      expect(escapeIlikeTerm(wildcardQuery)).toBe('100\\%\\_test');
    }
  });

  it('lists filtered memories with pagination and computes scoped stats', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const querySpy = vi.fn(async (sql: string) => {
      if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] };
      return { rows: [] };
    });
    (repo as unknown as { pool: { query: typeof querySpy; end: () => Promise<void> } }).pool = {
      query: querySpy,
      end: async () => {},
    };

    const page = await repo.list({ status: 'proposed', horizon: 'short', limit: 10, offset: 5 }, ['personal']);
    expect(page).toEqual({ items: [], total: 0, limit: 10, offset: 5 });
    expect(querySpy.mock.calls[0]?.[0]).toContain('m.status = $2::memory_status');
    expect(querySpy.mock.calls[0]?.[0]).toContain('m.horizon = $3::memory_horizon');

    const stats = await repo.stats(['personal']);
    expect(stats.total).toBe(0);
    expect(stats.byHorizon).toEqual({ short: 0, medium: 0, long: 0 });
  });

  it('reads version history and expires due memories transactionally', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const querySpy = vi.fn(async (sql: string) => {
      if (sql.includes('FROM memory_items WHERE id = $1')) return { rows: [{ id: 'm-1' }] };
      if (sql.includes('FROM memory_versions')) return {
        rows: [{ id: 1, memory_id: 'm-1', content: 'v1', changed_by: 'consumer', change_reason: 'initial proposal', created_at: new Date('2026-11-15T10:00:00.000Z') }],
      };
      return { rows: [] };
    });
    const clientQuerySpy = vi.fn(async (sql: string) => {
      if (sql.includes("SET status = 'expired'")) return { rows: [{ id: 'm-1' }] };
      return { rows: [] };
    });
    (repo as unknown as {
      pool: {
        query: typeof querySpy;
        connect: () => Promise<{ query: typeof clientQuerySpy; release: () => void }>;
        end: () => Promise<void>;
      };
    }).pool = {
      query: querySpy,
      connect: async () => ({ query: clientQuerySpy, release: () => {} }),
      end: async () => {},
    };

    const versions = await repo.versions('m-1', ['personal']);
    expect(versions).toHaveLength(1);
    expect(versions?.[0]?.changedBy).toBe('consumer');

    const expiredCount = await repo.expireDue('consumer', ['personal']);
    expect(expiredCount).toBe(1);
    expect(clientQuerySpy.mock.calls.some(([sql]) => sql.includes("INSERT INTO memory_audit"))).toBe(true);
  });

  it('supports hybrid vector+FTS search and embedding profile persistence', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const querySpy = vi.fn(async (sql: string) => {
      if (sql.includes('INSERT INTO embedding_profiles')) return { rows: [{ id: 'prof-1' }] };
      return { rows: [] };
    });
    (repo as unknown as { pool: { query: typeof querySpy; end: () => Promise<void> } }).pool = {
      query: querySpy,
      end: async () => {},
    };

    const profileId = await repo.ensureEmbeddingProfile('ollama', 'nomic-embed-text', 3);
    expect(profileId).toBe('prof-1');

    await repo.setMemoryEmbedding('m-1', profileId, [0.1, 0.2, 0.3], { revision: 1, inputSha256: 'a'.repeat(64), modelFingerprint: 'b'.repeat(64) });
    expect(querySpy.mock.calls[1]?.[1]).toEqual(['m-1', 'prof-1', '[0.1,0.2,0.3]', 1, 'a'.repeat(64), 1, 'b'.repeat(64)]);

    await repo.search('preferisce', 5, ['personal'], { profileId, vector: [0.1, 0.2, 0.3] });
    const [searchSql, searchParams] = querySpy.mock.calls[2] as [string, unknown[]];
    expect(searchSql).toContain('m.embedding <=> $4::vector');
    expect(searchSql).toContain('m.embedding_profile_id = $5');
    expect(searchParams).toEqual(['preferisce', 5, ['personal'], '[0.1,0.2,0.3]', 'prof-1', null, 0.7]);
  });
});

describe('PostgresMemoryRepository authenticate', () => {
  const rawToken = 'sk-sapiens-secret-token';
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');

  const withQuery = (repo: PostgresMemoryRepository, querySpy: ReturnType<typeof vi.fn>) => {
    (repo as unknown as { pool: { query: typeof querySpy; end: () => Promise<void> } }).pool = {
      query: querySpy,
      end: async () => {},
    };
  };

  it('queries connector_grants with the SHA-256 hex hash of the token, not the raw token', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const querySpy = vi.fn(async () => ({ rows: [{ client: 'watson', scopes: ['personal'] }] }));
    withQuery(repo, querySpy);

    const identity = await repo.authenticate(rawToken);
    expect(identity).toEqual({ client: 'watson', scopes: ['personal'] });
    expect(querySpy).toHaveBeenCalledTimes(2);

    const [selectSql, selectParams] = querySpy.mock.calls[0] as [string, unknown[]];
    expect(selectSql).toContain('FROM connector_grants');
    expect(selectSql).toContain('token_hash = $1');
    expect(selectSql).toContain('revoked_at IS NULL');
    expect(selectSql).toContain('(expires_at IS NULL OR expires_at > now())');
    expect(selectParams).toEqual([tokenHash]);
    expect(selectParams).not.toContain(rawToken);
    expect(selectSql).not.toContain(rawToken);

    const [updateSql, updateParams] = querySpy.mock.calls[1] as [string, unknown[]];
    expect(updateSql).toContain("UPDATE connector_grants SET last_used_at=now()");
    expect(updateSql).toContain("last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'");
    expect(updateParams).toEqual([tokenHash]);
  });

  it('returns null for unknown, revoked, or expired grants without updating last_used_at', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const querySpy = vi.fn(async () => ({ rows: [] }));
    withQuery(repo, querySpy);

    const identity = await repo.authenticate(rawToken);
    expect(identity).toBeNull();
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(querySpy.mock.calls[0]?.[0]).toContain('revoked_at IS NULL');
    expect(querySpy.mock.calls[0]?.[0]).toContain('(expires_at IS NULL OR expires_at > now())');
  });

  it('updates last_used_at only when NULL or older than 5 minutes, never on a recent hit', async () => {
    const repo = new PostgresMemoryRepository('postgres://localhost:5432/sapiens_test');
    const seenHashes = new Set<string>();
    const querySpy = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT client,scopes FROM connector_grants')) {
        const hash = params?.[0] as string;
        seenHashes.add(hash);
        return { rows: [{ client: 'watson', scopes: ['personal'] }] };
      }
      if (sql.includes('SET last_used_at=now()')) {
        expect(sql).toContain("last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'");
        expect(seenHashes.has(params?.[0] as string)).toBe(true);
        return { rows: [] };
      }
      return { rows: [] };
    });
    withQuery(repo, querySpy);

    await repo.authenticate(rawToken);
    await repo.authenticate(rawToken);

    const updateCalls = querySpy.mock.calls.filter(([sql]) => String(sql).includes('SET last_used_at=now()'));
    expect(updateCalls).toHaveLength(2);
    for (const [sql, params] of updateCalls as [string, unknown[]][]) {
      expect(params).toEqual([tokenHash]);
      expect(sql).toContain("interval '5 minutes'");
    }
  });
});
