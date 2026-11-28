import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { memoryRecordSchema, scopeHorizonPolicySchema } from '../memory/types.js';

export const PORTABLE_FORMAT = 'sapiens-portable-v1' as const;
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const versionSchema = z.object({ id: z.number().int().positive(), memoryId: z.string().uuid(), revision: z.number().int().positive().nullable(),
  snapshot: z.record(z.string(), z.unknown()).nullable(), content: z.string(), changedBy: z.string(), changeReason: z.string().nullable(), createdAt: z.string().datetime() }).strict();
export const portableDocumentMetadataSchema = z.object({ id: z.string().uuid(), title: z.string(), mimeType: z.string(), contentSha256: sha256Schema, scope: z.string(),
  status: z.string(), createdAt: z.string().datetime(), generation: z.number().int().positive(), originalByteLength: z.number().int().nonnegative().optional(),
  extractionErrorCode: z.string().nullable().optional(), parserId: z.string().nullable().optional(), ocrStatus: z.string().nullable().optional(),
  lexicalChunkCount: z.number().int().nonnegative(), embeddedChunkCount: z.number().int().nonnegative() }).strict();
export const portableDocumentVersionSchema = z.object({ documentId: z.string().uuid(), generation: z.number().int().positive(), status: z.enum(['available','tombstone','unavailable']),
  contentSha256: sha256Schema.optional(), parserId: z.string().optional(), ocrStatus: z.string().optional(),
  chunks: z.array(z.object({ chunkId: z.string().uuid(), ordinal: z.number().int().nonnegative(), textContent: z.string(), locator: z.record(z.string(), z.unknown()), contentSha256: sha256Schema }).strict()).optional() }).strict();
const portableItemSchema = z.object({ record: memoryRecordSchema, versions: z.array(versionSchema) }).strict();
const originalSchema = z.object({ base64: z.string(), sha256: sha256Schema, byteLength: z.number().int().nonnegative() }).strict();
export const portableDocumentSchema = z.object({ document: portableDocumentMetadataSchema, versions: z.array(portableDocumentVersionSchema), original: originalSchema.optional() }).strict();
const portablePolicySchema = z.object({ scope: z.string().min(1).max(240), policies: scopeHorizonPolicySchema }).strict();
const unsignedPackageSchema = z.object({
  format: z.literal(PORTABLE_FORMAT), packageId: z.string().uuid(), createdAt: z.string().datetime(),
  sourceSchemaVersion: z.string().min(1).max(100),
  selection: z.object({ memoryScopes: z.array(z.string().min(1).max(240)), documentScopes: z.array(z.string().min(1).max(240)) }).strict(),
  memories: z.array(portableItemSchema).max(10000), documents: z.array(portableDocumentSchema).max(1000), policies: z.array(portablePolicySchema).max(100),
}).strict();
export const portablePackageSchema = unsignedPackageSchema.extend({ integrity: z.object({ algorithm: z.literal('sha256-canonical-json-v1'), digest: sha256Schema }).strict() }).strict();
export type PortablePackage = z.infer<typeof portablePackageSchema>;
export type UnsignedPortablePackage = z.infer<typeof unsignedPackageSchema>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a],[b]) => a.localeCompare(b));
    return `{${entries.map(([key,item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export const canonicalSha256 = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

export function sealPortablePackage(input: UnsignedPortablePackage): PortablePackage {
  const parsed = unsignedPackageSchema.parse(input);
  return portablePackageSchema.parse({ ...parsed, integrity: { algorithm: 'sha256-canonical-json-v1', digest: canonicalSha256(parsed) } });
}

export function validatePortablePackage(input: unknown): PortablePackage {
  const parsed = portablePackageSchema.safeParse(input);
  if (!parsed.success) {
    const format = input && typeof input === 'object' ? (input as Record<string, unknown>).format : undefined;
    if (format !== PORTABLE_FORMAT) throw new Error('unsupported_portable_format');
    throw new Error('invalid_portable_package');
  }
  const { integrity, ...unsigned } = parsed.data;
  if (canonicalSha256(unsigned) !== integrity.digest) throw new Error('portable_integrity_failed');
  for (const document of parsed.data.documents) {
    if (!document.original) continue;
    const bytes = Buffer.from(document.original.base64, 'base64');
    if (bytes.byteLength !== document.original.byteLength || createHash('sha256').update(bytes).digest('hex') !== document.original.sha256 ||
        document.original.sha256 !== document.document.contentSha256) throw new Error('portable_original_integrity_failed');
  }
  return parsed.data;
}

export interface PortableImportPlan {
  packageId: string;
  packageSha256: string;
  mapping: { memoryScopes: Record<string,string>; documentScopes: Record<string,string> };
  memories: Array<{ sourceId: string; sourceScope: string; targetScope: string; action: 'create'|'duplicate'|'conflict'|'unsupported'; reason?: string }>;
  documents: Array<{ sourceId: string; sourceScope: string; targetScope: string; action: 'restore'|'duplicate'|'conflict'|'unsupported'; reason?: string }>;
  policies: Array<{ sourceScope: string; targetScope: string; action: 'apply'|'unsupported'; reason?: string }>;
  writes: 0;
}

/** Pure preview logic. Callers fetch the selected target scopes first; this function performs no I/O or writes. */
export function previewPortableImport(pkg: PortablePackage, mapping: PortableImportPlan['mapping'], currentMemories: Array<z.infer<typeof memoryRecordSchema>>,
  currentDocuments: Array<z.infer<typeof portableDocumentMetadataSchema>> = []): PortableImportPlan {
  const validateMap = (sources: string[], map: Record<string,string>) => {
    if (Object.keys(map).some((key) => !sources.includes(key)) || sources.some((scope) => !map[scope]?.trim() || map[scope]!.length > 240)) throw new Error('portable_scope_mapping_incomplete');
  };
  validateMap(pkg.selection.memoryScopes, mapping.memoryScopes); validateMap(pkg.selection.documentScopes, mapping.documentScopes);
  const stableSource = (record: z.infer<typeof memoryRecordSchema>) => record.source.reference
    ? `${record.scope}\u001f${record.source.type}\u001f${record.source.reference}` : null;
  const memoryPlan = pkg.memories.map(({ record }) => {
    const targetScope = mapping.memoryScopes[record.scope]!;
    if (!['proposed','confirmed'].includes(record.status)) return { sourceId: record.id, sourceScope: record.scope, targetScope, action: 'unsupported' as const, reason: `status_${record.status}` };
    const candidate = stableSource(record) ? currentMemories.find((item) => stableSource(item) === `${targetScope}\u001f${record.source.type}\u001f${record.source.reference}`) : undefined;
    if (!candidate) return { sourceId: record.id, sourceScope: record.scope, targetScope, action: 'create' as const };
    const same = candidate.content === record.content && candidate.kind === record.kind && candidate.horizon === record.horizon && candidate.topic === record.topic &&
      candidate.confidence === record.confidence && candidate.status === record.status && candidate.validFrom === record.validFrom && candidate.validUntil === record.validUntil;
    return { sourceId: record.id, sourceScope: record.scope, targetScope, action: same ? 'duplicate' as const : 'conflict' as const,
      ...(!same ? { reason: 'same_source_identity_different_record' } : {}) };
  });
  const documentPlan = pkg.documents.map(({ document, original }) => {
    const targetScope = mapping.documentScopes[document.scope]!;
    const candidate = currentDocuments.find((item) => item.scope === targetScope && item.contentSha256 === document.contentSha256);
    if (candidate) return { sourceId: document.id, sourceScope: document.scope, targetScope, action: 'duplicate' as const };
    if (!original) return { sourceId: document.id, sourceScope: document.scope, targetScope, action: 'unsupported' as const, reason: 'original_not_included' };
    return { sourceId: document.id, sourceScope: document.scope, targetScope, action: 'restore' as const };
  });
  const policies = pkg.policies.map(({ scope }) => ({ sourceScope: scope, targetScope: mapping.memoryScopes[scope]!, action: 'apply' as const }));
  return { packageId: pkg.packageId, packageSha256: pkg.integrity.digest, mapping, memories: memoryPlan, documents: documentPlan, policies, writes: 0 };
}

export interface PortableImportManifest {
  format: 'sapiens-import-manifest-v1';
  packageId: string;
  packageSha256: string;
  mapping: PortableImportPlan['mapping'];
  startedAt: string;
  updatedAt: string;
  memories: Record<string,{ targetId: string; status: 'created'|'confirmed'|'duplicate' }>;
  documents: Record<string,{ targetId: string; status: 'restored'|'duplicate' }>;
  policies: Record<string,{ status: 'applied' }>;
}

export function createImportManifest(plan: PortableImportPlan, now = new Date().toISOString()): PortableImportManifest {
  return { format: 'sapiens-import-manifest-v1', packageId: plan.packageId, packageSha256: plan.packageSha256, mapping: plan.mapping,
    startedAt: now, updatedAt: now, memories: {}, documents: {}, policies: {} };
}

export function importOperationKey(packageId: string, itemId: string): string {
  return `portable-${packageId}-${itemId}`;
}

export function newPortablePackageId(): string { return randomUUID(); }
