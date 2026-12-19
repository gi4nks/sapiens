import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createMcpTools, handleMcpRequest, serverVersion, SapiensApiClient } from '../src/mcp.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

describe('Sapiens MCP server', () => {
  it('requires the observed correction revision and forwards conflicts without refreshing or retrying', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: 'memory_revision_conflict' }), { status: 409 }));
    const tools = createMcpTools(new SapiensApiClient({ baseUrl: 'http://synthetic.invalid', token: 'synthetic', fetcher }));
    const invoke = (args: Record<string, unknown>) => handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_correct', arguments: args } }, tools);
    const args = { id: '11111111-1111-4111-8111-111111111111', content: 'Synthetic correction' };
    expect((await invoke(args))?.result).toMatchObject({ isError: true });
    expect(fetcher).not.toHaveBeenCalled();
    expect((await invoke({ ...args, expectedRevision: 4 }))?.result).toMatchObject({ isError: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const request = fetcher.mock.calls[0]![1]!;
    expect(request.headers).toMatchObject({ 'if-match': '"revision-4"' });
    expect(JSON.parse(request.body as string)).toEqual({ content: 'Synthetic correction' });
  });
  it('reports queued original cleanup without claiming the original was already erased', async () => {
    const client = new SapiensApiClient({ baseUrl: 'http://synthetic.invalid', token: 'synthetic', fetcher: async () => new Response(null, {
      status: 204, headers: { 'x-sapiens-cleanup-job': '11111111-1111-4111-8111-111111111111' },
    }) });
    expect(await client.request('DELETE', '/v1/documents/synthetic')).toEqual({ deleted: true,
      cleanupJobId: '11111111-1111-4111-8111-111111111111', originalCleanup: 'pending' });
  });

  it('lists narrow tools derived from shared Zod schemas', async () => {
    const client = new SapiensApiClient({ baseUrl: 'http://127.0.0.1:8787', token: 'tok' });
    const tools = createMcpTools(client);

    const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, tools);
    expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('sapiens-mcp');

    const list = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tools);
    const listed = (list?.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
    expect(listed.map((t) => t.name)).toEqual([
      'memory_search',
      'memory_get',
      'memory_propose',
      'memory_context',
      'memory_correct',
      'memory_forget',
      'document_search',
      'document_forget',
      'canonical_facts_get',
    ]);
    const proposeTool = listed.find((t) => t.name === 'memory_propose');
    expect((proposeTool?.inputSchema.properties as Record<string, unknown>).content).toBeDefined();
  });

  it('reports serverInfo.version derived from package.json', async () => {
    const tools = createMcpTools(new SapiensApiClient({ baseUrl: 'http://127.0.0.1:8787', token: 'tok' }));
    const init = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, tools);
    expect((init?.result as { serverInfo: { version: string } }).serverInfo.version).toBe(packageJson.version);
    expect(serverVersion).toBe(packageJson.version);
  });

  it('forwards tool calls to the Sapiens REST API and enforces forget confirmation', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ items: [{ id: 'm-1', content: 'ok' }] }), { status: 200 }),
    );
    const client = new SapiensApiClient({ baseUrl: 'http://127.0.0.1:8787', token: 'tok', fetcher });
    const tools = createMcpTools(client);

    const search = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'memory_search', arguments: { query: 'italiano', limit: 5 } },
    }, tools);
    expect((search?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);

    const unconfirmedForget = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'memory_forget', arguments: { id: '7cba45d8-e501-4ed6-92d2-5a181034adf6', confirm: false } },
    }, tools);
    expect((unconfirmedForget?.result as { isError?: boolean }).isError).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('supports canonical_facts_get tool and sapiens://profile/personal MCP resource', async () => {
    const canonicalPayload = {
      scope: 'personal',
      groundingPolicy: 'strict_verbatim',
      facts: {
        'identity.full_name': { value: 'Gianluca', valueJson: {}, revision: 1, validFrom: '2026-12-03T00:00:00.000Z', alwaysInclude: true, verified: true },
      },
      items: [],
      missingKeys: ['identity.timezone'],
      timeSnapshot: '2026-12-03T00:00:00.000Z',
    };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(JSON.stringify(canonicalPayload), { status: 200 }),
    );
    const client = new SapiensApiClient({ baseUrl: 'http://127.0.0.1:8787', token: 'tok', fetcher });
    const tools = createMcpTools(client);

    const resourcesList = await handleMcpRequest({ jsonrpc: '2.0', id: 10, method: 'resources/list' }, tools, client);
    expect((resourcesList?.result as { resources: Array<{ uri: string }> }).resources[0]?.uri).toBe('sapiens://profile/personal');

    const resourceRead = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'resources/read',
      params: { uri: 'sapiens://profile/personal' },
    }, tools, client);
    const readText = (resourceRead?.result as { contents: Array<{ text: string }> }).contents[0]?.text;
    expect(readText).toContain('Gianluca');
    expect(readText).toContain('identity.timezone');

    const toolCall = await handleMcpRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'canonical_facts_get', arguments: { scope: 'personal', keys: ['identity.full_name', 'identity.timezone'] } },
    }, tools, client);
    expect((toolCall?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
