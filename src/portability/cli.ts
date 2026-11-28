#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { open, readFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { memoryRecordSchema, scopeHorizonPolicySchema, type MemoryRecord } from '../memory/types.js';
import { REQUIRED_SCHEMA_VERSION } from '../migrations.js';
import { createImportManifest, importOperationKey, portableDocumentMetadataSchema, previewPortableImport, sealPortablePackage,
  validatePortablePackage, type PortableImportManifest, type PortableImportPlan, type PortablePackage } from './package.js';

type Io = { stdout: (value: string) => void; stderr: (value: string) => void };
type Fetcher = typeof fetch;
type Parsed = { command: string; flags: Record<string,string> };

function parseArgs(args: string[]): Parsed {
  const [command, ...rest] = args; if (!command) throw new Error('usage');
  const flags: Record<string,string> = {};
  for (let i=0;i<rest.length;i++) { const flag=rest[i]!; const value=rest[++i];
    if (!flag.startsWith('--') || !value || value.startsWith('--') || flags[flag.slice(2)] !== undefined) throw new Error('usage');
    flags[flag.slice(2)] = value;
  }
  return { command, flags };
}
function csv(value: string | undefined): string[] {
  if (!value) return [];
  const parts = value.split(',').map((item) => item.trim());
  if (parts.some((item) => !item || item.length > 240) || new Set(parts).size !== parts.length) throw new Error('invalid_scope_list');
  return parts;
}
function parseMapping(text: string): PortableImportPlan['mapping'] {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid_scope_mapping');
  const value = parsed as Record<string, unknown>;
  const object = (entry: unknown) => entry && typeof entry === 'object' && !Array.isArray(entry) && Object.values(entry).every((v) => typeof v === 'string')
    ? entry as Record<string,string> : null;
  const memoryScopes = object(value.memoryScopes); const documentScopes = object(value.documentScopes);
  if (!memoryScopes || !documentScopes || Object.keys(value).some((key) => !['memoryScopes','documentScopes'].includes(key))) throw new Error('invalid_scope_mapping');
  return { memoryScopes, documentScopes };
}

class Api {
  readonly base: URL;
  constructor(baseUrl: string, private readonly token: string, private readonly fetcher: Fetcher = fetch) { this.base = new URL(baseUrl); }
  private async response(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers); headers.set('authorization', `Bearer ${this.token}`);
    if (init.body && !(init.body instanceof Uint8Array) && !headers.has('content-type')) headers.set('content-type','application/json');
    try { return await this.fetcher(new URL(path, this.base), { ...init, headers, signal: AbortSignal.timeout(60_000) }); }
    catch { throw new Error('portable_transport_error'); }
  }
  async json<T>(method: string, path: string, body?: unknown, idempotencyKey?: string, expectedRevision?: number): Promise<T> {
    const headers = new Headers(); if (idempotencyKey) headers.set('idempotency-key', idempotencyKey);
    if (expectedRevision !== undefined) headers.set('if-match', `"revision-${expectedRevision}"`);
    const response = await this.response(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok && response.status !== 202) throw new Error(`portable_api_${response.status}`);
    if (response.status === 204) return { deleted: true } as T;
    try { return await response.json() as T; } catch { throw new Error('portable_invalid_api_response'); }
  }
  async binary(path: string): Promise<Buffer> {
    const response = await this.response(path);
    if (!response.ok) throw new Error(`portable_api_${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
  async upload(title: string, scope: string, mimeType: string, bytes: Buffer): Promise<{ document: { id: string }; jobId: string }> {
    const query = new URLSearchParams({ title, scope });
    const response = await this.response(`/v1/documents/upload?${query}`, { method: 'POST', headers: { 'content-type': mimeType }, body: new Uint8Array(bytes) });
    if (!response.ok) throw new Error(`portable_api_${response.status}`);
    return response.json() as Promise<{ document: { id: string }; jobId: string }>;
  }
}

async function writeNewPrivate(path: string, content: string): Promise<void> {
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
}
async function writeManifest(path: string, manifest: PortableImportManifest, initial = false): Promise<void> {
  const next = JSON.stringify(manifest, null, 2) + '\n';
  if (initial) return writeNewPrivate(path, next);
  const temporary = `${path}.tmp-${process.pid}`;
  await writeNewPrivate(temporary, next);
  await rename(temporary, path);
}
function stableSource(record: MemoryRecord): string { return `${record.scope}\u001f${record.source.type}\u001f${record.source.reference ?? ''}`; }
function hashBytes(value: Buffer): string { return createHash('sha256').update(value).digest('hex'); }

async function exportPackage(api: Api, flags: Record<string,string>): Promise<unknown> {
  const output = flags.output; const memoryScopes = csv(flags['memory-scopes']); const documentScopes = csv(flags['document-scopes']);
  if (!output || !memoryScopes.length && !documentScopes.length || Object.keys(flags).some((key) => !['output','memory-scopes','document-scopes','include-originals','include-policies'].includes(key))) throw new Error('usage');
  const includeOriginals = flags['include-originals'] === 'true'; const includePolicies = flags['include-policies'] === 'true';
  const memories: PortablePackage['memories'] = [];
  for (const scope of memoryScopes) {
    const exported = await api.json<{ items: unknown[] }>('GET', `/v1/export?${new URLSearchParams({ scope })}`);
    for (const raw of exported.items) {
      const record = memoryRecordSchema.parse(raw);
      const history = await api.json<{ items: unknown[] }>('GET', `/v1/memories/${encodeURIComponent(record.id)}/versions`);
      memories.push({ record, versions: history.items as PortablePackage['memories'][number]['versions'] });
    }
  }
  const documents: PortablePackage['documents'] = [];
  for (const scope of documentScopes) {
    let cursor = '';
    do {
      const query = new URLSearchParams({ scope, limit: '100', ...(cursor ? { cursor } : {}) });
      const page = await api.json<{ items: Array<Record<string,unknown>>; nextCursor: string | null }>('GET', `/v1/documents?${query}`);
      for (const document of page.items) {
        const generation = Number(document.generation);
        const version = await api.json<unknown>('GET', `/v1/documents/${encodeURIComponent(String(document.id))}/versions/${generation}`);
        let original: { base64:string; sha256:string; byteLength:number } | undefined;
        if (includeOriginals) {
          const bytes = await api.binary(`/v1/documents/${encodeURIComponent(String(document.id))}/original`);
          const sha256 = hashBytes(bytes);
          if (sha256 !== document.contentSha256) throw new Error('portable_original_integrity_failed');
          original = { base64: bytes.toString('base64'), sha256, byteLength: bytes.byteLength };
        }
        documents.push({ document: document as PortablePackage['documents'][number]['document'],
          versions: [version as PortablePackage['documents'][number]['versions'][number]], ...(original ? { original } : {}) });
      }
      cursor = page.nextCursor ?? '';
    } while (cursor);
  }
  const policies = includePolicies ? await Promise.all(memoryScopes.map(async (scope) => {
    const result = await api.json<{ scope:string; policies:unknown }>('GET', `/v1/memory-policies/${encodeURIComponent(scope)}`);
    return { scope: result.scope, policies: scopeHorizonPolicySchema.parse(result.policies) };
  })) : [];
  const pkg = sealPortablePackage({ format: 'sapiens-portable-v1', packageId: crypto.randomUUID(), createdAt: new Date().toISOString(),
    sourceSchemaVersion: REQUIRED_SCHEMA_VERSION, selection: { memoryScopes, documentScopes }, memories, documents, policies });
  const bytes = Buffer.from(JSON.stringify(pkg, null, 2) + '\n');
  if (bytes.byteLength > 100 * 1024 * 1024) throw new Error('portable_package_too_large');
  await writeNewPrivate(resolve(output), bytes.toString('utf8'));
  return { format: pkg.format, packageId: pkg.packageId, packageSha256: pkg.integrity.digest, bytes: bytes.byteLength,
    memories: memories.length, documents: documents.length, originalsIncluded: includeOriginals, policiesIncluded: policies.length, output: resolve(output) };
}

async function importPackage(api: Api, flags: Record<string,string>, apply: boolean): Promise<unknown> {
  const file = flags.file; const mappingFile = flags.mapping; const manifestPath = flags.manifest;
  const allowed = apply ? ['file','mapping','manifest','apply'] : ['file','mapping'];
  if (!file || !mappingFile || Object.keys(flags).some((key) => !allowed.includes(key)) || apply && !manifestPath) throw new Error('usage');
  const pkg = validatePortablePackage(JSON.parse(await readFile(file, 'utf8')));
  const mapping = parseMapping(await readFile(mappingFile, 'utf8'));
  const currentMemories: MemoryRecord[] = []; const currentDocuments: Array<PortablePackage['documents'][number]['document']> = [];
  for (const scope of new Set(Object.values(mapping.memoryScopes))) {
    const result = await api.json<{ items: unknown[] }>('GET', `/v1/export?${new URLSearchParams({ scope })}`);
    currentMemories.push(...result.items.map((item) => memoryRecordSchema.parse(item)));
  }
  for (const scope of new Set(Object.values(mapping.documentScopes))) {
    let cursor = '';
    do {
      const query = new URLSearchParams({ scope, limit: '100', ...(cursor ? { cursor } : {}) });
      const page = await api.json<{ items: Array<Record<string,unknown>>; nextCursor: string | null }>('GET', `/v1/documents?${query}`);
      currentDocuments.push(...page.items.map((item) => portableDocumentMetadataSchema.parse(item))); cursor = page.nextCursor ?? '';
    } while (cursor);
  }
  const plan = previewPortableImport(pkg, mapping, currentMemories, currentDocuments);
  if (!apply) return plan;
  if (plan.memories.some((item) => item.action === 'conflict' || item.action === 'unsupported')) throw new Error('portable_import_has_memory_conflicts_or_unsupported_items');
  const now = new Date().toISOString(); const manifestFile = resolve(manifestPath!);
  let manifest: PortableImportManifest; let initial = false;
  try {
    const existing = JSON.parse(await readFile(manifestFile, 'utf8')) as PortableImportManifest;
    if (existing.format !== 'sapiens-import-manifest-v1' || existing.packageId !== pkg.packageId || existing.packageSha256 !== pkg.integrity.digest ||
        JSON.stringify(existing.mapping) !== JSON.stringify(mapping)) throw new Error('portable_manifest_mismatch');
    manifest = existing;
  } catch (error) {
    if (error instanceof Error && error.message === 'portable_manifest_mismatch') throw error;
    manifest = createImportManifest(plan, now); initial = true;
  }
  if (initial) await writeManifest(manifestFile, manifest, true);
  const targetBySource = new Map(plan.memories.filter((item) => item.action === 'duplicate').map((item) => {
    const match = currentMemories.find((record) => stableSource(record) === `${item.targetScope}\u001f${pkg.memories.find((p) => p.record.id === item.sourceId)!.record.source.type}\u001f${pkg.memories.find((p) => p.record.id === item.sourceId)!.record.source.reference ?? ''}`);
    return [item.sourceId, match?.id ?? ''];
  }));
  const created: string[] = []; const documentsCreated: string[] = []; const skipped: string[] = [];
  for (const item of plan.memories) {
    if (item.action === 'duplicate') {
      const targetId = targetBySource.get(item.sourceId)!;
      if (!manifest.memories[item.sourceId]) { manifest.memories[item.sourceId] = { targetId, status: 'duplicate' }; manifest.updatedAt = now; await writeManifest(manifestFile, manifest); }
      skipped.push(item.sourceId); continue;
    }
    if (manifest.memories[item.sourceId]) continue;
    const portable = pkg.memories.find((entry) => entry.record.id === item.sourceId)!; const { record } = portable;
    const body = { content: record.content, kind: record.kind, horizon: record.horizon, topic: record.topic, confidence: record.confidence,
      scope: item.targetScope, ...(record.validFrom ? { validFrom: record.validFrom } : {}), ...(record.validUntil ? { validUntil: record.validUntil } : {}),
      source: { type: record.source.type, ...(record.source.reference ? { reference: record.source.reference } : {}), ...(record.source.capturedAt ? { capturedAt: record.source.capturedAt } : {}) } };
    let imported = await api.json<{ id?: string; status?: string; operationId?: string }>('POST', '/v1/memories', body, importOperationKey(pkg.packageId, item.sourceId));
    if (imported.status === 'pending' && imported.operationId) {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        const operation = await api.json<{ status:string; result:unknown }>('GET', `/v1/operations/${encodeURIComponent(imported.operationId)}`);
        if (operation.status === 'complete') { imported = operation.result as typeof imported; break; }
        if (operation.status === 'failed' || operation.status === 'partial') throw new Error('portable_memory_operation_incomplete');
      }
      if (!imported.id) throw new Error('portable_memory_operation_pending');
    }
    if (!imported.id) throw new Error('portable_import_missing_memory_id');
    await api.json('POST', `/v1/memories/${encodeURIComponent(imported.id)}/sources`, {
      type: 'import', sourceIdentity: `sapiens-portable:${pkg.packageId}:${record.id}`, sourceVersion: record.source.client,
      locator: { originalSourceType: record.source.type, originalSourceClient: record.source.client, originalSourceReference: record.source.reference ?? null,
        originalSourceCapturedAt: record.source.capturedAt ?? null, sourceMemoryId: record.id },
      ...(record.source.capturedAt ? { capturedAt: record.source.capturedAt } : {}),
    });
    for (const evidence of record.evidenceSources ?? []) {
      await api.json('POST', `/v1/memories/${encodeURIComponent(imported.id)}/sources`, {
        type: ['conversation','message','decision','document','user_input','import'].includes(evidence.type) ? evidence.type : 'import',
        sourceIdentity: evidence.sourceIdentity ?? evidence.id, ...(evidence.sourceVersion ? { sourceVersion: evidence.sourceVersion } : {}),
        locator: { ...evidence.locator, portableSourceId: evidence.id, portableDocumentId: evidence.documentId,
          portableDocumentGeneration: evidence.documentGeneration, portableDocumentChunkId: evidence.documentChunkId },
        ...(evidence.excerpt ? { excerpt: evidence.excerpt } : {}),
        ...(evidence.capturedAt ? { capturedAt: evidence.capturedAt } : {}),
      });
    }
    let resultStatus: 'created'|'confirmed' = 'created';
    if (record.status === 'confirmed') {
      const live = await api.json<{ id:string; revision:number; status:string }>('GET', `/v1/memories/${encodeURIComponent(imported.id)}`);
      if (live.status !== 'confirmed') {
        const confirmed = await api.json<{ status: string }>('POST', `/v1/memories/${encodeURIComponent(imported.id)}/confirm`, {}, undefined, live.revision);
        if (confirmed.status !== 'confirmed') throw new Error('portable_confirmation_not_applied');
      }
      resultStatus = 'confirmed';
    }
    manifest.memories[item.sourceId] = { targetId: imported.id, status: resultStatus }; manifest.updatedAt = new Date().toISOString();
    await writeManifest(manifestFile, manifest); created.push(imported.id);
  }
  for (const item of plan.documents) {
    if (item.action === 'duplicate') {
      if (!manifest.documents[item.sourceId]) {
        const sourceDocument = pkg.documents.find((entry) => entry.document.id === item.sourceId)!;
        const target = currentDocuments.find((document) => document.scope === item.targetScope && document.contentSha256 === sourceDocument.document.contentSha256);
        if (target) { manifest.documents[item.sourceId] = { targetId: target.id, status: 'duplicate' }; manifest.updatedAt = new Date().toISOString(); await writeManifest(manifestFile, manifest); }
      }
      skipped.push(item.sourceId); continue;
    }
    if (item.action !== 'restore') continue;
    if (manifest.documents[item.sourceId]) continue;
    const document = pkg.documents.find((entry) => entry.document.id === item.sourceId)!;
    const bytes = Buffer.from(document.original!.base64, 'base64');
    const uploaded = await api.upload(document.document.title, item.targetScope, document.document.mimeType, bytes);
    manifest.documents[item.sourceId] = { targetId: uploaded.document.id, status: 'restored' }; manifest.updatedAt = new Date().toISOString();
    await writeManifest(manifestFile, manifest); documentsCreated.push(uploaded.document.id);
  }
  for (const policy of plan.policies) {
    if (policy.action !== 'apply' || manifest.policies[policy.sourceScope]) continue;
    const source = pkg.policies.find((entry) => entry.scope === policy.sourceScope)!;
    await api.json('PUT', `/v1/memory-policies/${encodeURIComponent(policy.targetScope)}`, source.policies);
    manifest.policies[policy.sourceScope] = { status: 'applied' }; manifest.updatedAt = new Date().toISOString(); await writeManifest(manifestFile, manifest);
  }
  return { status: 'complete', packageId: pkg.packageId, created, documentsCreated, skipped, unsupportedDocuments: plan.documents.filter((item) => item.action === 'unsupported'), manifest: manifestFile };
}

export async function runPortableCli(args: string[], env: NodeJS.ProcessEnv = process.env,
  io: Io = { stdout: (value) => process.stdout.write(value), stderr: (value) => process.stderr.write(value) }, fetcher: Fetcher = fetch): Promise<number> {
  try {
    const { command, flags } = parseArgs(args);
    if (command === 'help') { io.stdout('sapiens-portable export --memory-scopes a,b --document-scopes c,d --output package.json [--include-originals true] [--include-policies true]\nsapiens-portable preview --file package.json --mapping scopes.json\nsapiens-portable import --file package.json --mapping scopes.json --manifest operation.json --apply true\n'); return 0; }
    const token = env.SAPIENS_TOKEN; if (!token) throw new Error('missing_token');
    const api = new Api(env.SAPIENS_URL || 'http://127.0.0.1:8787', token, fetcher);
    const result = command === 'export' ? await exportPackage(api, flags) : command === 'preview' ? await importPackage(api, flags, false)
      : command === 'import' && flags.apply === 'true' ? await importPackage(api, flags, true) : (() => { throw new Error('usage'); })();
    io.stdout(`${JSON.stringify(result, null, 2)}\n`); return 0;
  } catch (error) {
    const message = error instanceof Error && /^[a-z0-9_:-]+$/.test(error.message) ? error.message : 'portable_operation_failed';
    io.stderr(`${message}\n`); return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void runPortableCli(process.argv.slice(2));
