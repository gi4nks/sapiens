import { z } from 'zod';

export const memoryHorizonSchema = z.enum(['short', 'medium', 'long']);
export const memoryKindSchema = z.enum(['fact', 'preference', 'episode', 'goal', 'procedure', 'hypothesis']);
export const memoryStatusSchema = z.enum(['proposed', 'confirmed', 'rejected', 'superseded', 'expired']);

const secretPattern = /(-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bBearer\s+\S+|\b(?:sk|ghp|gho|github_pat|AIza)[-_][A-Za-z0-9_-]{16,})/i;
function highEntropyToken(value: string): boolean {
  const candidates = value.match(/[A-Za-z0-9_+/=-]{40,}/g) ?? [];
  return candidates.some((token) => {
    const frequencies = new Map<string, number>();
    for (const char of token) frequencies.set(char, (frequencies.get(char) ?? 0) + 1);
    const entropy = [...frequencies.values()].reduce((sum, count) => {
      const probability = count / token.length;
      return sum - probability * Math.log2(probability);
    }, 0);
    const classes = Number(/[a-z]/.test(token)) + Number(/[A-Z]/.test(token)) + Number(/[0-9]/.test(token)) + Number(/[_+/=-]/.test(token));
    return entropy >= 4.5 && classes >= 3;
  });
}
export const containsCredential = (value: string) => secretPattern.test(value) || highEntropyToken(value);

function hasValidTemporalWindow(value: { validFrom?: string | undefined; validUntil?: string | undefined }): boolean {
  if (!value.validUntil) return true;
  return Date.parse(value.validUntil) > Date.parse(value.validFrom ?? new Date().toISOString());
}

const memoryProposalBaseSchema = z.object({
  content: z.string().trim().min(3).max(4000).refine((value) => !containsCredential(value), 'content appears to contain a credential'),
  kind: memoryKindSchema,
  horizon: memoryHorizonSchema,
  scope: z.string().trim().min(1).max(240).default('personal'),
  topic: z.string().trim().min(1).max(120).refine((value) => !containsCredential(value), 'topic appears to contain a credential'),
  confidence: z.number().min(0).max(1).default(0.5),
  validFrom: z.string().datetime().optional(),
  validUntil: z.string().datetime().optional(),
  source: z.object({
    type: z.enum(['conversation', 'document', 'user_input', 'import']),
    client: z.string().trim().min(1).max(80),
    reference: z.string().trim().max(500).refine((value) => !containsCredential(value), 'reference appears to contain a credential').optional(),
    capturedAt: z.string().datetime().optional(),
  }).strict(),
}).strict();

export const memoryProposalSchema = memoryProposalBaseSchema.refine(
  hasValidTemporalWindow,
  'validUntil must be after validFrom',
);

export const memoryCreateRequestSchema = memoryProposalBaseSchema.extend({
  source: memoryProposalBaseSchema.shape.source.omit({ client: true }).strict(),
}).strict().refine(
  hasValidTemporalWindow,
  'validUntil must be after validFrom',
);

export const memoryCorrectionSchema = z.object({
  content: z.string().trim().min(3).max(4000).refine((value) => !containsCredential(value)).optional(),
  horizon: memoryHorizonSchema.optional(),
  topic: z.string().trim().min(1).max(120).refine((value) => !containsCredential(value), 'topic appears to contain a credential').optional(),
  confidence: z.number().min(0).max(1).optional(),
  validUntil: z.string().datetime().nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0);

export type MemoryHorizon = z.infer<typeof memoryHorizonSchema>;
export type MemoryKind = z.infer<typeof memoryKindSchema>;
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;
export const memorySuppressionKindSchema = z.enum(['content','topic','source']);
export const memorySuppressionWriteSchema = z.object({
  scope: z.string().trim().min(1).max(240),
  kind: memorySuppressionKindSchema,
  value: z.string().trim().min(1).max(4000).refine((value) => !containsCredential(value), 'value appears to contain a credential'),
}).strict().superRefine((value, ctx) => {
  if ((value.kind === 'topic' && value.value.length > 120) || (value.kind === 'source' && value.value.length > 500)) {
    ctx.addIssue({ code: 'custom', message: 'suppression target exceeds its kind limit' });
  }
});
export type MemorySuppressionKind = z.infer<typeof memorySuppressionKindSchema>;
export type MemorySuppressionWrite = z.infer<typeof memorySuppressionWriteSchema>;
export interface MemorySuppressionRule {
  id: string;
  scope: string;
  kind: MemorySuppressionKind;
  active: boolean;
  createdAt: string;
  revokedAt: string | null;
}
export const knowledgePackWriteSchema = z.object({
  kind: z.enum(['book','project']),
  externalId: z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
  label: z.string().trim().min(1).max(200).refine((value) => !containsCredential(value)),
  memoryScopes: z.array(z.string().trim().min(1).max(240)).min(1).max(8),
  documentScopes: z.array(z.string().trim().min(1).max(240)).min(1).max(8),
  maxContextBytes: z.number().int().min(128).max(32000),
  memoryLimit: z.number().int().min(1).max(50),
  documentLimit: z.number().int().min(1).max(20),
  fallback: z.enum(['none','recent']).default('none'),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.memoryScopes).size !== value.memoryScopes.length || new Set(value.documentScopes).size !== value.documentScopes.length) {
    ctx.addIssue({ code: 'custom', message: 'knowledge pack scopes must be unique' });
  }
});
export type KnowledgePackWrite = z.infer<typeof knowledgePackWriteSchema>;

export const canonicalFactKeySchema = z.string().trim().min(2).max(120).regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/);
export const canonicalFactWriteSchema = z.object({
  scope: z.string().trim().min(1).max(240).default('personal'),
  valueText: z.string().trim().min(1).max(2000).refine((v) => !containsCredential(v), 'valueText appears to contain a credential'),
  valueJson: z.record(z.string(), z.unknown()).default({}),
  alwaysInclude: z.boolean().default(true),
  sourceMemoryId: z.string().uuid().optional(),
}).strict();
export const canonicalFactRecordSchema = z.object({
  id: z.string().uuid(),
  scope: z.string(),
  factKey: canonicalFactKeySchema,
  valueText: z.string(),
  valueJson: z.record(z.string(), z.unknown()),
  status: memoryStatusSchema,
  revision: z.number().int().positive(),
  alwaysInclude: z.boolean(),
  validFrom: z.string().datetime(),
  validUntil: z.string().datetime().nullable().optional(),
  sourceMemoryId: z.string().uuid().nullable().optional(),
  updatedBy: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();
export type CanonicalFactWrite = z.infer<typeof canonicalFactWriteSchema>;
export type CanonicalFactRecord = z.infer<typeof canonicalFactRecordSchema>;
export interface KnowledgePackDefinition extends KnowledgePackWrite {
  id: string;
  version: number;
  updatedBy: string;
  updatedAt: string;
}
export type MemoryProposal = z.infer<typeof memoryProposalSchema>;
export type MemoryCreateRequest = z.infer<typeof memoryCreateRequestSchema>;
export type MemoryCorrection = z.infer<typeof memoryCorrectionSchema>;

export const horizonPolicySchema = z.object({
  validityDays: z.number().int().min(1).max(36500).nullable(),
  reviewDays: z.number().int().min(1).max(36500).nullable(),
}).strict();
export const scopeHorizonPolicySchema = z.object({
  short: horizonPolicySchema,
  medium: horizonPolicySchema,
  long: horizonPolicySchema,
}).strict();
export type ScopeHorizonPolicy = z.infer<typeof scopeHorizonPolicySchema>;

/** Internal migration compatibility: omission is temporary until clients send
 * their observed revision. Never fetch a new revision to retry an approval. */
export interface MemoryMutationOptions {
  expectedRevision?: number;
  ownerDirect?: boolean;
  feedback?: { label: 'incorrect' | 'outdated' | 'duplicate' | 'wrong_scope' | 'other'; note?: string };
}

export const rejectionFeedbackSchema = z.object({
  label: z.enum(['incorrect','outdated','duplicate','wrong_scope','other']),
  note: z.string().trim().max(500).optional(),
}).strict();
export const retrievalFeedbackSchema = z.object({
  scope: z.string().trim().min(1).max(240),
  label: z.enum(['irrelevant','missing','outdated','wrong_scope','other']),
  memoryId: z.string().uuid().optional(),
  queryFingerprint: z.string().regex(/^[a-f0-9]{64}$/i),
  note: z.string().trim().max(500).optional(),
}).strict();
export const memoryReviewActionSchema = z.object({
  action: z.enum(['reconfirm','postpone','disable']),
  reviewDueAt: z.string().datetime().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.action === 'postpone' && !value.reviewDueAt) ctx.addIssue({ code: 'custom', message: 'postpone requires reviewDueAt' });
  if (value.action !== 'postpone' && value.reviewDueAt !== undefined) ctx.addIssue({ code: 'custom', message: 'reviewDueAt is only valid for postpone' });
});
export interface MemoryFeedbackRecord {
  id: string;
  scope: string;
  client: string;
  kind: 'rejection' | 'retrieval';
  label: string;
  memoryId: string | null;
  note: string | null;
  queryFingerprint: string | null;
  createdAt: string;
  retentionUntil: string;
}

export class MemoryRevisionConflict extends Error {
  constructor() { super('memory_revision_conflict'); }
}

export class MemoryPermissionDenied extends Error {
  constructor(reason: 'confirmed_edit_forbidden') { super(reason); }
}

export const inferencePolicyWriteSchema = z.object({ inferenceAllowed: z.boolean() }).strict();
export interface InferenceScopePolicy {
  scope: string;
  inferenceAllowed: boolean;
  configured: boolean;
  version: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface ClientOperation {
  id: string;
  client: string;
  operation: string;
  scope: string;
  payloadSha256: string;
  status: 'pending' | 'complete' | 'partial' | 'failed';
  result: unknown;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface ClientOperationStart { operation: ClientOperation; created: boolean; conflict: boolean }

export interface SchemaStatus {
  ready: boolean;
  requiredVersion: string;
  latestApplied: string | null;
  missing: string[];
}

export const memoryRecordSchema = memoryProposalBaseSchema.extend({
  id: z.string().uuid(),
  revision: z.number().int().positive().default(1),
  status: memoryStatusSchema,
  validFrom: z.string().datetime(),
  reviewDueAt: z.string().datetime().optional(),
  createdAt: z.string().datetime(),
  evidenceSources: z.array(z.object({
    id: z.string().uuid(), type: z.string(), client: z.string(), sourceIdentity: z.string().nullable(),
    sourceVersion: z.string().nullable(), locator: z.record(z.string(), z.unknown()), excerpt: z.string().nullable(),
    excerptSha256: z.string().nullable(), capturedAt: z.string().nullable(), documentId: z.string().uuid().nullable(),
    documentGeneration: z.number().int().positive().nullable(), documentChunkId: z.string().uuid().nullable(),
  }).strict()).optional(),
});

export type MemoryRecord = z.infer<typeof memoryRecordSchema>;

export const evidenceSourceRequestSchema = z.object({
  type: z.enum(['conversation','message','decision','document','user_input','import']),
  sourceIdentity: z.string().trim().max(500).optional(),
  sourceVersion: z.string().trim().max(240).optional(),
  locator: z.record(z.string(), z.unknown()).default({}),
  excerpt: z.string().trim().max(2000).optional(),
  capturedAt: z.string().datetime().optional(),
  documentId: z.string().uuid().optional(),
  documentGeneration: z.number().int().positive().optional(),
  documentChunkId: z.string().uuid().optional(),
}).strict().superRefine((value, ctx) => {
  const hasDocumentRef = value.documentId !== undefined || value.documentGeneration !== undefined || value.documentChunkId !== undefined;
  if (hasDocumentRef && (value.type !== 'document' || !value.documentId || !value.documentGeneration || !value.documentChunkId)) {
    ctx.addIssue({ code: 'custom', message: 'document evidence requires all exact document version and chunk identifiers' });
  }
});
export type EvidenceSourceRequest = z.infer<typeof evidenceSourceRequestSchema>;
export const memoryConflictOpenSchema = z.object({
  memoryIds: z.array(z.string().uuid()).min(2).max(20),
  note: z.string().trim().min(1).max(500),
}).strict().refine((value) => new Set(value.memoryIds).size === value.memoryIds.length, 'memoryIds must be unique');
export const memoryConflictResolveSchema = z.object({
  selectedMemoryId: z.string().uuid(),
  validFrom: z.string().datetime(),
  validUntil: z.string().datetime().nullable().optional(),
  note: z.string().trim().min(1).max(500),
}).strict().refine((value) => !value.validUntil || Date.parse(value.validUntil) > Date.parse(value.validFrom), 'invalid temporal window');
export interface MemoryConflictRecord {
  id: string;
  scope: string;
  status: 'unresolved' | 'resolved';
  memoryIds: string[];
  selectedMemoryId: string | null;
  note: string | null;
  selectedValidFrom: string | null;
  selectedValidUntil: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface MemoryListFilter {
  scope?: string | undefined;
  status?: MemoryStatus | undefined;
  horizon?: MemoryHorizon | undefined;
  kind?: MemoryKind | undefined;
  topic?: string | undefined;
  q?: string | undefined;
  review?: 'overdue' | 'upcoming' | undefined;
  limit: number;
  offset: number;
}

export interface MemoryListResult {
  items: MemoryRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface MemoryStats {
  total: number;
  byStatus: Record<MemoryStatus, number>;
  byHorizon: Record<MemoryHorizon, number>;
  byKind: Record<MemoryKind, number>;
  byScope: Array<{ scope: string; count: number }>;
  topTopics: Array<{ topic: string; count: number }>;
  topClients: Array<{ client: string; count: number }>;
  expiredCount: number;
  expiringSoonCount: number;
  reviewDueCount: number;
  reviewUpcomingCount: number;
  unresolvedConflictCount: number;
  missingEvidenceCount: number;
  lastUpdatedAt: string | null;
}

export interface MemoryVersion {
  revision?: number | null;
  snapshot?: Record<string, unknown> | null;
  id: number;
  memoryId: string;
  content: string;
  changedBy: string;
  changeReason: string | null;
  createdAt: string;
}

export interface SearchEmbedding {
  profileId: string;
  vector: number[];
  modelFingerprint?: string;
  minSimilarity?: number;
}

export interface DocumentRecord {
  id: string;
  title: string;
  mimeType: string;
  contentSha256: string;
  blobKey: string;
  scope: string;
  status: string;
  createdAt: string;
  generation?: number;
  originalByteLength?: number;
  extractionErrorCode?: string | null;
  parserId?: string | null;
  ocrStatus?: 'not_used' | 'complete' | 'low_confidence' | 'unavailable' | null;
  lexicalChunkCount?: number;
  embeddedChunkCount?: number;
}

export interface DocumentListCursor { createdAt: string; id: string }
export interface DocumentListPage { items: DocumentRecord[]; nextCursor: string | null }

export interface DeletionReceipt {
  id: string;
  cursor: string;
  targetKind: 'memory' | 'document';
  targetId: string;
  scope: string;
  currentStore: 'complete' | 'pending';
  original: 'not_applicable' | 'pending' | 'removed' | 'shared';
  backup: 'not_applicable' | 'retained_until_expiry';
  requestedAt: string;
  completedAt: string | null;
  alreadyDeleted?: boolean;
}

export type ChangeKind = 'memory' | 'document';
export interface ScopeChangeEvent {
  scope: string;
  kind: ChangeKind;
  sequence: number;
  cursor: string;
  targetId: string;
  action: 'upsert' | 'delete';
  revision: number;
  changedAt: string;
}
export type ScopeChangePage =
  | { resyncRequired: true; reason: 'initial_sync' | 'cursor_expired'; snapshotCursor: string }
  | { resyncRequired: false; items: ScopeChangeEvent[]; nextCursor: string };

export interface DocumentDeletionResult {
  receipt: DeletionReceipt;
  /** Internal diagnostics for tests/worker reconciliation; never exposed by DELETE. */
  deleted: boolean;
  blobKey?: string;
  blobRetained?: boolean;
  cleanupJobId?: string;
}

export interface JobFence {
  jobId: string;
  leaseToken: string;
}

export interface DocumentFence {
  generation: number;
  parserId?: string;
  ocrStatus?: 'not_used' | 'complete' | 'low_confidence' | 'unavailable';
  job?: JobFence;
}

export interface DocumentRegistration {
  title: string;
  mimeType: string;
  contentSha256: string;
  blobKey: string;
  scope: string;
  actorClient: string;
  originalByteLength?: number;
}

export interface DocumentChunkHit {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  scope: string;
  ordinal: number;
  generation: number;
  contentSha256: string;
  textContent: string;
  locator: Record<string, unknown>;
}

export interface DocumentVersionCitation {
  documentId: string;
  generation: number;
  status: 'available' | 'tombstone' | 'unavailable';
  contentSha256?: string;
  parserId?: string;
  ocrStatus?: 'not_used' | 'complete' | 'low_confidence' | 'unavailable';
  chunks?: Array<{ chunkId: string; ordinal: number; textContent: string; locator: Record<string, unknown>; contentSha256: string }>;
}

export interface JobRecord {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'running' | 'complete' | 'failed' | 'cancelled';
  attempts: number;
  leaseToken?: string;
  leaseUntil?: string;
}

export type DocumentJobState = 'pending' | 'running' | 'retrying' | 'failed' | 'complete' | 'cancelled';
export type DocumentJobStage = 'queued' | 'starting' | 'reading_original' | 'extracting' | 'chunking' | 'embedding' | 'publishing' | 'retry_wait' | 'complete' | 'failed' | 'cancelled';
export interface DocumentJobStatus {
  id: string;
  kind: 'document_ingest';
  status: DocumentJobState;
  stage: DocumentJobStage;
  progressPercent: number;
  attempts: number;
  maxAttempts: number;
  generation: number;
  lastErrorCode: string | null;
  availableAt: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  nextAction: 'wait' | 'retry' | 'none';
}
export type DocumentJobActionResult =
  | { outcome: 'queued' | 'cancelled' | 'already_committed' | 'already_cancelled' | 'already_complete' | 'not_retryable' | 'stale_generation'; job: DocumentJobStatus };

export interface MemoryRepository {
  authenticate(token: string): Promise<ConnectorIdentity | null>;
  getSchemaStatus?(): Promise<SchemaStatus>;
  propose(input: MemoryProposal): Promise<MemoryRecord>;
  addMemorySuppression?(input: MemorySuppressionWrite, actorClient: string): Promise<MemorySuppressionRule>;
  listMemorySuppressions?(scope: string): Promise<MemorySuppressionRule[]>;
  revokeMemorySuppression?(id: string, scope: string, actorClient: string): Promise<MemorySuppressionRule | null>;
  checkMemorySuppression?(input: MemoryProposal): Promise<MemorySuppressionKind | null>;
  upsertKnowledgePack?(input: KnowledgePackWrite, actorClient: string): Promise<KnowledgePackDefinition>;
  getKnowledgePack?(id: string): Promise<KnowledgePackDefinition | null>;
  deleteKnowledgePack?(id: string, actorClient: string): Promise<boolean>;
  listCanonicalFacts?(scope: string, options?: { keys?: string[]; alwaysIncludeOnly?: boolean }): Promise<CanonicalFactRecord[]>;
  upsertCanonicalFact?(factKey: string, input: CanonicalFactWrite, actorClient: string): Promise<CanonicalFactRecord>;
  deleteCanonicalFact?(scope: string, factKey: string, actorClient: string): Promise<boolean>;
  get(id: string, scopes: string[]): Promise<MemoryRecord | null>;
  versions(id: string, scopes: string[]): Promise<MemoryVersion[] | null>;
  list(filter: MemoryListFilter, scopes: string[]): Promise<MemoryListResult>;
  stats(scopes: string[]): Promise<MemoryStats>;
  search(query: string, limit: number, scopes: string[], embedding?: SearchEmbedding): Promise<MemoryRecord[]>;
  addEvidenceSource?(id: string, scopes: string[], source: EvidenceSourceRequest, actorClient: string): Promise<string | null>;
  openMemoryConflict?(memoryIds: string[], scopes: string[], actorClient: string, note: string): Promise<string | null>;
  listMemoryConflicts?(scopes: string[], status?: 'unresolved' | 'resolved'): Promise<MemoryConflictRecord[]>;
  resolveMemoryConflict?(groupId: string, selectedMemoryId: string, scopes: string[], actorClient: string, note: string, validFrom: string, validUntil: string | null): Promise<boolean>;
  recordRetrievalFeedback?(input: z.infer<typeof retrievalFeedbackSchema>, scopes: string[], actorClient: string): Promise<string | null>;
  listFeedback?(scopes: string[], limit: number): Promise<MemoryFeedbackRecord[]>;
  updateMemoryReview?(id: string, action: 'reconfirm' | 'postpone' | 'disable', reviewDueAt: string | undefined, actorClient: string, scopes: string[], options: MemoryMutationOptions): Promise<MemoryRecord | null>;
  isInferenceAllowed?(scope: string): Promise<boolean>;
  getInferencePolicy?(scope: string): Promise<InferenceScopePolicy>;
  setInferencePolicy?(scope: string, inferenceAllowed: boolean, actorClient: string): Promise<InferenceScopePolicy>;
  startClientOperation?(input: { client: string; key: string; operation: string; scope: string; payloadSha256: string }): Promise<ClientOperationStart>;
  completeClientOperation?(id: string, client: string, status: 'complete' | 'partial' | 'failed', result: unknown): Promise<void>;
  getClientOperation?(id: string, client: string): Promise<ClientOperation | null>;
  recent?(limit: number, scopes: string[]): Promise<MemoryRecord[]>;
  transition(id: string, status: 'confirmed' | 'rejected', actorClient: string, scopes: string[], options?: MemoryMutationOptions): Promise<MemoryRecord | null>;
  correct(id: string, correction: MemoryCorrection, actorClient: string, scopes: string[], options?: MemoryMutationOptions): Promise<MemoryRecord | null>;
  forget(id: string, actorClient: string, scopes: string[]): Promise<DeletionReceipt | null>;
  getDeletionReceipt?(id: string, scopes: string[]): Promise<DeletionReceipt | null>;
  listDeletionEvents?(after: string, scopes: string[], limit: number): Promise<{ items: DeletionReceipt[]; nextCursor: string }>;
  listScopeChanges?(scope: string, kind: ChangeKind, after: string, limit: number, retentionDays: number): Promise<ScopeChangePage>;
  pruneExpiredScopeChanges?(retentionDays: number): Promise<number>;
  expireDue(actorClient: string, scopes: string[]): Promise<number>;
  getHorizonPolicy?(scope: string): Promise<ScopeHorizonPolicy>;
  previewHorizonPolicy?(scope: string): Promise<Array<{ horizon: MemoryHorizon; candidates: number }>>;
  setHorizonPolicy?(scope: string, policy: ScopeHorizonPolicy, actorClient: string): Promise<void>;
  listScopesWithDueMemories?(): Promise<string[]>;
  export(scopes: string[]): Promise<MemoryRecord[]>;
  ensureEmbeddingProfile?(provider: string, model: string, dimensions: number): Promise<string>;
  setMemoryEmbedding?(id: string, profileId: string, vector: number[], fence?: { revision: number; inputSha256: string; modelFingerprint: string }): Promise<boolean>;
  listMemoriesMissingEmbedding?(profileId: string, scopes: string[], limit: number, modelFingerprint: string): Promise<Array<{ id: string; topic: string; content: string; revision: number; inputSha256: string }>>;
  listChunksMissingEmbedding?(profileId: string, scopes: string[], limit: number, modelFingerprint: string): Promise<Array<{ id: string; documentId: string; generation: number; textContent: string; inputSha256: string }>>;
  setChunkEmbedding?(id: string, profileId: string, vector: number[], fence: { generation: number; inputSha256: string; modelFingerprint: string }): Promise<boolean>;
  enqueueEmbeddingBackfill?(scopes: string[]): Promise<JobRecord>;
  registerDocument?(input: DocumentRegistration): Promise<DocumentRecord>;
  registerDocumentWithJob?(input: DocumentRegistration, publish: () => Promise<void>): Promise<{ document: DocumentRecord; jobId: string }>;
  getDocument?(id: string, scopes: string[]): Promise<DocumentRecord | null>;
  resolveDocumentVersion?(id: string, generation: number, scopes: string[]): Promise<DocumentVersionCitation | null>;
  listDocuments?(scopes: string[], limit: number, cursor?: DocumentListCursor): Promise<DocumentListPage>;
  replaceDocumentChunks?(
    documentId: string,
    chunks: Array<{ ordinal: number; textContent: string; sha256: string; locator: Record<string, unknown>; extractionQuality?: 'native' | 'ocr_high_confidence' | 'ocr_low_confidence'; embedding?: SearchEmbedding }>,
    status: string,
    fence: DocumentFence,
  ): Promise<void>;
  searchDocuments?(query: string, limit: number, scopes: string[], embedding?: SearchEmbedding): Promise<DocumentChunkHit[]>;
  deleteDocument?(id: string, actorClient: string, scopes: string[]): Promise<DocumentDeletionResult | null>;
  enqueueJob?(kind: string, payload: Record<string, unknown>): Promise<JobRecord>;
  claimNextJob?(): Promise<JobRecord | null>;
  completeJob?(id: string, leaseToken?: string): Promise<void>;
  failJob?(id: string, errorCode: string, retryDelaySeconds?: number, leaseToken?: string, terminal?: boolean): Promise<void>;
  renewJobLease?(id: string, leaseToken: string): Promise<boolean>;
  updateJobProgress?(id: string, leaseToken: string, stage: DocumentJobStage, progressPercent: number): Promise<boolean>;
  listDocumentJobs?(documentId: string, scopes: string[]): Promise<DocumentJobStatus[] | null>;
  retryDocumentJob?(id: string, expectedGeneration: number, actorClient: string, scopes: string[]): Promise<DocumentJobActionResult | null>;
  cancelDocumentJob?(id: string, expectedGeneration: number, actorClient: string, scopes: string[]): Promise<DocumentJobActionResult | null>;
  cleanupBlob?(blobKey: string, fence: JobFence, remove: () => Promise<void>): Promise<void>;
  ping(): Promise<void>;
  close?(): Promise<void>;
}

export interface ConnectorIdentity {
  client: string;
  scopes: string[];
}
