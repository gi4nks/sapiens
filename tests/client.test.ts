import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSapiensClientCli } from '../src/client-cli.js';
import { SAPIENS_CLIENT_VERSION, SapiensClient, SapiensClientError } from '../src/client.js';
import { createMcpTools, handleMcpRequest } from '../src/mcp.js';

const id = '11111111-1111-4111-8111-111111111111';
const record = {
  id, revision: 1, content: 'A safe synthetic personal preference.', kind: 'preference', horizon: 'long', topic: 'style', confidence: 0.9,
  scope: 'project:sapiens', source: { type: 'user_input', client: 'synthetic' }, status: 'confirmed',
  validFrom: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
};

describe('versioned Sapiens client', () => {
  it('derives SAPIENS_CLIENT_VERSION from package.json', () => {
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(SAPIENS_CLIENT_VERSION).toBe(packageJson.version);
  });
  it('validates successful responses and sends stable revision/idempotency headers', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify(record), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [record], fallbackUsed: false, recallMode: 'query' }), { status: 200 }));
    const client = new SapiensClient({ baseUrl: 'https://sapiens.invalid', token: 'synthetic', fetcher });
    expect(await client.getMemory(id)).toMatchObject({ id, status: 'confirmed' });
    expect(await client.searchMemories({ query: 'preference', scope: 'project:sapiens' })).toMatchObject({ items: [{ id }], recallMode: 'query' });
    expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toMatchObject({ query: 'preference', scope: 'project:sapiens', limit: 10 });
  });

  it('treats transport and successful-but-unreadable mutation responses as unknown outcomes', async () => {
    const timeout = new DOMException('local transport timeout', 'TimeoutError');
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(timeout);
    const client = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic', fetcher });
    const input = { content: 'A selected synthetic fact.', kind: 'fact' as const, horizon: 'medium' as const, scope: 'project:sapiens',
      topic: 'fact', confidence: 0.8, source: { type: 'user_input' as const } };
    await expect(client.proposeMemory(input, { idempotencyKey: 'stable-op-0001' })).rejects.toMatchObject({
      code: 'transport_timeout', status: null, outcome: 'unknown', safeToRetry: true,
    });
    const init = fetcher.mock.calls[0]![1]!;
    expect(init.headers).toMatchObject({ 'idempotency-key': 'stable-op-0001' });
    try { await client.proposeMemory(input, { idempotencyKey: 'stable-op-0001' }); }
    catch (error) {
      expect(error).toBeInstanceOf(SapiensClientError);
      expect((error as Error).message).toContain('may have committed');
      expect((error as Error).message).not.toMatch(/failed to persist/i);
    }
    const malformed = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic',
      fetcher: async () => new Response('{broken', { status: 201 }) });
    await expect(malformed.proposeMemory(input, { idempotencyKey: 'stable-op-0001' })).rejects.toMatchObject({ outcome: 'unknown', code: 'invalid_response' });
  });

  it('returns typed errors for rejected requests and validates API result shapes', async () => {
    const denied = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic',
      fetcher: async () => new Response(JSON.stringify({ error: 'forbidden_scope' }), { status: 403 }) });
    await expect(denied.proposeMemory({ content: 'A synthetic fact.', kind: 'fact', horizon: 'medium', topic: 'fact',
      scope: 'project:sapiens', source: { type: 'user_input' } }, { idempotencyKey: 'stable-op-0002' }))
      .rejects.toMatchObject({ status: 403, code: 'forbidden_scope', outcome: 'rejected' });
    const invalid = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic',
      fetcher: async () => new Response(JSON.stringify({ items: [{ id: 'not-an-id' }], fallbackUsed: false, recallMode: 'query' }), { status: 200 }) });
    await expect(invalid.searchMemories({ query: 'synthetic' })).rejects.toMatchObject({ code: 'invalid_response', outcome: 'not_applicable' });
  });

  it('validates deletion receipts and scoped invalidation cursors', async () => {
    const receipt = { id: '22222222-2222-4222-8222-222222222222', cursor: 'WzIwMjYtMTEtMjRUMDA6MDA6MDAuMDAwMDAwWiwxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTFd',
      targetKind: 'memory', targetId: id, scope: 'project:sapiens', currentStore: 'complete', original: 'not_applicable',
      backup: 'retained_until_expiry', requestedAt: '2026-11-24T00:00:00.000Z', completedAt: '2026-11-24T00:00:00.000Z' };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(receipt), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [receipt], nextCursor: receipt.cursor }), { status: 200 }));
    const client = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic', fetcher });
    expect(await client.forgetMemory(id)).toMatchObject({ targetKind: 'memory', currentStore: 'complete' });
    expect(await client.listDeletionEvents()).toMatchObject({ items: [{ targetId: id }], nextCursor: receipt.cursor });
    expect(fetcher.mock.calls[1]![0]).toBeInstanceOf(URL);
    expect(String(fetcher.mock.calls[1]![0])).toContain('/v1/deletions/events?after=&limit=100');
    expect(() => client.listDeletionEvents('bad cursor')).toThrow('invalid_deletion_event_cursor');
  });

  it('preserves the scoped change-feed resync watermark in typed client errors', async () => {
    const snapshotCursor = Buffer.from(JSON.stringify({ v: 1, s: 'project:sapiens', k: 'memory', n: 7 })).toString('base64url');
    const client = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic',
      fetcher: async () => new Response(JSON.stringify({ error: 'change_cursor_expired', scope: 'project:sapiens', kind: 'memory', snapshotCursor }), { status: 410 }) });
    await expect(client.listScopeChanges('project:sapiens', 'memory', snapshotCursor)).rejects.toMatchObject({
      code: 'change_cursor_expired', status: 410,
      details: { scope: 'project:sapiens', kind: 'memory', snapshotCursor },
    });
    expect(() => client.listScopeChanges('project:sapiens', 'memory', 'malformed cursor')).toThrow('invalid_change_feed_request');
  });

  it('sends an explicitly selected capture preview without treating it as a mutation', async () => {
    const selectedText = 'Only this selected synthetic excerpt should be sent.';
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({ status: 'preview_only', scope: 'project:sapiens',
      items: [{ content: 'A preview candidate for a selected excerpt.', kind: 'preference', horizon: 'long', scope: 'project:sapiens',
        topic: 'style', confidence: 0.9, source: { type: 'user_input' } }], suppressedCandidates: 0 }), { status: 200 }));
    const client = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic', fetcher });
    const result = await client.previewMemoryCapture({ selectionConfirmed: true, selectedText, scope: 'project:sapiens', source: { type: 'user_input' } });
    expect(result).toMatchObject({ status: 'preview_only', items: [{ topic: 'style' }] });
    expect(JSON.parse(fetcher.mock.calls[0]![1]!.body as string)).toEqual({ selectionConfirmed: true, selectedText, scope: 'project:sapiens', source: { type: 'user_input' } });
    expect(() => client.previewMemoryCapture({ selectedText, scope: 'project:sapiens', source: { type: 'user_input' } } as never)).toThrow();
  });

  it('uses the curated knowledge pack contract with read-only resolve and validated owner mutations', async () => {
    const packId = '33333333-3333-4333-8333-333333333333';
    const pack = { id: packId, kind: 'book', externalId: 'homo:book-a', label: 'Homo Book A',
      memoryScopes: ['book-a-memory'], documentScopes: ['book-a-docs'], maxContextBytes: 1024, memoryLimit: 4,
      documentLimit: 3, fallback: 'none', version: 1, updatedBy: 'owner', updatedAt: '2026-11-25T00:00:00.000Z' };
    const resolved = { pack: { id: packId, kind: 'book', externalId: 'homo:book-a', label: 'Homo Book A', version: 1 },
      purpose: 'chapter-recall', timeSnapshot: '2026-11-25T00:00:00.000Z', contextText: '## Sapiens curated context',
      budget: { maxContextBytes: 1024, usedBytes: 26, metric: 'utf8-bytes' },
      scopes: { memories: ['book-a-memory'], documents: ['book-a-docs'] }, items: [], documents: [], sourceIds: [], citationIds: [],
      omittedCounts: { memories: 0, documents: 0 } };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(pack), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(resolved), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic', fetcher });
    expect(await client.putKnowledgePack({ kind: 'book', externalId: 'homo:book-a', label: 'Homo Book A', memoryScopes: ['book-a-memory'],
      documentScopes: ['book-a-docs'], maxContextBytes: 1024, memoryLimit: 4, documentLimit: 3 })).toMatchObject({ id: packId, version: 1 });
    expect(await client.resolveKnowledgePack(packId, { query: 'chapter lore', purpose: 'chapter-recall' })).toMatchObject({ pack: { externalId: 'homo:book-a' }, budget: { maxContextBytes: 1024 } });
    expect(await client.deleteKnowledgePack(packId)).toEqual({ deleted: true });
    expect(fetcher.mock.calls[0]![1]!.method).toBe('PUT');
    expect(fetcher.mock.calls[1]![1]!.method).toBe('POST');
    expect(fetcher.mock.calls[1]![1]!.headers).not.toHaveProperty('idempotency-key');
    expect(fetcher.mock.calls[2]![1]!.method).toBe('DELETE');
    expect(() => client.resolveKnowledgePack('bad-id', { query: 'x', purpose: 'test' })).toThrow('invalid_knowledge_pack_id');
  });

  it('keeps CLI timeout messaging honest for an idempotent mutation', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'sapiens-cli-contract-'));
    const file = join(temp, 'proposal.json');
    await writeFile(file, JSON.stringify({ content: 'A synthetic selected fact.', kind: 'fact', horizon: 'medium',
      scope: 'session:ph', topic: 'selected-fact', confidence: 0.8, source: { type: 'user_input' } }));
    const output: string[] = [];
    const fake = { proposeMemory: async () => { throw new SapiensClientError('Mutation outcome unknown; it may have committed.', 'transport_timeout', null, 'unknown', true); } };
    try {
      const code = await runSapiensClientCli(['propose', '--file', file, '--idempotency-key', 'stable-op-0003'], {},
        { stdout: (text) => output.push(`out:${text}`), stderr: (text) => output.push(`err:${text}`) }, fake as never);
      expect(code).toBe(1);
      expect(output.join('')).toContain('may have committed');
      expect(output.join('')).not.toMatch(/mutation failed to persist/i);
    } finally { await rm(temp, { recursive: true, force: true }); }
  });
});

describe('complete MCP tool schema mappings', () => {
  it('validates one call and rejects prohibited properties for every exposed tool', async () => {
    const calls: Record<string, Record<string, unknown>> = {
      memory_search: { query: 'synthetic preference' },
      memory_get: { id },
      memory_propose: { content: 'A synthetic preference.', kind: 'preference', horizon: 'long', topic: 'style',
        scope: 'project:sapiens', source: { type: 'user_input' } },
      memory_context: { query: 'synthetic', scope: 'project:sapiens', purpose: 'test' },
      memory_correct: { id, expectedRevision: 1, content: 'A corrected synthetic preference.' },
      memory_forget: { id, confirm: true },
      document_search: { query: 'synthetic document' },
      document_forget: { id, confirm: true },
      canonical_facts_get: { scope: 'personal', keys: ['identity.full_name'] },
    };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => init?.method === 'DELETE'
      ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ accepted: true }), { status: 200 }));
    const tools = createMcpTools(new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic', fetcher }));
    const listed = await handleMcpRequest({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, tools);
    const schemas = (listed?.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
    expect(schemas).toHaveLength(Object.keys(calls).length);
    for (const tool of tools) {
      const valid = calls[tool.name];
      expect(valid, `missing valid fixture for ${tool.name}`).toBeDefined();
      expect(tool.schema.safeParse(valid).success, tool.name).toBe(true);
      expect(tool.schema.safeParse({ ...valid, prohibitedField: true }).success, tool.name).toBe(false);
      await tool.execute(valid);
      const beforeInvalid = fetcher.mock.calls.length;
      await expect(Promise.resolve().then(() => tool.execute({ ...valid, prohibitedField: true }))).rejects.toBeDefined();
      expect(fetcher).toHaveBeenCalledTimes(beforeInvalid);
      expect(schemas.find((item) => item.name === tool.name)?.inputSchema.additionalProperties, tool.name).toBe(false);
    }
    expect(fetcher).toHaveBeenCalledTimes(9);
  });

  it('handles MCP ping, rejects invalid JSON-RPC versions, and never answers notifications', async () => {
    const tools = createMcpTools(new SapiensClient({ baseUrl: 'http://sapiens.invalid', token: 'synthetic',
      fetcher: async () => new Response('{}', { status: 200 }) }));
    expect(await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'ping' }, tools)).toMatchObject({ result: {} });
    expect(await handleMcpRequest({ jsonrpc: '1.0', id: 2, method: 'ping' }, tools)).toMatchObject({ error: { code: -32600 } });
    expect(await handleMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, tools)).toBeNull();
  });
});
