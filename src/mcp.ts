import { createInterface } from 'node:readline';
import { z } from 'zod';
import { SapiensClient, type SapiensClientOptions } from './client.js';
import { contextSchema, documentSearchSchema, idSchema, searchSchema } from './contracts.js';
import { memoryCorrectionSchema, memoryCreateRequestSchema } from './memory/types.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  schema: z.ZodType;
  execute: (args: unknown) => Promise<unknown>;
}

export interface SapiensApiClientOptions extends SapiensClientOptions {}

/** Thin HTTP client for the Sapiens v1 REST API used by the MCP server. */
export class SapiensApiClient extends SapiensClient {}

const getInputSchema = z.object({ id: idSchema }).strict();
const correctInputSchema = memoryCorrectionSchema.safeExtend({
  id: idSchema,
  expectedRevision: z.number().int().positive().max(2147483647),
});
const forgetInputSchema = z.object({
  id: idSchema,
  confirm: z.literal(true),
}).strict();

/** Creates the narrow MCP tool set backed by the Sapiens REST API. */
export function createMcpTools(client: SapiensApiClient): McpToolDefinition[] {
  return [
    {
      name: 'memory_search',
      description: 'Search confirmed, currently valid memories across authorized scopes.',
      schema: searchSchema,
      execute: (args) => {
        const parsed = searchSchema.parse(args);
        return client.request('POST', '/v1/memories/search', parsed, undefined, { readOnly: true });
      },
    },
    {
      name: 'memory_get',
      description: 'Fetch a single memory item by UUID.',
      schema: getInputSchema,
      execute: (args) => {
        const { id } = getInputSchema.parse(args);
        return client.request('GET', `/v1/memories/${encodeURIComponent(id)}`);
      },
    },
    {
      name: 'memory_propose',
      description: 'Propose a new memory item (remains in proposed status until confirmed).',
      schema: memoryCreateRequestSchema,
      execute: (args) => {
        const parsed = memoryCreateRequestSchema.parse(args);
        return client.request('POST', '/v1/memories', parsed);
      },
    },
    {
      name: 'memory_context',
      description: 'Retrieve purpose-scoped context items and source IDs for a task.',
      schema: contextSchema,
      execute: (args) => {
        const parsed = contextSchema.parse(args);
        return client.request('POST', '/v1/context', parsed, undefined, { readOnly: true });
      },
    },
    {
      name: 'memory_correct',
      description: 'Correct the exact observed memory revision, creating an immutable version. Read revision with memory_get first; on conflict ask for review instead of retrying with a new revision. Confirmed edits return to proposed.',
      schema: correctInputSchema,
      execute: (args) => {
        const { id, expectedRevision, ...correction } = correctInputSchema.parse(args);
        const parsedCorrection = memoryCorrectionSchema.parse(correction);
        return client.request('PATCH', `/v1/memories/${encodeURIComponent(id)}`, parsedCorrection, expectedRevision);
      },
    },
    {
      name: 'memory_forget',
      description: 'Permanently delete a memory item with audit trail (requires confirm=true and memory:delete grant).',
      schema: forgetInputSchema,
      execute: (args) => {
        const { id } = forgetInputSchema.parse(args);
        return client.request('DELETE', `/v1/memories/${encodeURIComponent(id)}`);
      },
    },
    {
      name: 'document_search',
      description: 'Search indexed document chunks with verifiable locators across authorized scopes.',
      schema: documentSearchSchema,
      execute: (args) => {
        const parsed = documentSearchSchema.parse(args);
        return client.request('POST', '/v1/documents/search', parsed, undefined, { readOnly: true });
      },
    },
    {
      name: 'document_forget',
      description: 'Delete a document and its chunks; schedule original cleanup and return its pending job ID (requires confirm=true and document:delete grant).',
      schema: forgetInputSchema,
      execute: (args) => {
        const { id } = forgetInputSchema.parse(args);
        return client.request('DELETE', `/v1/documents/${encodeURIComponent(id)}`);
      },
    },
  ];
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/** Handles a single MCP JSON-RPC 2.0 request and returns a response (or null for notifications). */
export async function handleMcpRequest(
  request: JsonRpcRequest,
  tools: McpToolDefinition[],
): Promise<Record<string, unknown> | null> {
  if (request.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: request.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }
  if (request.id === undefined) return null;

  if (request.method === 'ping') {
    return { jsonrpc: '2.0', id: request.id, result: {} };
  }

  if (request.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'sapiens-mcp', version: '0.1.0' },
      },
    };
  }

  if (request.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: request.id,
      result: {
        tools: tools.map((tool) => {
          const inputSchema = z.toJSONSchema(tool.schema, { target: 'openapi-3.0' }) as Record<string, unknown>;
          delete inputSchema.$schema;
          return {
            name: tool.name,
            description: tool.description,
            inputSchema,
          };
        }),
      },
    };
  }

  if (request.method === 'tools/call') {
    const params = request.params ?? {};
    const name = typeof params.name === 'string' ? params.name : '';
    const tool = tools.find((entry) => entry.name === name);
    if (!tool) {
      return {
        jsonrpc: '2.0',
        id: request.id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      };
    }
    try {
      const output = await tool.execute(params.arguments ?? {});
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        },
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'tool execution failed' }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id: request.id,
    error: { code: -32601, message: `Method not found: ${request.method}` },
  };
}

async function runStdioServer(): Promise<void> {
  const baseUrl = process.env.SAPIENS_URL || 'http://127.0.0.1:8787';
  const token = process.env.SAPIENS_TOKEN;
  if (!token) {
    process.stderr.write('SAPIENS_TOKEN is required to run sapiens-mcp.\n');
    process.exit(1);
  }
  const client = new SapiensApiClient({ baseUrl, token });
  const tools = createMcpTools(client);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const res = await handleMcpRequest(req, tools);
      if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
    }
  }
}

const isEntrypoint = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isEntrypoint) {
  await runStdioServer();
}
