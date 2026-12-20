import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { ExtractedMemory } from '../src/inference/ollama.js';
import { InferenceUnavailableError } from '../src/inference/ollama.js';
import type { CanonicalFactRecord, MemoryMutationOptions, MemoryProposal, MemoryRecord, MemoryRepository } from '../src/memory/types.js';
import { MemoryProposalSuppressed } from '../src/memory/suppression.js';

const token = 'test-token-that-is-long-enough-for-this-suite';
const identity = { client: 'consumer', scopes: ['memory:read:personal', 'memory:write:personal', 'memory:infer:personal', 'memory:approve:personal', 'memory:delete:personal', 'memory:export:personal'] };
const record: MemoryRecord = {
  id: '7cba45d8-e501-4ed6-92d2-5a181034adf6', content: 'Preferisce risposte concise in italiano.',
  kind: 'preference', horizon: 'long', scope: 'personal', topic: 'communication-style', confidence: 0.9,
  source: { type: 'user_input', client: 'consumer' }, status: 'proposed', validFrom: '2026-11-15T10:00:00.000Z', createdAt: '2026-11-15T10:00:00.000Z',
};

function createRepository(): MemoryRepository & { proposed?: MemoryProposal; lastTransitionOptions?: MemoryMutationOptions; lastReviewAction?: string } {
  return {
    async authenticate(value) { return value === token ? identity : null; },
    async ping() {},
    async propose(input) { this.proposed = input; return record; },
    async get(id, scopes) { return id === record.id && scopes.includes('personal') ? record : null; },
    async versions(id, scopes) {
      return id === record.id && scopes.includes('personal')
        ? [{ id: 1, memoryId: record.id, content: record.content, changedBy: 'consumer', changeReason: 'initial proposal', createdAt: record.createdAt }]
        : null;
    },
    async list(filter, scopes) {
      const items = scopes.includes('personal') && (!filter.status || filter.status === record.status) ? [record] : [];
      return { items, total: items.length, limit: filter.limit, offset: filter.offset };
    },
    async stats(scopes) {
      const n = scopes.includes('personal') ? 1 : 0;
      return {
        total: n,
        byStatus: { proposed: n, confirmed: 0, rejected: 0, superseded: 0, expired: 0 },
        byHorizon: { short: 0, medium: 0, long: n },
        byKind: { fact: 0, preference: n, episode: 0, goal: 0, procedure: 0, hypothesis: 0 },
        byScope: n ? [{ scope: 'personal', count: 1 }] : [],
        topTopics: n ? [{ topic: 'communication-style', count: 1 }] : [],
        topClients: n ? [{ client: 'consumer', count: 1 }] : [],
        expiredCount: 0,
        expiringSoonCount: 0,
        reviewDueCount: 0,
        reviewUpcomingCount: 0,
        unresolvedConflictCount: 0,
        missingEvidenceCount: 0,
        lastUpdatedAt: n ? record.createdAt : null,
      };
    },
    async search(query, limit, scopes) { return query === 'preferisce' && limit > 0 && scopes.includes('personal') ? [{ ...record, status: 'confirmed' }] : []; },
    async transition(id, status, _actorClient, scopes, options) { this.lastTransitionOptions = options; return id === record.id && scopes.includes('personal') ? { ...record, status } : null; },
    async correct(id, correction, _actorClient, scopes) { return id === record.id && scopes.includes('personal') ? { ...record, ...correction } : null; },
    async forget(id, _actorClient, scopes) { return id === record.id && scopes.includes('personal') ? {
      id: '66666666-6666-4666-8666-666666666666', cursor: 'WzIwMjYtMTEtMjRUMDA6MDA6MDAuMDAwWiw2NjY2NjY2Ni02NjY2LTQ2NjYtODY2Ni02NjY2NjY2NjY2NjZd', targetKind: 'memory' as const, targetId: id, scope: 'personal',
      currentStore: 'complete' as const, original: 'not_applicable' as const, backup: 'retained_until_expiry' as const,
      requestedAt: '2026-11-24T00:00:00.000Z', completedAt: '2026-11-24T00:00:00.000Z',
    } : null; },
    async expireDue(_actorClient, scopes) { return scopes.includes('personal') ? 2 : 0; },
    async export(scopes) { return scopes.includes('personal') ? [record] : []; },
    async addEvidenceSource(id, scopes) { return id === record.id && scopes.includes('personal') ? '22222222-2222-4222-8222-222222222222' : null; },
    async openMemoryConflict(ids, scopes) { return ids.length >= 2 && scopes.includes('personal') ? '44444444-4444-4444-8444-444444444444' : null; },
    async listMemoryConflicts(scopes, status) { return scopes.includes('personal') ? [{
      id: '44444444-4444-4444-8444-444444444444', scope: 'personal', status: status ?? 'unresolved', memoryIds: [record.id, '55555555-5555-4555-8555-555555555555'],
      selectedMemoryId: null, note: 'Contradictory values require review.', selectedValidFrom: null, selectedValidUntil: null,
      createdAt: record.createdAt, resolvedAt: null,
    }] : []; },
    async resolveMemoryConflict(id, selected, scopes) { return id === '44444444-4444-4444-8444-444444444444' && selected === record.id && scopes.includes('personal'); },
    async recordRetrievalFeedback(input, scopes) { return scopes.includes(input.scope) ? '66666666-6666-4666-8666-666666666666' : null; },
    async listFeedback(scopes) { return scopes.includes('personal') ? [] : []; },
    async updateMemoryReview(id, action, due, _actor, scopes) { this.lastReviewAction = `${action}:${due ?? ''}`; return id === record.id && scopes.includes('personal') ? { ...record, status: 'confirmed', ...(due ? { reviewDueAt: due } : {}) } : null; },
  };
}

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
function appFor(repository = createRepository(), ready = async () => true, inference?: { extract(text: string): Promise<ExtractedMemory[]> }) {
  const app = buildApp({ repository, ready, ...(inference ? { inference } : {}) });
  apps.push(app);
  return app;
}

afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

describe('Sapiens API vertical slice', () => {
  it('keeps liveness public and rejects unauthenticated personal routes', async () => {
    const app = appFor();
    expect((await app.inject({ method: 'GET', url: '/live' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/v1/memories/${record.id}` })).statusCode).toBe(401);
  });

  it('authenticates before parsing, rate-limits a noisy client, and serves only aggregate metrics behind a token', async () => {
    const app = buildApp({ repository: createRepository(), metricsToken: 'm'.repeat(40), rateLimitMax: 1, ipRateLimitMax: 20 });
    apps.push(app);
    const malformed = await app.inject({ method: 'POST', url: '/v1/memories/search', payload: '{CANARY-PRIVATE-CONTENT', headers: { 'content-type': 'application/json' } });
    expect(malformed.statusCode).toBe(401);
    const headers = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers })).statusCode).toBe(200);
    const limited = await app.inject({ method: 'GET', url: '/v1/me', headers });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });
    expect((await app.inject({ method: 'GET', url: '/metrics', headers: { 'x-sapiens-metrics-token': 'wrong' } })).statusCode).toBe(404);
    const metrics = await app.inject({ method: 'GET', url: '/metrics', headers: { 'x-sapiens-metrics-token': 'm'.repeat(40) } });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.json()).toMatchObject({ requests: { 'GET /v1/me 2xx': 1, rate_limited_client: 1 } });
    expect(metrics.payload).not.toContain('CANARY-PRIVATE-CONTENT');
    expect(metrics.payload).not.toContain('m'.repeat(40));
  });

  it('keys the IP rate limiter on the forwarded client IP when trustProxy is enabled', async () => {
    const app = buildApp({ repository: createRepository(), trustProxy: true, rateLimitMax: 100, ipRateLimitMax: 1 });
    apps.push(app);
    const headers = { authorization: `Bearer ${token}` };
    const first = await app.inject({ method: 'GET', url: '/v1/me', headers, remoteAddress: '10.0.0.1' });
    expect(first.statusCode).toBe(200);
    // Distinct forwarded IPs must land in distinct limiter buckets (no shared 429).
    const second = await app.inject({ method: 'GET', url: '/v1/me', headers, remoteAddress: '10.0.0.2', headers: { ...headers, 'x-forwarded-for': '203.0.113.9' } });
    expect(second.statusCode).toBe(200);
    // Same forwarded IP again must hit the limiter for that forwarded IP only.
    const limited = await app.inject({ method: 'GET', url: '/v1/me', headers, remoteAddress: '10.0.0.3', headers: { ...headers, 'x-forwarded-for': '203.0.113.9' } });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });
    // A third distinct forwarded IP is still unaffected.
    const other = await app.inject({ method: 'GET', url: '/v1/me', headers, remoteAddress: '10.0.0.4', headers: { ...headers, 'x-forwarded-for': '203.0.113.10' } });
    expect(other.statusCode).toBe(200);
  });

  it('ignores X-Forwarded-For for the IP rate limiter when trustProxy is off', async () => {
    const app = buildApp({ repository: createRepository(), rateLimitMax: 100, ipRateLimitMax: 1 });
    apps.push(app);
    const headers = { authorization: `Bearer ${token}` };
    const first = await app.inject({ method: 'GET', url: '/v1/me', headers, remoteAddress: '10.0.0.1', headers: { ...headers, 'x-forwarded-for': '198.51.100.7' } });
    expect(first.statusCode).toBe(200);
    // With trustProxy off, the socket IP is the bucket key: a different forwarded IP is ignored.
    const limited = await app.inject({ method: 'GET', url: '/v1/me', headers, remoteAddress: '10.0.0.1', headers: { ...headers, 'x-forwarded-for': '198.51.100.8' } });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });
  });

  it('returns safe errors and degraded readiness when provider or database checks fail', async () => {
    const failingRepository = Object.assign(createRepository(), { async search() { throw new Error('Bearer CANARY-SECRET-AND-CONTENT'); } });
    const app = buildApp({ repository: failingRepository, ready: async () => false });
    apps.push(app);
    const headers = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
    const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: { query: 'preferisce' } });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'internal_error' });
    expect(response.payload).not.toContain('CANARY-SECRET-AND-CONTENT');
    const providerApp = appFor(createRepository(), async () => true, { extract: async () => { throw new InferenceUnavailableError(); } });
    const provider = await providerApp.inject({ method: 'POST', url: '/v1/memories/extract', headers, payload: {
      selectionConfirmed: true, text: 'Ricorda una preferenza sintetica per il controllo errori.', source: { type: 'user_input' },
    } });
    expect(provider.statusCode).toBe(503);
    expect(provider.json()).toEqual({ error: 'inference_unavailable' });
  });

  it('rejects inference work with a stable busy code when the bounded provider gate is full', async () => {
    let release!: () => void;
    const extract = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return [];
    });
    const app = buildApp({ repository: createRepository(), inference: { extract }, inferenceMaxConcurrent: 1, inferenceMaxPending: 0 });
    apps.push(app);
    const headers = { authorization: `Bearer ${token}` };
    const payload = { selectionConfirmed: true, text: 'Preferisco una verifica breve e circoscritta.', source: { type: 'user_input' } };
    const firstRequest = app.inject({ method: 'POST', url: '/v1/memories/extract', headers, payload });
    await vi.waitFor(() => expect(extract).toHaveBeenCalledTimes(1));
    const busy = await app.inject({ method: 'POST', url: '/v1/memories/extract', headers, payload });
    expect(busy.statusCode).toBe(503);
    expect(busy.json()).toEqual({ error: 'inference_busy' });
    release();
    expect((await firstRequest).statusCode).toBe(201);
  });

  it('persists proposals with the attributed client and selected horizon', async () => {
    const repository = createRepository();
    const app = appFor(repository);
    const response = await app.inject({
      method: 'POST', url: '/v1/memories', headers: { authorization: `Bearer ${token}` }, payload: {
        content: record.content, kind: record.kind, horizon: record.horizon, topic: record.topic,
        source: { type: record.source.type },
      },
    });
    expect(response.statusCode).toBe(201);
    expect(repository.proposed?.source.client).toBe('consumer');
    expect(repository.proposed?.horizon).toBe('long');
  });

  it('requires a separate document grant before attaching document evidence', async () => {
    const app = appFor();
    const headers = { authorization: `Bearer ${token}` };
    const denied = await app.inject({ method: 'POST', url: `/v1/memories/${record.id}/sources`, headers, payload: {
      type: 'document', documentId: '11111111-1111-4111-8111-111111111111', documentGeneration: 1,
      documentChunkId: '33333333-3333-4333-8333-333333333333', excerpt: 'Selected evidence.',
    } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('forbidden_document_scope');
  });

  it('exposes inspectable conflict groups and requires an authorized explicit resolution', async () => {
    const app = appFor();
    const headers = { authorization: `Bearer ${token}` };
    const listed = await app.inject({ method: 'GET', url: '/v1/memory-conflicts?status=unresolved', headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items[0].memoryIds).toHaveLength(2);
    const opened = await app.inject({ method: 'POST', url: '/v1/memory-conflicts', headers, payload: {
      memoryIds: [record.id, '55555555-5555-4555-8555-555555555555'], note: 'Values conflict; owner review required.',
    } });
    expect(opened.statusCode).toBe(201);
    const resolved = await app.inject({ method: 'POST', url: '/v1/memory-conflicts/44444444-4444-4444-8444-444444444444/resolve', headers, payload: {
      selectedMemoryId: record.id, validFrom: '2026-11-20T00:00:00.000Z', note: 'Owner selected current value.',
    } });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toEqual({ status: 'resolved' });
  });

  it('stores bounded rejection and retrieval feedback without accepting raw query text', async () => {
    const repo = createRepository();
    repo.authenticate = async (value) => value === token ? { ...identity, scopes: [...identity.scopes, 'memory:feedback:personal'] } : null;
    const app = appFor(repo);
    const headers = { authorization: `Bearer ${token}`, 'if-match': '"revision-1"' };
    const rejected = await app.inject({ method: 'POST', url: `/v1/memories/${record.id}/reject`, headers, payload: {
      label: 'duplicate', note: 'Same assertion already exists.',
    } });
    expect(rejected.statusCode).toBe(200);
    expect(repo.lastTransitionOptions?.feedback).toEqual({ label: 'duplicate', note: 'Same assertion already exists.' });
    const feedback = await app.inject({ method: 'POST', url: '/v1/memory-feedback', headers, payload: {
      scope: 'personal', label: 'irrelevant', queryFingerprint: 'a'.repeat(64), note: 'Ranking unrelated to task.',
    } });
    expect(feedback.statusCode).toBe(201);
    expect(feedback.json()).toMatchObject({ feedbackId: '66666666-6666-4666-8666-666666666666', retentionDays: 90 });
    const invalid = await app.inject({ method: 'POST', url: '/v1/memory-feedback', headers, payload: {
      scope: 'personal', label: 'irrelevant', query: 'raw private query',
    } });
    expect(invalid.statusCode).toBe(400);
  });

  it('validates GET /v1/memory-feedback limit via feedbackListQuerySchema', async () => {
    const repo = createRepository();
    let requestedLimit: number | undefined;
    repo.listFeedback = async (_scopes, limit) => { requestedLimit = limit; return []; };
    const app = appFor(repo);
    const headers = { authorization: `Bearer ${token}` };
    const ok = await app.inject({ method: 'GET', url: '/v1/memory-feedback', headers });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ items: [] });
    expect(requestedLimit).toBe(50);
    const bounded = await app.inject({ method: 'GET', url: '/v1/memory-feedback?limit=7', headers });
    expect(bounded.statusCode).toBe(200);
    expect(requestedLimit).toBe(7);
    const outOfRange = await app.inject({ method: 'GET', url: '/v1/memory-feedback?limit=0', headers });
    expect(outOfRange.statusCode).toBe(400);
    expect(outOfRange.json()).toEqual({ error: 'validation_failed' });
    const tooBig = await app.inject({ method: 'GET', url: '/v1/memory-feedback?limit=101', headers });
    expect(tooBig.statusCode).toBe(400);
    const notAnInt = await app.inject({ method: 'GET', url: '/v1/memory-feedback?limit=abc', headers });
    expect(notAnInt.statusCode).toBe(400);
  });

  it('updates review reminders under an observed revision without changing memory validity', async () => {
    const repo = createRepository();
    const app = appFor(repo);
    const response = await app.inject({ method: 'POST', url: `/v1/memories/${record.id}/review`, headers: {
      authorization: `Bearer ${token}`, 'if-match': '"revision-1"',
    }, payload: { action: 'postpone', reviewDueAt: '2030-01-01T00:00:00.000Z' } });
    expect(response.statusCode).toBe(200);
    expect(repo.lastReviewAction).toBe('postpone:2030-01-01T00:00:00.000Z');
    expect(response.json()).toMatchObject({ status: 'confirmed', validFrom: record.validFrom });
    expect(response.json()).not.toHaveProperty('validUntil');
    const missingRevision = await app.inject({ method: 'POST', url: `/v1/memories/${record.id}/review`, headers: { authorization: `Bearer ${token}` }, payload: { action: 'disable' } });
    expect(missingRevision.statusCode).toBe(428);
  });

  it('rejects credentials before calling the repository', async () => {
    const repository = createRepository();
    const app = appFor(repository);
    const response = await app.inject({ method: 'POST', url: '/v1/memories', headers: { authorization: `Bearer ${token}` }, payload: {
      content: 'Bearer abcdefghijklmnopqrstuvwxyz123456', kind: 'fact', horizon: 'short', topic: 'x',
      source: { type: 'user_input' },
    } });
    expect(response.statusCode).toBe(400);
    expect(repository.proposed).toBeUndefined();
  });

  it('returns only confirmed memories from the repository search contract', async () => {
    const app = appFor();
    const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers: { authorization: `Bearer ${token}` }, payload: { query: 'preferisce' } });
    expect(response.statusCode).toBe(200);
    expect(response.json().items).toHaveLength(1);
  });

  it('denies an authenticated connector without the requested write scope', async () => {
    const repository = createRepository();
    repository.authenticate = async (value) => value === token ? { client: 'lens', scopes: ['memory:read:project:lens'] } : null;
    const app = appFor(repository);
    const response = await app.inject({ method: 'POST', url: '/v1/memories', headers: { authorization: `Bearer ${token}` }, payload: {
      content: record.content, kind: record.kind, horizon: record.horizon, topic: record.topic,
      source: { type: record.source.type },
    } });
    expect(response.statusCode).toBe(403);
    expect(repository.proposed).toBeUndefined();
  });

  it('sends explicit text to inference and records a pending proposal under the authenticated client', async () => {
    const repository = createRepository();
    const inference = { extract: async () => [{ content: record.content, kind: record.kind, horizon: record.horizon, topic: record.topic, confidence: 0.9 }] };
    const app = appFor(repository, async () => true, inference);
    const response = await app.inject({ method: 'POST', url: '/v1/memories/extract', headers: { authorization: `Bearer ${token}` }, payload: {
      selectionConfirmed: true, text: 'Preferisco risposte concise in italiano.', source: { type: 'conversation', reference: 'turn-44' },
    } });
    expect(response.statusCode).toBe(201);
    expect(repository.proposed?.source.client).toBe('consumer');
    expect(repository.proposed?.status).toBeUndefined();
    expect(response.json().items[0].status).toBe('proposed');
  });

  it('keeps capture preview non-persistent and removes candidates blocked by owner policy', async () => {
    const repository = Object.assign(createRepository(), { checkMemorySuppression: vi.fn(async () => 'topic' as const) });
    const extract = vi.fn(async () => [{ content: record.content, kind: record.kind, horizon: record.horizon, topic: record.topic, confidence: 0.9 }]);
    const app = appFor(repository, async () => true, { extract });
    const headers = { authorization: `Bearer ${token}` };
    const selectedText = 'The user selected this short synthetic excerpt only.';
    const missingConfirmation = await app.inject({ method: 'POST', url: '/v1/memories/capture-preview', headers,
      payload: { selectedText, scope: 'personal', source: { type: 'user_input' } } });
    expect(missingConfirmation.statusCode).toBe(400);
    const response = await app.inject({ method: 'POST', url: '/v1/memories/capture-preview', headers,
      payload: { selectionConfirmed: true, selectedText, scope: 'personal', source: { type: 'user_input' } } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'preview_only', scope: 'personal', items: [], suppressedCandidates: 1, suppressionNotice: 'owner_policy' });
    expect(response.payload).not.toContain(selectedText);
    expect(extract).toHaveBeenCalledOnce();
    expect(extract).toHaveBeenCalledWith(selectedText);
    expect(repository.proposed).toBeUndefined();
  });

  it('manages scope-local suppression rules without echoing target values and rejects matching proposals safely', async () => {
    const target = 'Never persist this synthetic secret phrase.';
    const rules = new Map<string, { id: string; scope: string; kind: 'content'; active: boolean; createdAt: string; revokedAt: string | null }>();
    const repository = Object.assign(createRepository(), {
      async addMemorySuppression(input: { scope: string; kind: 'content'; value: string }) {
        const rule = { id: '88888888-8888-4888-8888-888888888888', scope: input.scope, kind: input.kind, active: true,
          createdAt: '2026-11-24T00:00:00.000Z', revokedAt: null };
        rules.set(rule.id, rule); return rule;
      },
      async listMemorySuppressions(scope: string) { return [...rules.values()].filter((rule) => rule.scope === scope); },
      async revokeMemorySuppression(id: string, scope: string) {
        const rule = rules.get(id); if (!rule || rule.scope !== scope || !rule.active) return null;
        const revoked = { ...rule, active: false, revokedAt: '2026-11-24T00:01:00.000Z' }; rules.set(id, revoked); return revoked;
      },
      async propose() { throw new MemoryProposalSuppressed('content'); },
    });
    const app = appFor(repository);
    const headers = { authorization: `Bearer ${token}` };
    const added = await app.inject({ method: 'POST', url: '/v1/memory-suppressions', headers,
      payload: { scope: 'personal', kind: 'content', value: target } });
    expect(added.statusCode).toBe(201);
    expect(added.payload).not.toContain(target);
    const listed = await app.inject({ method: 'GET', url: '/v1/memory-suppressions?scope=personal', headers });
    expect(listed.json().items).toMatchObject([{ id: '88888888-8888-4888-8888-888888888888', kind: 'content', active: true }]);
    expect(listed.payload).not.toContain(target);
    const denied = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload: {
      content: target, kind: 'fact', horizon: 'long', topic: 'synthetic', scope: 'personal', source: { type: 'user_input' },
    } });
    expect(denied.statusCode).toBe(409);
    expect(denied.json()).toMatchObject({ error: 'proposal_suppressed', reason: 'owner_policy', ruleKind: 'content' });
    expect(denied.payload).not.toContain(target);
    const revoked = await app.inject({ method: 'DELETE', url: '/v1/memory-suppressions/88888888-8888-4888-8888-888888888888?scope=personal', headers });
    expect(revoked.json()).toMatchObject({ active: false, kind: 'content' });
  });

  it('rejects secret-bearing input before calling the inference provider', async () => {
    const inference = { extract: async () => { throw new Error('must not call provider'); } };
    const app = appFor(createRepository(), async () => true, inference);
    const response = await app.inject({ method: 'POST', url: '/v1/memories/extract', headers: { authorization: `Bearer ${token}` }, payload: {
      selectionConfirmed: true, text: 'Bearer abcdefghijklmnopqrstuvwxyz123456', source: { type: 'conversation' },
    } });
    expect(response.statusCode).toBe(400);
  });

  it('denies extraction before chat inference when scope consent is disabled', async () => {
    const repository = Object.assign(createRepository(), { isInferenceAllowed: async () => false });
    const extract = vi.fn(async () => []);
    const app = appFor(repository, async () => true, { extract });
    const response = await app.inject({ method: 'POST', url: '/v1/memories/extract', headers: { authorization: `Bearer ${token}` }, payload: {
      selectionConfirmed: true, text: 'Ricorda che preferisco una risposta breve.', source: { type: 'user_input' }, scope: 'personal',
    } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'inference_disabled' });
    expect(extract).not.toHaveBeenCalled();
  });

  it('keeps recall lexical without embeddings when scope inference is disabled and rejects secret query first', async () => {
    const repository = Object.assign(createRepository(), { isInferenceAllowed: async () => false });
    const embed = vi.fn(async () => [1, 0]);
    const app = buildApp({ repository, embedding: { provider: 'test', model: 'test', embed } });
    apps.push(app);
    const headers = { authorization: `Bearer ${token}` };
    const secret = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: { query: 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' } });
    expect(secret.statusCode).toBe(400);
    expect(embed).not.toHaveBeenCalled();
    const lexical = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload: { query: 'preferisce' } });
    expect(lexical.statusCode).toBe(200);
    expect(embed).not.toHaveBeenCalled();
  });

  it('requires owner edit capability for confirmed memories and audits explicit inference consent changes', async () => {
    const repository = Object.assign(createRepository(), {
      get: async (id: string, scopes: string[]) => id === record.id && scopes.includes('personal') ? { ...record, status: 'confirmed' as const } : null,
      getInferencePolicy: async (scope: string) => ({ scope, inferenceAllowed: false, configured: true, version: 1, updatedBy: 'owner', updatedAt: record.createdAt }),
      setInferencePolicy: async (scope: string, inferenceAllowed: boolean) => ({ scope, inferenceAllowed, configured: true, version: 2, updatedBy: 'consumer', updatedAt: record.createdAt }),
    });
    const app = appFor(repository);
    const headers = { authorization: `Bearer ${token}`, 'if-match': '"revision-1"' };
    const forbiddenEdit = await app.inject({ method: 'PATCH', url: `/v1/memories/${record.id}`, headers: { ...headers, 'x-sapiens-edit-mode': 'review' }, payload: { content: 'Corrected confirmed fact.' } });
    expect(forbiddenEdit.statusCode).toBe(403);
    expect(forbiddenEdit.json().error).toBe('confirmed_edit_forbidden');
    const policy = await app.inject({ method: 'PUT', url: '/v1/inference-policies/personal', headers: { authorization: `Bearer ${token}` }, payload: { inferenceAllowed: false } });
    expect(policy.statusCode).toBe(200);
    expect(policy.json().inferenceAllowed).toBe(false);
  });

  it('replays the same mutation result, rejects key reuse with a changed payload, and exposes a scoped receipt', async () => {
    const operations = new Map<string, any>();
    let proposalCalls = 0;
    const repository = Object.assign(createRepository(), {
      async propose(input: MemoryProposal) { proposalCalls++; this.proposed = input; return { ...record, content: input.content }; },
      async startClientOperation(input: { client: string; key: string; operation: string; scope: string; payloadSha256: string }) {
        const prior = operations.get(`${input.client}:${input.key}`);
        if (prior) return { operation: prior, created: false, conflict: prior.operation !== input.operation || prior.scope !== input.scope || prior.payloadSha256 !== input.payloadSha256 };
        const operation = { id: '77777777-7777-4777-8777-777777777777', ...input, status: 'pending', result: null,
          createdAt: record.createdAt, updatedAt: record.createdAt, expiresAt: '2026-12-24T00:00:00.000Z' };
        operations.set(`${input.client}:${input.key}`, operation);
        return { operation, created: true, conflict: false };
      },
      async completeClientOperation(id: string, _client: string, status: string, result: unknown) {
        const op = [...operations.values()].find((item) => item.id === id)!;
        op.status = status; op.result = result;
      },
      async getClientOperation(id: string, client: string) { return [...operations.values()].find((item) => item.id === id && item.client === client) ?? null; },
    });
    const app = appFor(repository);
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'stable-request-key-01' };
    const payload = { content: record.content, kind: record.kind, horizon: record.horizon, topic: record.topic, source: { type: record.source.type } };
    const first = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload });
    const replay = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload });
    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(proposalCalls).toBe(1);
    const conflict = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload: { ...payload, content: 'Different memory content.' } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe('idempotency_key_conflict');
    const receipt = await app.inject({ method: 'GET', url: '/v1/operations/77777777-7777-4777-8777-777777777777', headers });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json()).toMatchObject({ operation: 'memory.create', status: 'complete', result: first.json() });
  });

  it('returns a pollable pending receipt for a concurrent or timed-out idempotent operation', async () => {
    const pending = { id: '99999999-9999-4999-8999-999999999999', client: 'consumer', operation: 'memory.create', scope: 'personal',
      payloadSha256: 'a'.repeat(64), status: 'pending', result: null, createdAt: record.createdAt, updatedAt: record.createdAt, expiresAt: '2026-12-24T00:00:00.000Z' };
    const repository = Object.assign(createRepository(), {
      startClientOperation: async () => ({ operation: pending, created: false, conflict: false }),
      completeClientOperation: async () => {},
      getClientOperation: async () => pending,
    });
    const app = appFor(repository);
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'pending-request-key' };
    const payload = { content: record.content, kind: record.kind, horizon: record.horizon, topic: record.topic, source: { type: record.source.type } };
    const replay = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload });
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toMatchObject({ operationId: pending.id, status: 'pending', statusUrl: `/v1/operations/${pending.id}` });
    const receipt = await app.inject({ method: 'GET', url: `/v1/operations/${pending.id}`, headers });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json()).toMatchObject({ status: 'pending', result: null });
  });

  it('records partial extraction outcomes and serves them from the same key without repeating chat inference', async () => {
    let operation: any;
    let proposalCount = 0;
    const repository = Object.assign(createRepository(), {
      async startClientOperation(input: { client: string; key: string; operation: string; scope: string; payloadSha256: string }) {
        if (operation) return { operation, created: false, conflict: operation.payloadSha256 !== input.payloadSha256 || operation.operation !== input.operation };
        operation = { id: '88888888-8888-4888-8888-888888888888', ...input, status: 'pending', result: null,
          createdAt: record.createdAt, updatedAt: record.createdAt, expiresAt: '2026-12-24T00:00:00.000Z' };
        return { operation, created: true, conflict: false };
      },
      async completeClientOperation(_id: string, _client: string, status: string, result: unknown) { operation.status = status; operation.result = result; },
      async getClientOperation(id: string, client: string) { return operation?.id === id && operation.client === client ? operation : null; },
      async propose(input: MemoryProposal) {
        proposalCount++;
        if (input.content.includes('candidate that fails')) throw new Error('synthetic database failure');
        return { ...record, content: input.content };
      },
    });
    const extract = vi.fn(async () => [
      { content: 'A valid preference candidate.', kind: 'preference' as const, horizon: 'long' as const, topic: 'style', confidence: 0.9 },
      { content: 'A candidate that fails persistence.', kind: 'fact' as const, horizon: 'short' as const, topic: 'test', confidence: 0.8 },
    ]);
    const app = appFor(repository, async () => true, { extract });
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'extract-request-key-01' };
    const payload = { selectionConfirmed: true, text: 'Ricorda due preferenze distinte per questo test.', source: { type: 'user_input' } };
    const first = await app.inject({ method: 'POST', url: '/v1/memories/extract', headers, payload });
    const replay = await app.inject({ method: 'POST', url: '/v1/memories/extract', headers, payload });
    expect(first.statusCode).toBe(207);
    expect(first.json()).toMatchObject({ status: 'partial', failedCandidates: 1, items: [{ content: 'A valid preference candidate.' }] });
    expect(replay.statusCode).toBe(207);
    expect(replay.json()).toEqual(first.json());
    expect(extract).toHaveBeenCalledTimes(1);
    expect(proposalCount).toBe(2);
    const receipt = await app.inject({ method: 'GET', url: `/v1/operations/${operation.id}`, headers });
    expect(receipt.json()).toMatchObject({ status: 'partial', result: first.json() });
  });

  it('reports dependency readiness without treating an unavailable DB as live failure', async () => {
    const app = appFor(createRepository(), async () => false);
    expect((await app.inject({ method: 'GET', url: '/live' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
  });

  it('returns purpose-scoped context only when the connector has that scope', async () => {
    const app = appFor();
    const response = await app.inject({ method: 'POST', url: '/v1/context', headers: { authorization: `Bearer ${token}` }, payload: {
      query: 'preferisce', scope: 'personal', purpose: 'consumer-turn',
    } });
    expect(response.statusCode).toBe(200);
    expect(response.json().purpose).toBe('consumer-turn');
    expect(response.json().sourceIds).toEqual([record.id]);
  });

  it('packs complete context evidence within a conservative budget and preserves scope/status filters', async () => {
    const repo = createRepository();
    const valid = { ...record, revision: 4, status: 'confirmed' as const };
    repo.search = async () => [
      valid,
      { ...valid, id: '10000000-0000-4000-8000-000000000001', scope: 'other' },
      { ...valid, id: '10000000-0000-4000-8000-000000000002', status: 'proposed' },
    ];
    const app = appFor(repo);
    const headers = { authorization: `Bearer ${token}` };
    const small = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: {
      query: 'preferisce', scope: 'personal', purpose: 'answer', tokenBudget: 128,
    } });
    expect(small.statusCode).toBe(200);
    expect(small.json()).toMatchObject({ items: [], candidateCounts: { memories: 1, documents: 0 }, omittedCounts: { memories: 1, documents: 0 } });
    expect(small.json().budget.usedTokens).toBeLessThanOrEqual(128);

    const full = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: {
      query: 'preferisce', scope: 'personal', purpose: 'answer', tokenBudget: 512,
    } });
    expect(full.json().items).toMatchObject([{ id: record.id, revision: 4, evidenceVersion: 'revision:4', selectionReason: 'query_relevance' }]);
    expect(full.json().contextText).toContain('revision 4');
    expect(full.json().budget).toMatchObject({ requestedTokens: 512, tokenizer: 'utf8-byte-upper-bound-v1', estimationMarginTokens: 0 });
    expect(full.json().budget.usedTokens).toBe(Buffer.byteLength(full.json().contextText));
    expect(full.json().budget.usedTokens).toBeLessThanOrEqual(512);
    expect(full.json().items).toHaveLength(1);
  });

  it('returns only canonical facts that fit in the token budget and all of them when the budget suffices', async () => {
    const ts = '2026-12-01T00:00:00.000Z';
    const makeFact = (index: number, factKey: string, valueText: string): CanonicalFactRecord => ({
      id: `aaaaaaaa-0000-4000-8000-00000000000${index}`, scope: 'personal', factKey, valueText, valueJson: {},
      status: 'confirmed', revision: 1, alwaysInclude: true, validFrom: ts, updatedBy: 'consumer', createdAt: ts, updatedAt: ts,
    });
    const facts = [
      makeFact(1, 'core.fact_one', 'alpha'),
      makeFact(2, 'core.fact_two', 'beta'),
      makeFact(3, 'core.fact_three', 'gamma'),
    ];
    const repo = createRepository();
    repo.listCanonicalFacts = async () => facts;
    const app = appFor(repo);
    const headers = { authorization: `Bearer ${token}` };

    const truncated = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: {
      query: 'preferisce', scope: 'personal', purpose: 'answer', includeCanonical: true, tokenBudget: 150,
    } });
    expect(truncated.statusCode).toBe(200);
    const truncatedBody = truncated.json();
    expect(truncatedBody.canonicalFacts.length).toBeGreaterThan(0);
    expect(truncatedBody.canonicalFacts.length).toBeLessThan(facts.length);
    for (const fact of truncatedBody.canonicalFacts) {
      expect(fact).toMatchObject({ factKey: expect.any(String) });
      expect(truncatedBody.contextText).toContain(fact.factKey);
      expect(truncatedBody.contextText).toContain(fact.valueText);
    }
    expect(truncatedBody.contextText).not.toContain(facts[facts.length - 1]!.factKey);

    const full = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: {
      query: 'preferisce', scope: 'personal', purpose: 'answer', includeCanonical: true, tokenBudget: 2000,
    } });
    expect(full.statusCode).toBe(200);
    const fullBody = full.json();
    expect(fullBody.canonicalFacts).toEqual(facts);
    for (const fact of fullBody.canonicalFacts) {
      expect(fullBody.contextText).toContain(fact.factKey);
      expect(fullBody.contextText).toContain(fact.valueText);
    }
  });

  it('includes document evidence only when requested and exposes generation/hash/omission data', async () => {
    const repo = createRepository();
    repo.search = async () => [];
    let searchedScopes: string[] = [];
    repo.searchDocuments = async (_query, _limit, scopes) => {
      searchedScopes = scopes;
      return [{
      chunkId: '20000000-0000-4000-8000-000000000001', documentId: '20000000-0000-4000-8000-000000000002',
      documentTitle: 'Synthetic document', scope: scopes[0]!, ordinal: 2, generation: 7, contentSha256: 'a'.repeat(64),
      textContent: 'Verbatim document evidence.', locator: { page: 3 },
      }];
    };
    const app = appFor(repo);
    const headers = { authorization: `Bearer ${token}` };
    const denied = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: {
      query: 'document evidence', scope: 'personal', purpose: 'answer', includeDocuments: true, tokenBudget: 1000,
    } });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('forbidden_document_scope');
    repo.authenticate = async (value) => value === token ? { ...identity, scopes: [...identity.scopes, 'document:read:personal'] } : null;
    const response = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: {
      query: 'document evidence', scope: 'personal', purpose: 'answer', includeDocuments: true, tokenBudget: 1000,
    } });
    expect(response.statusCode).toBe(200);
    expect(response.json().documents).toMatchObject([{ channel: 'document', generation: 7, contentSha256: 'a'.repeat(64), evidenceVersion: `generation:7;sha256:${'a'.repeat(64)}`, locator: { page: 3 } }]);
    expect(response.json().contextText).toContain('Verbatim document evidence.');
    expect(response.json().omittedCounts).toEqual({ memories: 0, documents: 0 });
    expect(searchedScopes).toEqual(['personal']);
  });

  it('exports and forgets memories only with the scope-specific owner grants', async () => {
    const app = appFor();
    const exported = await app.inject({ method: 'GET', url: '/v1/export?scope=personal', headers: { authorization: `Bearer ${token}` } });
    expect(exported.statusCode).toBe(200);
    expect(exported.json().items).toHaveLength(1);
    const forgotten = await app.inject({ method: 'DELETE', url: `/v1/memories/${record.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(forgotten.statusCode).toBe(200);
    expect(forgotten.json()).toMatchObject({ targetKind: 'memory', currentStore: 'complete', backup: 'retained_until_expiry' });
  });

  it('corrects an existing memory through a new versioned repository operation', async () => {
    const app = appFor();
    const corrected = await app.inject({ method: 'PATCH', url: `/v1/memories/${record.id}`, headers: { authorization: `Bearer ${token}`, 'if-match': '"revision-1"' }, payload: { content: 'Preferisce spiegazioni brevi e pratiche.' } });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json().content).toBe('Preferisce spiegazioni brevi e pratiche.');
  });

  it('serves the OpenAPI 3.0.3 document publicly from Zod contracts', async () => {
    const app = appFor();
    const response = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(response.statusCode).toBe(200);
    const spec = response.json();
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.paths['/v1/memories']).toBeDefined();
    expect(spec.paths['/v1/memories/search']).toBeDefined();
    expect(spec.paths['/v1/context']).toBeDefined();
    expect(spec.paths['/v1/export']).toBeDefined();
    expect(spec.paths['/v1/memories/capture-preview'].post.requestBody).toBeDefined();
    expect(spec.paths['/v1/memory-suppressions'].post).toBeDefined();
    expect(spec.paths['/v1/memory-suppressions/{id}'].delete).toBeDefined();
    expect(spec.components.schemas.MemoryRecord.properties.validFrom).toBeDefined();
    expect(spec.components.schemas.MemoryRecord.properties.validUntil).toBeDefined();
  });

  it('validates temporal validity windows on memory creation', async () => {
    const repository = createRepository();
    const app = appFor(repository);
    const invalid = await app.inject({
      method: 'POST', url: '/v1/memories', headers: { authorization: `Bearer ${token}` }, payload: {
        content: 'Task attivo questa settimana.', kind: 'goal', horizon: 'short', topic: 'sprint',
        validFrom: '2026-11-20T10:00:00.000Z', validUntil: '2026-11-19T10:00:00.000Z',
        source: { type: 'user_input' },
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(repository.proposed).toBeUndefined();
  });

  it('lists memories with filters, returns stats, and serves the admin UI shell', async () => {
    const app = appFor();
    const list = await app.inject({ method: 'GET', url: '/v1/memories?status=proposed&limit=10', headers: { authorization: `Bearer ${token}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json().total).toBe(1);
    expect(list.json().items[0].id).toBe(record.id);

    const forbiddenList = await app.inject({ method: 'GET', url: '/v1/memories?scope=other', headers: { authorization: `Bearer ${token}` } });
    expect(forbiddenList.statusCode).toBe(403);

    const stats = await app.inject({ method: 'GET', url: '/v1/stats', headers: { authorization: `Bearer ${token}` } });
    expect(stats.statusCode).toBe(200);
    expect(stats.json().byStatus.proposed).toBe(1);
    expect(stats.json().byHorizon.long).toBe(1);

    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${token}` } });
    expect(me.statusCode).toBe(200);
    expect(me.json().client).toBe('consumer');

    const admin = await app.inject({ method: 'GET', url: '/admin' });
    expect(admin.statusCode).toBe(200);
    expect(admin.headers['content-type']).toContain('text/html');
    expect(admin.body).toContain('Sapiens — Memoria & Statistiche');
    const jobs = await app.inject({ method: 'GET', url: '/admin/jobs' });
    expect(jobs.statusCode).toBe(200);
    expect(jobs.body).toContain('Sapiens — Job documentali');
    expect(jobs.body).toContain('textContent');
    expect(jobs.body).not.toContain('.innerHTML');

    const versions = await app.inject({ method: 'GET', url: `/v1/memories/${record.id}/versions`, headers: { authorization: `Bearer ${token}` } });
    expect(versions.statusCode).toBe(200);
    expect(versions.json().items).toHaveLength(1);
    expect(versions.json().items[0].changedBy).toBe('consumer');

    const expired = await app.inject({ method: 'POST', url: '/v1/maintenance/expire', headers: { authorization: `Bearer ${token}` } });
    expect(expired.statusCode).toBe(200);
    expect(expired.json().expiredCount).toBe(2);
  });

  it('gates job status by document read and retry/cancel by document manage scope', async () => {
    const documentId = '10000000-0000-4000-8000-000000000001';
    const jobId = '10000000-0000-4000-8000-000000000002';
    const job = { id: jobId, kind: 'document_ingest' as const, status: 'failed' as const, stage: 'failed' as const,
      progressPercent: 15, attempts: 5, maxAttempts: 5, generation: 3, lastErrorCode: 'malformed_document',
      availableAt: '2026-11-24T10:00:00.000Z', createdAt: '2026-11-24T09:00:00.000Z', updatedAt: '2026-11-24T10:00:00.000Z',
      startedAt: '2026-11-24T09:00:00.000Z', finishedAt: '2026-11-24T10:00:00.000Z', nextAction: 'retry' as const };
    const repo = createRepository();
    let granted = [...identity.scopes, 'document:read:personal'];
    repo.authenticate = async (value) => value === token ? { ...identity, scopes: granted } : null;
    repo.listDocumentJobs = async (id, scopes) => id === documentId && scopes.includes('personal') ? [job] : null;
    repo.retryDocumentJob = async (id, generation, _actor, scopes) => id === jobId && scopes.includes('personal')
      ? generation === 3
        ? { outcome: 'queued', job: { ...job, status: 'pending', stage: 'queued', progressPercent: 0, attempts: 0, lastErrorCode: null, nextAction: 'wait' } }
        : { outcome: 'stale_generation', job }
      : null;
    repo.cancelDocumentJob = async (id, generation, _actor, scopes) => id === jobId && scopes.includes('personal')
      ? generation === 3
        ? { outcome: 'cancelled', job: { ...job, status: 'cancelled', stage: 'cancelled', nextAction: 'none' } }
        : { outcome: 'stale_generation', job }
      : null;
    const app = appFor(repo);
    const headers = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'GET', url: `/v1/documents/${documentId}/jobs`, headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/v1/documents/20000000-0000-4000-8000-000000000001/jobs`, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/jobs/${jobId}/retry`, headers, payload: { expectedGeneration: 3 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/v1/jobs/${jobId}/cancel`, headers, payload: { expectedGeneration: 3 } })).statusCode).toBe(403);
    granted = [...granted, 'document:manage:personal'];
    const retry = await app.inject({ method: 'POST', url: `/v1/jobs/${jobId}/retry`, headers, payload: { expectedGeneration: 3 } });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ outcome: 'queued', job: { generation: 3, status: 'pending' } });
    expect((await app.inject({ method: 'POST', url: `/v1/jobs/${jobId}/cancel`, headers, payload: { expectedGeneration: 2 } })).statusCode).toBe(409);
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    expect(spec.paths['/v1/documents/{id}/jobs'].get).toBeDefined();
    expect(spec.paths['/v1/jobs/{id}/retry'].post.requestBody).toBeDefined();
    expect(spec.paths['/v1/jobs/{id}/cancel'].post.responses['409']).toBeDefined();
  });

  it('uses hybrid embeddings when configured and falls back to FTS when embedding fails', async () => {
    const repo = createRepository();
    let capturedEmbedding: unknown;
    repo.search = async (_q, _l, _s, emb) => {
      capturedEmbedding = emb;
      return [record];
    };
    repo.ensureEmbeddingProfile = async () => 'prof-1';
    repo.setMemoryEmbedding = async () => true;
    repo.listMemoriesMissingEmbedding = async () => [{ id: record.id, topic: record.topic, content: record.content, revision: 1, inputSha256: '0'.repeat(64) }];
    repo.listChunksMissingEmbedding = async () => [];
    repo.setChunkEmbedding = async () => true;
    repo.enqueueEmbeddingBackfill = async () => ({ id: 'job-1', kind: 'embedding_backfill', payload: {}, status: 'pending', attempts: 0 });

    const okApp = buildApp({
      repository: repo,
      embedding: { provider: 'ollama', model: 'nomic-embed-text', embed: async () => [0.5, 0.5] },
    });
    apps.push(okApp);

    const searchRes = await okApp.inject({ method: 'POST', url: '/v1/memories/search', headers: { authorization: `Bearer ${token}` }, payload: { query: 'preferisce' } });
    expect(searchRes.statusCode).toBe(200);
    expect(capturedEmbedding).toMatchObject({ profileId: 'prof-1', vector: [0.5, 0.5], modelFingerprint: expect.any(String) });

    const reindexRes = await okApp.inject({ method: 'POST', url: '/v1/maintenance/reindex', headers: { authorization: `Bearer ${token}` } });
    expect(reindexRes.statusCode).toBe(202);
    expect(reindexRes.json()).toMatchObject({ jobId: 'job-1', status: 'pending' });

    const failingApp = buildApp({
      repository: repo,
      embedding: { provider: 'ollama', model: 'nomic-embed-text', embed: async () => { throw new Error('offline'); } },
    });
    apps.push(failingApp);

    const fallbackRes = await failingApp.inject({ method: 'POST', url: '/v1/memories/search', headers: { authorization: `Bearer ${token}` }, payload: { query: 'preferisce' } });
    expect(fallbackRes.statusCode).toBe(200);
    expect(capturedEmbedding).toBeUndefined();
    const crudRes = await failingApp.inject({ method: 'POST', url: '/v1/memories', headers: { authorization: `Bearer ${token}` }, payload: {
      content: 'Preferisce mantenere una routine semplice e affidabile.', kind: 'preference', horizon: 'long', scope: 'personal', topic: 'routine', confidence: 0.9,
      source: { type: 'user_input' },
    } });
    expect(crudRes.statusCode).toBe(201);
  });

  it('rejects invalid or oversized :scope policy params with a bare validation_failed body', async () => {
    const repository = Object.assign(createRepository(), {
      getHorizonPolicy: async (scope: string) => ({
        short: { validityDays: null, reviewDays: null }, medium: { validityDays: null, reviewDays: null }, long: { validityDays: 365, reviewDays: 90 },
      }),
      previewHorizonPolicy: async (_scope: string) => [{ horizon: 'long' as const, candidates: 3 }],
      setHorizonPolicy: async () => {},
      getInferencePolicy: async (scope: string) => ({ scope, inferenceAllowed: true, configured: true, version: 1, updatedBy: 'owner', updatedAt: record.createdAt }),
      setInferencePolicy: async (scope: string, inferenceAllowed: boolean) => ({ scope, inferenceAllowed, configured: true, version: 2, updatedBy: 'consumer', updatedAt: record.createdAt }),
    });
    const app = appFor(repository);
    const headers = { authorization: `Bearer ${token}` };
    // Fastify's default maxParamLength (100) rejects >100-char scope params at the router level (414) before scopeSchema applies.
    for (const url of [`/v1/memory-policies/${'a'.repeat(241)}`, `/v1/inference-policies/${'a'.repeat(241)}`]) {
      const res = await app.inject({ method: 'GET', url, headers });
      expect(res.statusCode).toBe(414);
    }
    // Blank (trimmed) scopes reach the route and return the standardized bare validation_failed body.
    for (const url of ['/v1/memory-policies/%20', '/v1/inference-policies/%20']) {
      for (const method of ['GET', 'PUT'] as Array<'GET' | 'PUT'>) {
        const res = await app.inject({ method, url, headers, ...(method === 'PUT' ? { payload: { inferenceAllowed: true } } : {}) });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toEqual({ error: 'validation_failed' });
      }
    }
    const preview = await app.inject({ method: 'GET', url: '/v1/memory-policies/%20/preview', headers });
    expect(preview.statusCode).toBe(400);
    expect(preview.json()).toEqual({ error: 'validation_failed' });
    // PUT /v1/memory-policies/:scope also rejects an invalid body without leaking details.
    const badBody = await app.inject({ method: 'PUT', url: '/v1/memory-policies/personal', headers, payload: { long: { validityDays: -1, reviewDays: null } } });
    expect(badBody.statusCode).toBe(400);
    expect(badBody.json()).toEqual({ error: 'validation_failed' });
  });

  it('keeps serving valid policy scopes', async () => {
    const repository = Object.assign(createRepository(), {
      getHorizonPolicy: async (scope: string) => ({
        short: { validityDays: null, reviewDays: null }, medium: { validityDays: null, reviewDays: null }, long: { validityDays: 365, reviewDays: 90 },
      }),
      previewHorizonPolicy: async (_scope: string) => [{ horizon: 'long' as const, candidates: 3 }],
      setHorizonPolicy: async () => {},
      getInferencePolicy: async (scope: string) => ({ scope, inferenceAllowed: true, configured: true, version: 1, updatedBy: 'owner', updatedAt: record.createdAt }),
      setInferencePolicy: async (scope: string, inferenceAllowed: boolean) => ({ scope, inferenceAllowed, configured: true, version: 2, updatedBy: 'consumer', updatedAt: record.createdAt }),
    });
    const app = appFor(repository);
    const headers = { authorization: `Bearer ${token}` };
    const fetched = await app.inject({ method: 'GET', url: '/v1/memory-policies/personal', headers });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().policies.long.reviewDays).toBe(90);
    const preview = await app.inject({ method: 'GET', url: '/v1/memory-policies/personal/preview', headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().mode).toBe('new_records_only');
    const updated = await app.inject({ method: 'PUT', url: '/v1/memory-policies/personal', headers, payload: {
      short: { validityDays: null, reviewDays: null }, medium: { validityDays: null, reviewDays: null }, long: { validityDays: 30, reviewDays: 14 },
    } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().appliesTo).toBe('new_records_only');
    const inference = await app.inject({ method: 'GET', url: '/v1/inference-policies/personal', headers });
    expect(inference.statusCode).toBe(200);
    expect(inference.json().inferenceAllowed).toBe(true);
    const inferencePut = await app.inject({ method: 'PUT', url: '/v1/inference-policies/personal', headers, payload: { inferenceAllowed: false } });
    expect(inferencePut.statusCode).toBe(200);
    expect(inferencePut.json().inferenceAllowed).toBe(false);
  });
});
