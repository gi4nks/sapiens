#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { SapiensClient, SapiensClientError, type SapiensProposeInput } from './client.js';

export interface ClientCliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

type CliClient = Pick<SapiensClient, 'getMemory' | 'searchMemories' | 'getContext' | 'proposeMemory'>;

function parseFlags(args: string[]): { command: string; flags: Record<string, string> } {
  const [command, ...rest] = args;
  if (!command) throw new Error('usage');
  const flags: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (!flag?.startsWith('--') || flag.length < 3 || flags[flag.slice(2)] !== undefined) throw new Error('usage');
    const value = rest[index + 1];
    if (!value || value.startsWith('--')) throw new Error('usage');
    flags[flag.slice(2)] = value;
    index += 1;
  }
  return { command, flags };
}

function unknownCommandError(error: unknown): string {
  if (error instanceof SapiensClientError) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof z.ZodError) return 'validation_failed: input does not match the Sapiens contract; sensitive values were omitted.';
  if (error instanceof SyntaxError) return 'invalid_json_file: expected one JSON object.';
  return 'command_failed: inspect arguments and local file permissions; sensitive values were omitted.';
}

/** Runs the intentionally narrow owner/client CLI; dependencies are injectable for deterministic contract tests. */
export async function runSapiensClientCli(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: ClientCliIo = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) },
  suppliedClient?: CliClient,
): Promise<number> {
  let command: string;
  let flags: Record<string, string>;
  try { ({ command, flags } = parseFlags(args)); }
  catch { io.stderr('Usage: sapiens <search|context|get|propose> [--name value]\n'); return 2; }
  if (command === 'help' || command === '--help') {
    io.stdout('Sapiens CLI: search --query TEXT [--scope SCOPE] [--limit N]; context --query TEXT --scope SCOPE --purpose TEXT; get --id UUID; propose --file JSON --idempotency-key KEY.\n');
    return 0;
  }
  try {
    const token = env.SAPIENS_TOKEN;
    if (!suppliedClient && !token) throw new SapiensClientError('SAPIENS_TOKEN is required.', 'missing_token', null, 'not_applicable', false);
    const client = suppliedClient ?? new SapiensClient({ baseUrl: env.SAPIENS_URL || 'http://127.0.0.1:8787', token: token! });
    let result: unknown;
    if (command === 'search') {
      if (!flags.query || Object.keys(flags).some((flag) => !['query', 'scope', 'limit'].includes(flag))) throw new Error('usage');
      result = await client.searchMemories({ query: flags.query, ...(flags.scope ? { scope: flags.scope } : {}),
        ...(flags.limit ? { limit: Number(flags.limit) } : {}) });
    } else if (command === 'context') {
      if (!flags.query || !flags.scope || !flags.purpose || Object.keys(flags).some((flag) => !['query', 'scope', 'purpose', 'limit', 'token-budget'].includes(flag))) throw new Error('usage');
      result = await client.getContext({ query: flags.query, scope: flags.scope, purpose: flags.purpose,
        ...(flags.limit ? { limit: Number(flags.limit) } : {}),
        ...(flags['token-budget'] ? { tokenBudget: Number(flags['token-budget']) } : {}) });
    } else if (command === 'get') {
      if (!flags.id || Object.keys(flags).some((flag) => flag !== 'id')) throw new Error('usage');
      result = await client.getMemory(flags.id);
    } else if (command === 'propose') {
      if (!flags.file || !flags['idempotency-key'] || Object.keys(flags).some((flag) => !['file', 'idempotency-key'].includes(flag))) throw new Error('usage');
      if (!/^[\x21-\x7e]{8,200}$/.test(flags['idempotency-key'])) throw new Error('usage');
      const payload = JSON.parse(await readFile(flags.file, 'utf8')) as unknown;
      result = await client.proposeMemory(payload as SapiensProposeInput, { idempotencyKey: flags['idempotency-key'] });
    } else {
      io.stderr('unknown_command\n'); return 2;
    }
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    io.stderr(`${unknownCommandError(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runSapiensClientCli(process.argv.slice(2));
}
