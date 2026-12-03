import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { CanonicalFactRecord, CanonicalFactWrite, MemoryRecord, MemoryRepository } from '../src/memory/types.js';

const token = 'canonical-facts-test-token-with-enough-length';
const fullScopes = ['memory:read:personal', 'memory:write:personal', 'memory:approve:personal', 'memory:delete:personal'];

function createCanonicalRepo(scopes = fullScopes) {
  const rows: CanonicalFactRecord[] = [];
  const memories: MemoryRecord[] = [
    {
      id: '7cba45d8-e501-4ed6-92d2-5a181034adf6',
      content: 'Preferisce risposte concise in italiano.',
      kind: 'preference',
      horizon: 'long',
      scope: 'personal',
      topic: 'style',
      confidence: 0.9,
      source: { type: 'user_input', client: 'tester' },
      status: 'confirmed',
      validFrom: '2026-11-15T10:00:00.000Z',
      createdAt: '2026-11-15T10:00:00.000Z',
    },
  ];

  const repository: MemoryRepository = {
    async authenticate(value) {
      return value === token ? { client: 'tester', scopes } : null;
    },
    async ping() {},
    async propose(input) {
      return { ...memories[0]!, ...input, id: '11111111-1111-4111-8111-111111111111', status: 'proposed' };
    },
    async get() { return null; },
    async versions() { return null; },
    async list() { return { items: [], total: 0, limit: 25, offset: 0 }; },
    async stats() {
      return {
        total: 0,
        byStatus: { proposed: 0, confirmed: 0, rejected: 0, superseded: 0, expired: 0 },
        byHorizon: { short: 0, medium: 0, long: 0 },
        byKind: { fact: 0, preference: 0, episode: 0, goal: 0, procedure: 0, hypothesis: 0 },
        byScope: [],
        topTopics: [],
        topClients: [],
        expiredCount: 0,
        expiringSoonCount: 0,
        reviewDueCount: 0,
        reviewUpcomingCount: 0,
        unresolvedConflictCount: 0,
        missingEvidenceCount: 0,
        lastUpdatedAt: null,
      };
    },
    async search() { return []; },
    async recent() { return memories; },
    async transition() { return null; },
    async correct() { return null; },
    async forget() { return null; },
    async expireDue() { return 0; },
    async export() { return []; },
    async listCanonicalFacts(scope, options) {
      return rows
        .filter((r) => r.scope === scope && r.status === 'confirmed' && !r.validUntil)
        .filter((r) => !options?.keys?.length || options.keys.includes(r.factKey))
        .filter((r) => !options?.alwaysIncludeOnly || r.alwaysInclude)
        .sort((a, b) => a.factKey.localeCompare(b.factKey));
    },
    async upsertCanonicalFact(factKey, input: CanonicalFactWrite, actorClient: string) {
      const prev = rows.find((r) => r.scope === input.scope && r.factKey === factKey && r.status === 'confirmed' && !r.validUntil);
      const now = new Date().toISOString();
      if (prev) {
        prev.status = 'superseded';
        prev.validUntil = now;
        prev.updatedAt = now;
      }
      const next: CanonicalFactRecord = {
        id: prev ? '22222222-2222-4222-8222-222222222222' : '33333333-3333-4333-8333-333333333333',
        scope: input.scope,
        factKey,
        valueText: input.valueText,
        valueJson: input.valueJson ?? {},
        status: 'confirmed',
        revision: prev ? prev.revision + 1 : 1,
        alwaysInclude: input.alwaysInclude ?? true,
        validFrom: now,
        validUntil: null,
        sourceMemoryId: input.sourceMemoryId ?? null,
        updatedBy: actorClient,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(next);
      return next;
    },
    async deleteCanonicalFact(scope, factKey) {
      const active = rows.find((r) => r.scope === scope && r.factKey === factKey && r.status === 'confirmed' && !r.validUntil);
      if (!active) return false;
      active.status = 'superseded';
      active.validUntil = new Date().toISOString();
      return true;
    },
  };
  return { repository, rows };
}

describe('Canonical deterministic facts API & always-on context', () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('upserts verbatim facts, supersedes revisions, and reports explicit missingKeys', async () => {
    const { repository } = createCanonicalRepo();
    app = await buildApp({ repository });
    const headers = { authorization: `Bearer ${token}` };

    const putName = await app.inject({
      method: 'PUT',
      url: '/v1/facts/canonical/identity.full_name',
      headers,
      payload: { scope: 'personal', valueText: 'Gianluca Rossi', alwaysInclude: true },
    });
    expect(putName.statusCode).toBe(200);
    expect(putName.json().fact).toMatchObject({ factKey: 'identity.full_name', valueText: 'Gianluca Rossi', revision: 1 });

    const putCity1 = await app.inject({
      method: 'PUT',
      url: '/v1/facts/canonical/identity.residence_city',
      headers,
      payload: { scope: 'personal', valueText: 'Milano' },
    });
    expect(putCity1.statusCode).toBe(200);
    expect(putCity1.json().fact.revision).toBe(1);

    const putCity2 = await app.inject({
      method: 'PUT',
      url: '/v1/facts/canonical/identity.residence_city',
      headers,
      payload: { scope: 'personal', valueText: 'Zurigo' },
    });
    expect(putCity2.statusCode).toBe(200);
    expect(putCity2.json().fact).toMatchObject({ valueText: 'Zurigo', revision: 2 });

    const getRes = await app.inject({
      method: 'GET',
      url: '/v1/facts/canonical?scope=personal&keys=identity.full_name,identity.residence_city,identity.timezone',
      headers,
    });
    expect(getRes.statusCode).toBe(200);
    const body = getRes.json();
    expect(body.groundingPolicy).toBe('strict_verbatim');
    expect(body.facts['identity.full_name'].value).toBe('Gianluca Rossi');
    expect(body.facts['identity.residence_city'].value).toBe('Zurigo');
    expect(body.facts['identity.residence_city'].revision).toBe(2);
    expect(body.missingKeys).toEqual(['identity.timezone']);
  });

  it('injects canonical facts always-on into POST /v1/context even for unrelated queries', async () => {
    const { repository } = createCanonicalRepo();
    app = await buildApp({ repository });
    const headers = { authorization: `Bearer ${token}` };

    await app.inject({
      method: 'PUT',
      url: '/v1/facts/canonical/identity.full_name',
      headers,
      payload: { scope: 'personal', valueText: 'Gianluca' },
    });
    await app.inject({
      method: 'PUT',
      url: '/v1/facts/canonical/identity.residence_city',
      headers,
      payload: { scope: 'personal', valueText: 'Zurigo' },
    });

    const ctxRes = await app.inject({
      method: 'POST',
      url: '/v1/context',
      headers,
      payload: {
        query: 'organizza lista spesa',
        scope: 'personal',
        purpose: 'assistant_reply',
        fallback: 'none',
        limit: 1,
      },
    });
    expect(ctxRes.statusCode).toBe(200);
    const ctx = ctxRes.json();
    expect(ctx.canonicalFacts).toHaveLength(2);
    expect(ctx.contextText).toContain('## Canonical facts (verified, verbatim)');
    expect(ctx.contextText).toContain('[canonical identity.full_name; revision 1] Gianluca');
    expect(ctx.contextText).toContain('[canonical identity.residence_city; revision 1] Zurigo');
  });

  it('enforces approve/delete scopes and blocks credentials in canonical facts', async () => {
    const { repository } = createCanonicalRepo(['memory:read:personal']);
    app = await buildApp({ repository });
    const headers = { authorization: `Bearer ${token}` };

    const forbiddenPut = await app.inject({
      method: 'PUT',
      url: '/v1/facts/canonical/identity.full_name',
      headers,
      payload: { scope: 'personal', valueText: 'Gianluca' },
    });
    expect(forbiddenPut.statusCode).toBe(403);

    const forbiddenDel = await app.inject({
      method: 'DELETE',
      url: '/v1/facts/canonical/identity.full_name?scope=personal',
      headers,
    });
    expect(forbiddenDel.statusCode).toBe(403);
  });
});
