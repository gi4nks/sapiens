import { describe, expect, it, vi } from 'vitest';
import { PostgresMemoryRepository } from '../src/memory/postgres.js';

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
