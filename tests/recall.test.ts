import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { PostgresMemoryRepository } from '../src/memory/postgres.js';
import type { MemoryRecord, MemoryRepository } from '../src/memory/types.js';

const apps: ReturnType<typeof buildApp>[] = [];
const current: MemoryRecord = {
  id: '11111111-1111-4111-8111-111111111111', content: 'Current synthetic preference',
  kind: 'preference', horizon: 'long', topic: 'test', confidence: 1, scope: 'personal',
  source: { type: 'user_input', client: 'synthetic' }, status: 'confirmed',
  validFrom: '2020-01-01T00:00:00Z', createdAt: '2020-01-01T00:00:00Z',
};
function setup() {
  const search = vi.fn(async () => [] as MemoryRecord[]);
  const recent = vi.fn(async () => [current]);
  const list = vi.fn(async () => { throw new Error('administrative listing must not be used'); });
  const embedding = vi.fn(async () => [1, 0]);
  const repository = {
    authenticate: async () => ({ client: 'synthetic', scopes: ['memory:read:personal', 'memory:read:project:a'] }),
    search, recent, list,
  } as unknown as MemoryRepository;
  const app = buildApp({ repository, embedding: { provider: 'test', model: 'test', embed: embedding } });
  apps.push(app);
  return { app, repository, search, recent, list, embedding };
}
const headers = { authorization: 'Bearer synthetic' };
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

describe('current, scope-safe recall', () => {
  it('keeps both query and explicit fallback within the requested granted scope', async () => {
    const { app, search, recent, list } = setup();
    const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: {
      query: 'no match', scope: 'personal', limit: 3, fallback: 'recent',
    } });
    expect(response.statusCode).toBe(200);
    expect(search.mock.calls[0]).toEqual(['no match', 3, ['personal'], undefined]);
    expect(recent.mock.calls[0]).toEqual([3, ['personal']]);
    expect(response.json()).toMatchObject({ items: [current], fallbackUsed: true, recallMode: 'recent' });
    expect(list).not.toHaveBeenCalled();
  });

  it('does not turn an ordinary miss into broad profile recall by default', async () => {
    const { app, recent } = setup();
    const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: { query: 'no match', scope: 'personal' } });
    expect(response.json()).toEqual({ items: [], fallbackUsed: false, recallMode: 'query' });
    expect(recent).not.toHaveBeenCalled();
  });

  it('rejects an ungranted requested scope before model or database recall work', async () => {
    const { app, embedding, search, recent } = setup();
    const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: { query: 'private query', scope: 'other', fallback: 'recent' } });
    expect(response.statusCode).toBe(403);
    expect(embedding).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(recent).not.toHaveBeenCalled();
  });

  it('supports explicit current-recency mode without inference or administrative listing', async () => {
    const { app, embedding, search, recent, list } = setup();
    const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: { query: '*', scope: 'personal', mode: 'recent' } });
    expect(response.statusCode).toBe(200);
    expect(recent.mock.calls[0]).toEqual([10, ['personal']]);
    expect(response.json()).toMatchObject({ fallbackUsed: false, recallMode: 'recent' });
    expect(embedding).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('keeps context fallback bounded and exposes its actual selection mode', async () => {
    const { app, recent } = setup();
    const response = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: { query: 'no match', scope: 'personal', purpose: 'reply', fallback: 'recent' } });
    expect(response.json()).toMatchObject({ purpose: 'reply', scope: 'personal', fallbackUsed: true, sourceIds: [current.id] });
    expect(recent.mock.calls[0]).toEqual([5, ['personal']]);
    const invalid = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: { query: 'no match', scope: 'personal', purpose: 'reply', limit: 6, fallback: 'recent' } });
    expect(invalid.statusCode).toBe(400);
  });

  it('fails visibly when safe fallback is unavailable instead of using unsafe listing', async () => {
    const { app, repository, list } = setup();
    delete repository.recent;
    const response = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: { query: 'no match', scope: 'personal', purpose: 'reply', fallback: 'recent' } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'recall_unavailable' });
    expect(list).not.toHaveBeenCalled();
  });

  it('fails with 503 when mode=recent is requested but the repository lacks recency capability', async () => {
    const search = vi.fn(async () => [] as MemoryRecord[]);
    const list = vi.fn(async () => { throw new Error('administrative listing must not be used'); });
    const repository = {
      authenticate: async () => ({ client: 'synthetic', scopes: ['memory:read:personal', 'memory:read:project:a'] }),
      search, list,
    } as unknown as MemoryRepository;
    const app = buildApp({ repository, embedding: { provider: 'test', model: 'test', embed: async () => [1, 0] } });
    apps.push(app);
    const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: {
      query: 'anything', scope: 'personal', mode: 'recent',
    } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'recall_unavailable' });
    expect(search).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('uses the same scope/status/time SQL constraints for current recency recall', async () => {
    const repository = new PostgresMemoryRepository('postgres://localhost/synthetic_test');
    const query = vi.fn(async () => ({ rows: [] }));
    (repository as unknown as { pool: unknown }).pool = { query };
    await repository.recent(5, ['personal']);
    const [sql, values] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("m.status = 'confirmed'");
    expect(sql).toContain('m.scope = ANY($1::text[])');
    expect(sql).toContain('m.valid_from <= now()');
    expect(sql).toContain('(m.valid_until IS NULL OR m.valid_until > now())');
    expect(values).toEqual([['personal'], 5]);
  });
});
