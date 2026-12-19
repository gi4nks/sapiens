import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { physicalBlobKey } from '../documents/blob-store.js';
import { listMigrationFiles, REQUIRED_SCHEMA_VERSION } from '../migrations.js';
import { BLOB_LOCK_HASH_SEED, DOCUMENT_STORAGE_BARRIER_KEY } from '../documents/storage-protocol.js';
import { MemoryPermissionDenied, MemoryRevisionConflict } from './types.js';
import { MemoryProposalSuppressed, suppressionDigest, type SuppressionKind } from './suppression.js';
import type {
  MemoryMutationOptions,
  ConnectorIdentity,
  DocumentChunkHit,
  DocumentDeletionResult,
  DeletionReceipt,
  ChangeKind,
  ScopeChangeEvent,
  ScopeChangePage,
  DocumentRegistration,
  DocumentFence,
  JobFence,
  DocumentRecord,
  DocumentVersionCitation,
  EvidenceSourceRequest,
  MemoryConflictRecord,
  MemoryFeedbackRecord,
  JobRecord,
  MemoryCorrection,
  MemoryListFilter,
  MemoryListResult,
  MemoryProposal,
  MemorySuppressionKind,
  MemorySuppressionRule,
  MemorySuppressionWrite,
  KnowledgePackDefinition,
  KnowledgePackWrite,
  CanonicalFactRecord,
  CanonicalFactWrite,
  MemoryRecord,
  MemoryRepository,
  MemoryStats,
  MemoryVersion,
  ClientOperation,
  ClientOperationStart,
  DocumentJobActionResult,
  DocumentJobStage,
  DocumentJobStatus,
  SchemaStatus,
  ScopeHorizonPolicy,
  SearchEmbedding,
} from './types.js';

export function escapeIlikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

type DbRow = {
  id: string; content: string; kind: MemoryRecord['kind']; horizon: MemoryRecord['horizon'];
  topic: string; confidence: number; scope: string; source_type: MemoryRecord['source']['type'];
  source_client: string; source_reference: string | null; source_captured_at: Date | null;
  revision: number; status: MemoryRecord['status']; valid_from: Date; valid_until: Date | null; review_due_at: Date | null; created_at: Date;
  evidence_sources?: MemoryRecord['evidenceSources'];
};

function toRecord(row: DbRow): MemoryRecord {
  return {
    id: row.id,
    revision: row.revision,
    content: row.content,
    kind: row.kind,
    horizon: row.horizon,
    topic: row.topic,
    confidence: row.confidence,
    scope: row.scope,
    source: {
      type: row.source_type,
      client: row.source_client,
      ...(row.source_reference ? { reference: row.source_reference } : {}),
      ...(row.source_captured_at ? { capturedAt: row.source_captured_at.toISOString() } : {}),
    },
    status: row.status,
    validFrom: row.valid_from.toISOString(),
    ...(row.valid_until ? { validUntil: row.valid_until.toISOString() } : {}),
    ...(row.review_due_at ? { reviewDueAt: row.review_due_at.toISOString() } : {}),
    createdAt: row.created_at.toISOString(),
    ...(row.evidence_sources?.length ? { evidenceSources: row.evidence_sources } : {}),
  };
}

type DocumentJobDbRow = {
  id: string; status: JobRecord['status']; stage: DocumentJobStage; progress_percent: number; attempts: number;
  last_error_code: string | null; available_at: Date; created_at: Date; updated_at: Date;
  started_at: Date | null; finished_at: Date | null; generation: number;
};

function toDocumentJob(row: DocumentJobDbRow): DocumentJobStatus {
  const status = row.status === 'pending' && row.last_error_code ? 'retrying' : row.status;
  const nextAction: DocumentJobStatus['nextAction'] = status === 'failed' ? 'retry'
    : status === 'pending' || status === 'retrying' || status === 'running' ? 'wait' : 'none';
  return {
    id: row.id, kind: 'document_ingest', status, stage: row.stage,
    progressPercent: row.progress_percent, attempts: row.attempts, maxAttempts: 5, generation: row.generation,
    lastErrorCode: row.last_error_code ? (/^[a-z_]{1,80}$/.test(row.last_error_code) ? row.last_error_code : 'job_failed') : null,
    availableAt: row.available_at.toISOString(), createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null, finishedAt: row.finished_at?.toISOString() ?? null, nextAction,
  };
}

type DeletionDbRow = {
  id: string; target_kind: DeletionReceipt['targetKind']; target_id: string; scope: string;
  current_store_status: DeletionReceipt['currentStore']; original_status: DeletionReceipt['original'];
  backup_status: DeletionReceipt['backup']; requested_at: Date; cursor_time?: string; completed_at: Date | null;
};

function toDeletionReceipt(row: DeletionDbRow, alreadyDeleted = false): DeletionReceipt {
  const cursor = Buffer.from(JSON.stringify([row.cursor_time ?? row.requested_at.toISOString(), row.id])).toString('base64url');
  return { id: row.id, cursor, targetKind: row.target_kind, targetId: row.target_id,
    scope: row.scope, currentStore: row.current_store_status, original: row.original_status, backup: row.backup_status,
    requestedAt: row.requested_at.toISOString(), completedAt: row.completed_at?.toISOString() ?? null,
    ...(alreadyDeleted ? { alreadyDeleted: true } : {}) };
}

function encodeScopeChangeCursor(scope: string, kind: ChangeKind, sequence: number): string {
  return Buffer.from(JSON.stringify({ v: 1, s: scope, k: kind, n: sequence })).toString('base64url');
}

function decodeScopeChangeCursor(cursor: string, scope: string, kind: ChangeKind): number {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    if (Buffer.from(cursor, 'base64url').toString('base64url') !== cursor) throw new Error();
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    const row = value as Record<string, unknown>;
    if (Object.keys(row).sort().join(',') !== 'k,n,s,v' || row.v !== 1 || row.s !== scope || row.k !== kind ||
        !Number.isSafeInteger(row.n) || (row.n as number) < 0) throw new Error();
    return row.n as number;
  } catch { throw new Error('invalid_change_cursor'); }
}

const columns = `m.id, m.revision, m.content, m.kind, m.horizon, m.topic, m.confidence, m.scope,
  s.source_type, s.client AS source_client, s.reference AS source_reference,
  s.captured_at AS source_captured_at, m.status, m.valid_from, m.valid_until, m.review_due_at, m.created_at,
  COALESCE((SELECT json_agg(json_build_object('id',es.id,'type',es.source_type,'client',es.client,
    'sourceIdentity',es.source_identity,'sourceVersion',es.source_version,'locator',es.locator,'excerpt',es.excerpt,
    'excerptSha256',es.excerpt_sha256,'capturedAt',es.captured_at,'documentId',es.document_id,
    'documentGeneration',es.document_generation,'documentChunkId',es.document_chunk_id) ORDER BY me.linked_at,es.id)
    FROM memory_evidence me JOIN evidence_sources es ON es.id=me.source_id WHERE me.memory_id=m.id), '[]'::json) AS evidence_sources`;

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalJson(item)]),
  );
  return value;
}

export class PostgresMemoryRepository implements MemoryRepository {
  private readonly pool: Pool;

  constructor(databaseUrl: string, private readonly suppressionHmacKey?: string) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 8, application_name: 'sapiens' });
  }

  private async verifySuppressionKey(client: PoolClient, initialize = false): Promise<void> {
    if (!this.suppressionHmacKey) {
      const active = await client.query('SELECT 1 FROM memory_suppression_rules WHERE revoked_at IS NULL LIMIT 1');
      if (active.rowCount) throw new Error('suppression_key_unavailable');
      return;
    }
    const fingerprint = createHash('sha256').update(this.suppressionHmacKey).digest('hex');
    const state = await client.query<{ key_fingerprint: string }>('SELECT key_fingerprint FROM sapiens_suppression_key_state WHERE singleton=true');
    if (state.rows[0]) {
      if (state.rows[0].key_fingerprint !== fingerprint) throw new Error('suppression_key_mismatch');
      return;
    }
    if (!initialize) {
      const active = await client.query('SELECT 1 FROM memory_suppression_rules WHERE revoked_at IS NULL LIMIT 1');
      if (active.rowCount) throw new Error('suppression_key_mismatch');
      return;
    }
    await client.query(`INSERT INTO sapiens_suppression_key_state(singleton,key_fingerprint) VALUES(true,$1)
      ON CONFLICT(singleton) DO NOTHING`, [fingerprint]);
    const initialized = await client.query<{ key_fingerprint: string }>('SELECT key_fingerprint FROM sapiens_suppression_key_state WHERE singleton=true');
    if (initialized.rows[0]?.key_fingerprint !== fingerprint) throw new Error('suppression_key_mismatch');
  }

  private async findProposalSuppression(client: PoolClient, scope: string,
    input: Pick<MemoryProposal, 'content' | 'topic' | 'source'>): Promise<MemorySuppressionKind | null> {
    if (!this.suppressionHmacKey) {
      const active = await client.query('SELECT rule_kind FROM memory_suppression_rules WHERE scope=$1 AND revoked_at IS NULL LIMIT 1', [scope]);
      if (active.rows[0]) throw new Error('suppression_key_unavailable');
      return null;
    }
    await this.verifySuppressionKey(client);
    const contentDigest = suppressionDigest(this.suppressionHmacKey, 'content', input.content);
    const topicDigest = suppressionDigest(this.suppressionHmacKey, 'topic', input.topic);
    const sourceDigests = [...new Set([input.source.reference, input.source.type].filter((value): value is string => Boolean(value))
      .map((value) => suppressionDigest(this.suppressionHmacKey!, 'source', value)))];
    const result = await client.query<{ rule_kind: MemorySuppressionKind }>(`SELECT rule_kind FROM memory_suppression_rules WHERE scope=$1 AND revoked_at IS NULL AND
      ((rule_kind='content' AND target_hmac=$2) OR (rule_kind='topic' AND target_hmac=$3) OR (rule_kind='source' AND target_hmac=ANY($4::char(64)[])))
      ORDER BY CASE rule_kind WHEN 'content' THEN 1 WHEN 'topic' THEN 2 ELSE 3 END LIMIT 1`, [scope,contentDigest,topicDigest,sourceDigests]);
    return result.rows[0]?.rule_kind ?? null;
  }

  async checkMemorySuppression(input: MemoryProposal): Promise<MemorySuppressionKind | null> {
    const client = await this.pool.connect();
    try { return await this.findProposalSuppression(client, input.scope, input); }
    finally { client.release(); }
  }

  async addMemorySuppression(input: MemorySuppressionWrite, actorClient: string): Promise<MemorySuppressionRule> {
    if (!this.suppressionHmacKey) throw new Error('suppression_key_unavailable');
    const digest = suppressionDigest(this.suppressionHmacKey, input.kind as SuppressionKind, input.value);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.verifySuppressionKey(client, true);
      const result = await client.query<{ id: string; scope: string; rule_kind: MemorySuppressionKind; created_at: Date; revoked_at: Date | null }>(
        `INSERT INTO memory_suppression_rules(scope,rule_kind,target_hmac,created_by)
         VALUES($1,$2,$3,$4) ON CONFLICT(scope,rule_kind,target_hmac) DO UPDATE SET
           created_by=EXCLUDED.created_by,created_at=now(),revoked_by=NULL,revoked_at=NULL
         RETURNING id,scope,rule_kind,created_at,revoked_at`, [input.scope,input.kind,digest,actorClient]);
      const row = result.rows[0]!;
      await client.query(`INSERT INTO memory_audit(actor_client,action,metadata)
        VALUES($1,'suppression_rule',jsonb_build_object('scope',$2::text,'ruleId',$3::uuid,'kind',$4::text,'active',true))`,
        [actorClient,input.scope,row.id,input.kind]);
      await client.query('COMMIT');
      return { id: row.id, scope: row.scope, kind: row.rule_kind, active: !row.revoked_at,
        createdAt: row.created_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async listMemorySuppressions(scope: string): Promise<MemorySuppressionRule[]> {
    const result = await this.pool.query<{ id: string; scope: string; rule_kind: MemorySuppressionKind; created_at: Date; revoked_at: Date | null }>(
      'SELECT id,scope,rule_kind,created_at,revoked_at FROM memory_suppression_rules WHERE scope=$1 ORDER BY created_at,id', [scope]);
    return result.rows.map((row) => ({ id: row.id, scope: row.scope, kind: row.rule_kind, active: !row.revoked_at,
      createdAt: row.created_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null }));
  }

  async revokeMemorySuppression(id: string, scope: string, actorClient: string): Promise<MemorySuppressionRule | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string; scope: string; rule_kind: MemorySuppressionKind; created_at: Date; revoked_at: Date | null }>(
        `UPDATE memory_suppression_rules SET revoked_by=$3,revoked_at=now() WHERE id=$1 AND scope=$2 AND revoked_at IS NULL
         RETURNING id,scope,rule_kind,created_at,revoked_at`, [id,scope,actorClient]);
      if (!result.rows[0]) { await client.query('ROLLBACK'); return null; }
      const row = result.rows[0]!;
      await client.query(`INSERT INTO memory_audit(actor_client,action,metadata)
        VALUES($1,'suppression_rule',jsonb_build_object('scope',$2::text,'ruleId',$3::uuid,'kind',$4::text,'active',false))`,
        [actorClient,scope,row.id,row.rule_kind]);
      await client.query('COMMIT');
      return { id: row.id, scope: row.scope, kind: row.rule_kind, active: false,
        createdAt: row.created_at.toISOString(), revokedAt: row.revoked_at!.toISOString() };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async upsertKnowledgePack(input: KnowledgePackWrite, actorClient: string): Promise<KnowledgePackDefinition> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ id: string; pack_kind: 'book'|'project'; external_id: string; label: string;
        memory_scopes: string[]; document_scopes: string[]; max_context_bytes: number; memory_limit: number; document_limit: number;
        fallback: 'none'|'recent'; version: number; updated_by: string; updated_at: Date }>(
        `INSERT INTO knowledge_packs(pack_kind,external_id,label,memory_scopes,document_scopes,max_context_bytes,memory_limit,document_limit,fallback,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT(pack_kind,external_id) DO UPDATE SET label=EXCLUDED.label,memory_scopes=EXCLUDED.memory_scopes,
           document_scopes=EXCLUDED.document_scopes,max_context_bytes=EXCLUDED.max_context_bytes,memory_limit=EXCLUDED.memory_limit,
           document_limit=EXCLUDED.document_limit,fallback=EXCLUDED.fallback,version=knowledge_packs.version+1,
           updated_by=EXCLUDED.updated_by,updated_at=now()
         RETURNING id,pack_kind,external_id,label,memory_scopes,document_scopes,max_context_bytes,memory_limit,document_limit,fallback,version,updated_by,updated_at`,
        [input.kind,input.externalId,input.label,input.memoryScopes,input.documentScopes,input.maxContextBytes,input.memoryLimit,input.documentLimit,input.fallback,actorClient]);
      const row = result.rows[0]!;
      await client.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
        VALUES($1,'knowledge_pack',$2,jsonb_build_object('kind',$3::text,'externalId',$4::text,'memoryScopes',$5::jsonb,
          'documentScopes',$6::jsonb,'version',$7::int))`,
        [actorClient,row.id,row.pack_kind,row.external_id,JSON.stringify(row.memory_scopes),JSON.stringify(row.document_scopes),row.version]);
      await client.query('COMMIT');
      return { id: row.id, kind: row.pack_kind, externalId: row.external_id, label: row.label, memoryScopes: row.memory_scopes,
        documentScopes: row.document_scopes, maxContextBytes: row.max_context_bytes, memoryLimit: row.memory_limit,
        documentLimit: row.document_limit, fallback: row.fallback, version: row.version, updatedBy: row.updated_by, updatedAt: row.updated_at.toISOString() };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async getKnowledgePack(id: string): Promise<KnowledgePackDefinition | null> {
    const result = await this.pool.query<{ id: string; pack_kind: 'book'|'project'; external_id: string; label: string;
      memory_scopes: string[]; document_scopes: string[]; max_context_bytes: number; memory_limit: number; document_limit: number;
      fallback: 'none'|'recent'; version: number; updated_by: string; updated_at: Date }>(
      `SELECT id,pack_kind,external_id,label,memory_scopes,document_scopes,max_context_bytes,memory_limit,document_limit,fallback,version,updated_by,updated_at
       FROM knowledge_packs WHERE id=$1`, [id]);
    const row = result.rows[0];
    return row ? { id: row.id, kind: row.pack_kind, externalId: row.external_id, label: row.label, memoryScopes: row.memory_scopes,
      documentScopes: row.document_scopes, maxContextBytes: row.max_context_bytes, memoryLimit: row.memory_limit,
      documentLimit: row.document_limit, fallback: row.fallback, version: row.version, updatedBy: row.updated_by, updatedAt: row.updated_at.toISOString() } : null;
  }

  async deleteKnowledgePack(id: string, actorClient: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ pack_kind: string; external_id: string; version: number }>(
        'SELECT pack_kind,external_id,version FROM knowledge_packs WHERE id=$1 FOR UPDATE', [id]);
      const row = existing.rows[0];
      if (!row) { await client.query('ROLLBACK'); return false; }
      await client.query('DELETE FROM knowledge_packs WHERE id=$1', [id]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
        VALUES($1,'knowledge_pack_delete',$2,jsonb_build_object('kind',$3::text,'externalId',$4::text,'version',$5::int))`,
        [actorClient,id,row.pack_kind,row.external_id,row.version]);
      await client.query('COMMIT');
      return true;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async listCanonicalFacts(
    scope: string,
    options?: { keys?: string[]; alwaysIncludeOnly?: boolean },
  ): Promise<CanonicalFactRecord[]> {
    const keys = options?.keys?.length ? options.keys : null;
    const alwaysOnly = options?.alwaysIncludeOnly ?? false;
    const result = await this.pool.query<{
      id: string;
      scope: string;
      fact_key: string;
      value_text: string;
      value_json: Record<string, unknown>;
      status: CanonicalFactRecord['status'];
      revision: number;
      always_include: boolean;
      valid_from: Date;
      valid_until: Date | null;
      source_memory_id: string | null;
      updated_by: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, scope, fact_key, value_text, value_json, status, revision, always_include,
              valid_from, valid_until, source_memory_id, updated_by, created_at, updated_at
       FROM canonical_facts
       WHERE scope = $1
         AND status = 'confirmed'
         AND valid_from <= now()
         AND (valid_until IS NULL OR valid_until > now())
         AND ($2::text[] IS NULL OR fact_key = ANY($2::text[]))
         AND ($3::boolean = false OR always_include = true)
       ORDER BY fact_key ASC`,
      [scope, keys, alwaysOnly],
    );
    return result.rows.map((row) => ({
      id: row.id,
      scope: row.scope,
      factKey: row.fact_key,
      valueText: row.value_text,
      valueJson: row.value_json ?? {},
      status: row.status,
      revision: row.revision,
      alwaysInclude: row.always_include,
      validFrom: row.valid_from.toISOString(),
      validUntil: row.valid_until ? row.valid_until.toISOString() : null,
      sourceMemoryId: row.source_memory_id,
      updatedBy: row.updated_by,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));
  }

  async upsertCanonicalFact(
    factKey: string,
    input: CanonicalFactWrite,
    actorClient: string,
  ): Promise<CanonicalFactRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ id: string; revision: number }>(
        `SELECT id, revision FROM canonical_facts
         WHERE scope = $1 AND fact_key = $2 AND status = 'confirmed' AND valid_until IS NULL
         FOR UPDATE`,
        [input.scope, factKey],
      );
      const prev = existing.rows[0];
      const nextRevision = prev ? prev.revision + 1 : 1;
      if (prev) {
        await client.query(
          `UPDATE canonical_facts SET status = 'superseded', valid_until = now(), updated_at = now()
           WHERE id = $1`,
          [prev.id],
        );
      }
      const inserted = await client.query<{
        id: string;
        scope: string;
        fact_key: string;
        value_text: string;
        value_json: Record<string, unknown>;
        status: CanonicalFactRecord['status'];
        revision: number;
        always_include: boolean;
        valid_from: Date;
        valid_until: Date | null;
        source_memory_id: string | null;
        updated_by: string;
        created_at: Date;
        updated_at: Date;
      }>(
        `INSERT INTO canonical_facts
           (scope, fact_key, value_text, value_json, status, revision, always_include, source_memory_id, updated_by)
         VALUES ($1, $2, $3, $4::jsonb, 'confirmed', $5, $6, $7, $8)
         RETURNING id, scope, fact_key, value_text, value_json, status, revision, always_include,
                   valid_from, valid_until, source_memory_id, updated_by, created_at, updated_at`,
        [
          input.scope,
          factKey,
          input.valueText,
          JSON.stringify(input.valueJson ?? {}),
          nextRevision,
          input.alwaysInclude ?? true,
          input.sourceMemoryId ?? null,
          actorClient,
        ],
      );
      const row = inserted.rows[0]!;
      await client.query(
        `INSERT INTO memory_audit(actor_client, action, target_id, metadata)
         VALUES ($1, 'canonical_upsert', $2, jsonb_build_object('scope', $3::text, 'fact_key', $4::text, 'revision', $5::int))`,
        [actorClient, row.id, row.scope, row.fact_key, row.revision],
      );
      await client.query('COMMIT');
      return {
        id: row.id,
        scope: row.scope,
        factKey: row.fact_key,
        valueText: row.value_text,
        valueJson: row.value_json ?? {},
        status: row.status,
        revision: row.revision,
        alwaysInclude: row.always_include,
        validFrom: row.valid_from.toISOString(),
        validUntil: row.valid_until ? row.valid_until.toISOString() : null,
        sourceMemoryId: row.source_memory_id,
        updatedBy: row.updated_by,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteCanonicalFact(scope: string, factKey: string, actorClient: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query<{ id: string; revision: number }>(
        `UPDATE canonical_facts SET status = 'superseded', valid_until = now(), updated_at = now()
         WHERE scope = $1 AND fact_key = $2 AND status = 'confirmed' AND valid_until IS NULL
         RETURNING id, revision`,
        [scope, factKey],
      );
      const row = updated.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        `INSERT INTO memory_audit(actor_client, action, target_id, metadata)
         VALUES ($1, 'canonical_delete', $2, jsonb_build_object('scope', $3::text, 'fact_key', $4::text, 'revision', $5::int))`,
        [actorClient, row.id, scope, factKey, row.revision],
      );
      await client.query('COMMIT');
      return true;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async authenticate(token: string): Promise<ConnectorIdentity | null> {
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const result = await this.pool.query<{ client: string; scopes: string[] }>(
      `SELECT client,scopes FROM connector_grants
       WHERE token_hash = $1 AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())`, [tokenHash],
    );
    const identity = result.rows[0] ?? null;
    if (identity) {
      await this.pool.query(
        `UPDATE connector_grants SET last_used_at=now()
         WHERE token_hash = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')`,
        [tokenHash],
      );
    }
    return identity;
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async getSchemaStatus(): Promise<SchemaStatus> {
    const files = await listMigrationFiles();
    try {
      const rows = await this.pool.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name');
      const applied = new Set(rows.rows.map((row) => row.name));
      const missing = files.filter((file) => !applied.has(file));
      return { ready: applied.has(REQUIRED_SCHEMA_VERSION) && missing.length === 0,
        requiredVersion: REQUIRED_SCHEMA_VERSION, latestApplied: rows.rows.at(-1)?.name ?? null, missing };
    } catch {
      return { ready: false, requiredVersion: REQUIRED_SCHEMA_VERSION, latestApplied: null, missing: files };
    }
  }

  async startClientOperation(input: { client: string; key: string; operation: string; scope: string; payloadSha256: string }): Promise<ClientOperationStart> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO client_operations(client,idempotency_key,operation,scope,payload_sha256,status)
         VALUES($1,$2,$3,$4,$5,'pending')
         ON CONFLICT(client,idempotency_key) DO UPDATE SET operation=EXCLUDED.operation,scope=EXCLUDED.scope,
           payload_sha256=EXCLUDED.payload_sha256,status='pending',result=NULL,created_at=now(),updated_at=now(),expires_at=now()+interval '30 days'
         WHERE client_operations.expires_at<=now()
         RETURNING id,client,operation,scope,payload_sha256,status,result,created_at,updated_at,expires_at`,
        [input.client,input.key,input.operation,input.scope,input.payloadSha256]);
      const created = inserted.rowCount === 1;
      const result = inserted.rowCount ? inserted : await client.query(
        `SELECT id,client,operation,scope,payload_sha256,status,result,created_at,updated_at,expires_at
         FROM client_operations WHERE client=$1 AND idempotency_key=$2 FOR UPDATE`, [input.client,input.key]);
      const row = result.rows[0];
      const operation: ClientOperation = {
        id: row.id, client: row.client, operation: row.operation, scope: row.scope, payloadSha256: row.payload_sha256,
        status: row.status, result: row.result, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), expiresAt: row.expires_at.toISOString(),
      };
      await client.query('COMMIT');
      return { operation, created, conflict: operation.operation !== input.operation || operation.scope !== input.scope || operation.payloadSha256 !== input.payloadSha256 };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async completeClientOperation(id: string, actorClient: string, status: 'complete' | 'partial' | 'failed', result: unknown): Promise<void> {
    await this.pool.query(`UPDATE client_operations SET status=$3,result=$4::jsonb,updated_at=now()
      WHERE id=$1 AND client=$2 AND status='pending'`, [id,actorClient,status,JSON.stringify(result)]);
  }

  async getClientOperation(id: string, actorClient: string): Promise<ClientOperation | null> {
    const result = await this.pool.query<{ id: string; client: string; operation: string; scope: string; payload_sha256: string; status: ClientOperation['status']; result: unknown; created_at: Date; updated_at: Date; expires_at: Date }>(
      `SELECT id,client,operation,scope,payload_sha256,status,result,created_at,updated_at,expires_at
       FROM client_operations WHERE id=$1 AND client=$2 AND expires_at>now()`, [id,actorClient]);
    const row = result.rows[0];
    return row ? { id: row.id, client: row.client, operation: row.operation, scope: row.scope, payloadSha256: row.payload_sha256,
      status: row.status, result: row.result, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), expiresAt: row.expires_at.toISOString() } : null;
  }

  async isInferenceAllowed(scope: string): Promise<boolean> {
    const result = await this.pool.query<{ inference_allowed: boolean }>(
      'SELECT inference_allowed FROM scope_inference_policies WHERE scope=$1', [scope]);
    return result.rows[0]?.inference_allowed ?? true;
  }

  async getInferencePolicy(scope: string) {
    const result = await this.pool.query<{ inference_allowed: boolean; version: number; updated_by: string; updated_at: Date }>(
      'SELECT inference_allowed,version,updated_by,updated_at FROM scope_inference_policies WHERE scope=$1', [scope]);
    const row = result.rows[0];
    return { scope, inferenceAllowed: row?.inference_allowed ?? true, configured: Boolean(row), version: row?.version ?? 0,
      updatedBy: row?.updated_by ?? null, updatedAt: row?.updated_at.toISOString() ?? null };
  }

  async setInferencePolicy(scope: string, inferenceAllowed: boolean, actorClient: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{ inference_allowed: boolean; version: number; updated_by: string; updated_at: Date }>(
        `INSERT INTO scope_inference_policies(scope,inference_allowed,updated_by) VALUES($1,$2,$3)
         ON CONFLICT(scope) DO UPDATE SET inference_allowed=EXCLUDED.inference_allowed,
           version=scope_inference_policies.version+1,updated_by=EXCLUDED.updated_by,updated_at=now()
         RETURNING inference_allowed,version,updated_by,updated_at`, [scope,inferenceAllowed,actorClient]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,metadata)
        VALUES($1,'inference_policy',jsonb_build_object('scope',$2::text,'inferenceAllowed',$3::boolean,'version',$4::int))`,
        [actorClient,scope,inferenceAllowed,result.rows[0]!.version]);
      await client.query('COMMIT');
      const row = result.rows[0]!;
      return { scope, inferenceAllowed: row.inference_allowed, configured: true, version: row.version,
        updatedBy: row.updated_by, updatedAt: row.updated_at.toISOString() };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async propose(input: MemoryProposal): Promise<MemoryRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const suppressedBy = await this.findProposalSuppression(client, input.scope, input);
      if (suppressedBy) throw new MemoryProposalSuppressed(suppressedBy);
      const id = randomUUID();
      const replayKey = input.source.reference
        ? createHash('sha256').update(JSON.stringify({ scope: input.scope, type: input.source.type, client: input.source.client,
          reference: input.source.reference, kind: input.kind, horizon: input.horizon, topic: input.topic.normalize('NFKC').toLowerCase(),
          content: input.content.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase(),
          validFrom: input.validFrom ?? null, validUntil: input.validUntil ?? null })).digest('hex')
        : null;
      if (replayKey) {
        const existing = await client.query<DbRow>(
          `SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id=m.id WHERE m.source_replay_key=$1`, [replayKey]);
        if (existing.rowCount) { await client.query('COMMIT'); return toRecord(existing.rows[0]!); }
      }
      const policy = await client.query<{ validity_days: number | null; review_days: number | null }>(
        'SELECT validity_days,review_days FROM memory_horizon_policies WHERE scope=$1 AND horizon=$2', [input.scope, input.horizon]);
      const effectiveFrom = input.validFrom ?? new Date().toISOString();
      const validityDays = policy.rows[0]?.validity_days ?? null;
      const reviewDays = policy.rows[0]?.review_days ?? null;
      const effectiveUntil = input.validUntil ?? (validityDays === null ? null : new Date(Date.parse(effectiveFrom) + validityDays * 86_400_000).toISOString());
      if (effectiveUntil && Date.parse(effectiveUntil) <= Date.parse(effectiveFrom)) throw new Error('invalid_temporal_window');
      const reviewDueAt = reviewDays === null ? null : new Date(Date.parse(effectiveFrom) + reviewDays * 86_400_000).toISOString();
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO memory_items (id, content, kind, horizon, topic, confidence, scope, status, valid_from, valid_until, review_due_at, source_replay_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'proposed', $8::timestamptz, $9::timestamptz, $10::timestamptz, $11)
         ON CONFLICT (source_replay_key) WHERE source_replay_key IS NOT NULL DO NOTHING RETURNING id`,
        [id, input.content, input.kind, input.horizon, input.topic, input.confidence, input.scope, effectiveFrom, effectiveUntil, reviewDueAt, replayKey],
      );
      if (!inserted.rowCount) {
        const existing = await client.query<DbRow>(`SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id=m.id WHERE m.source_replay_key=$1`, [replayKey]);
        if (!existing.rowCount) throw new Error('source_replay_conflict_unresolved');
        await client.query('COMMIT');
        return toRecord(existing.rows[0]!);
      }
      await client.query(
        `INSERT INTO memory_sources (memory_id, source_type, client, reference, captured_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, input.source.type, input.source.client, input.source.reference ?? null, input.source.capturedAt ?? null],
      );
      await client.query(
        `SELECT sapiens_record_memory_revision($1,$2,'initial proposal')`,
        [id, input.source.client],
      );
      await client.query(
        `INSERT INTO memory_audit (actor_client, action, memory_id, target_id, metadata)
         VALUES ($1, 'propose', $2, $2, jsonb_build_object('horizon', $3::text, 'kind', $4::text))`,
        [input.source.client, id, input.horizon, input.kind],
      );
      const result = await client.query<DbRow>(
        `SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id = m.id WHERE m.id = $1`, [id],
      );
      await client.query('COMMIT');
      return toRecord(result.rows[0]!);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async get(id: string, scopes: string[]): Promise<MemoryRecord | null> {
    const result = await this.pool.query<DbRow>(
      `SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id = m.id
       WHERE m.id = $1 AND m.scope = ANY($2::text[])`, [id, scopes],
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async versions(id: string, scopes: string[]): Promise<MemoryVersion[] | null> {
    const exists = await this.pool.query<{ id: string }>(
      `SELECT id FROM memory_items WHERE id = $1 AND scope = ANY($2::text[])`,
      [id, scopes],
    );
    if (!exists.rows[0]) return null;
    const result = await this.pool.query<{
      id: number; memory_id: string; content: string; changed_by: string; change_reason: string | null; created_at: Date; revision: number | null; snapshot: Record<string, unknown> | null;
    }>(
      `SELECT id, memory_id, content, changed_by, change_reason, created_at, revision, snapshot
       FROM memory_versions
       WHERE memory_id = $1
       ORDER BY created_at DESC, id DESC`,
      [id],
    );
    return result.rows.map((row) => ({
      id: Number(row.id),
      memoryId: row.memory_id,
      revision: row.revision ?? null,
      snapshot: row.snapshot ?? null,
      content: row.content,
      changedBy: row.changed_by,
      changeReason: row.change_reason,
      createdAt: row.created_at.toISOString(),
    }));
  }

  async expireDue(actorClient: string, scopes: string[]): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query<{ id: string }>(
        `UPDATE memory_items
         SET status = 'expired', revision = revision + 1, updated_at = now()
         WHERE scope = ANY($1::text[])
           AND status IN ('proposed', 'confirmed')
           AND valid_until IS NOT NULL
           AND valid_until <= now()
         RETURNING id`,
        [scopes],
      );
      const ids = updated.rows.map((row) => row.id);
      for (const id of ids) await client.query("SELECT sapiens_record_memory_revision($1,$2,'expired')", [id, actorClient]);
      await client.query('DELETE FROM memory_feedback WHERE scope=ANY($1::text[]) AND retention_until<=now()', [scopes]);
      await client.query('DELETE FROM client_operations WHERE expires_at<=now()');
      if (ids.length > 0) {
        await client.query(
          `INSERT INTO memory_audit (actor_client, action, memory_id, target_id, metadata)
           SELECT $1, 'expire', id, id, '{}'::jsonb
           FROM unnest($2::uuid[]) AS id`,
          [actorClient, ids],
        );
      }
      await client.query('COMMIT');
      return ids.length;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getHorizonPolicy(scope: string): Promise<ScopeHorizonPolicy> {
    const rows = await this.pool.query<{ horizon: MemoryRecord['horizon']; validity_days: number | null; review_days: number | null }>(
      'SELECT horizon,validity_days,review_days FROM memory_horizon_policies WHERE scope=$1', [scope]);
    const policy: ScopeHorizonPolicy = {
      short: { validityDays: null, reviewDays: null },
      medium: { validityDays: null, reviewDays: null },
      long: { validityDays: null, reviewDays: null },
    };
    for (const row of rows.rows) policy[row.horizon] = { validityDays: row.validity_days, reviewDays: row.review_days };
    return policy;
  }

  async previewHorizonPolicy(scope: string): Promise<Array<{ horizon: MemoryRecord['horizon']; candidates: number }>> {
    const rows = await this.pool.query<{ horizon: MemoryRecord['horizon']; candidates: number }>(
      `SELECT horizon,count(*)::int AS candidates FROM memory_items
       WHERE scope=$1 AND status IN ('proposed','confirmed') AND valid_until IS NULL GROUP BY horizon ORDER BY horizon`, [scope]);
    return rows.rows;
  }

  async setHorizonPolicy(scope: string, policy: ScopeHorizonPolicy, actorClient: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const horizon of ['short','medium','long'] as const) {
        const value = policy[horizon];
        await client.query(
          `INSERT INTO memory_horizon_policies(scope,horizon,validity_days,review_days,updated_by)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT(scope,horizon) DO UPDATE SET
           validity_days=EXCLUDED.validity_days,review_days=EXCLUDED.review_days,
           version=memory_horizon_policies.version+1,updated_by=EXCLUDED.updated_by,updated_at=now()`,
          [scope,horizon,value.validityDays,value.reviewDays,actorClient]);
      }
      await client.query(
        `INSERT INTO memory_audit(actor_client,action,metadata)
         VALUES($1,'horizon_policy',jsonb_build_object('scope',$2::text,'policy',$3::jsonb))`,
        [actorClient, scope, JSON.stringify(policy)]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  async listScopesWithDueMemories(): Promise<string[]> {
    const rows = await this.pool.query<{ scope: string }>(
      `SELECT DISTINCT scope FROM memory_items WHERE status IN ('proposed','confirmed')
       AND valid_until IS NOT NULL AND valid_until<=now()
       UNION SELECT DISTINCT scope FROM memory_items WHERE status='confirmed' AND review_due_at IS NOT NULL AND review_due_at<=now()
       UNION SELECT DISTINCT scope FROM memory_feedback WHERE retention_until<=now()
       UNION SELECT DISTINCT scope FROM client_operations WHERE expires_at<=now() ORDER BY scope`);
    return rows.rows.map((row) => row.scope);
  }

  async list(filter: MemoryListFilter, scopes: string[]): Promise<MemoryListResult> {
    const conditions = ['m.scope = ANY($1::text[])'];
    const params: unknown[] = [scopes];
    const addFilter = (sql: (idx: number) => string, value: unknown) => {
      params.push(value);
      conditions.push(sql(params.length));
    };

    if (filter.scope) addFilter((i) => `m.scope = $${i}`, filter.scope);
    if (filter.status) addFilter((i) => `m.status = $${i}::memory_status`, filter.status);
    if (filter.horizon) addFilter((i) => `m.horizon = $${i}::memory_horizon`, filter.horizon);
    if (filter.kind) addFilter((i) => `m.kind = $${i}::memory_kind`, filter.kind);
    if (filter.topic) addFilter((i) => `m.topic ILIKE '%' || $${i} || '%'`, filter.topic);
    if (filter.q) addFilter((i) => `(m.content ILIKE '%' || $${i} || '%' OR m.topic ILIKE '%' || $${i} || '%')`, filter.q);
    if (filter.review === 'overdue') conditions.push(`m.status='confirmed' AND m.review_due_at<=now() AND (m.valid_until IS NULL OR m.valid_until>now())`);
    if (filter.review === 'upcoming') conditions.push(`m.status='confirmed' AND m.review_due_at>now() AND m.review_due_at<=now()+interval '14 days' AND (m.valid_until IS NULL OR m.valid_until>m.review_due_at)`);

    const whereClause = conditions.join(' AND ');
    const countResult = await this.pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM memory_items m WHERE ${whereClause}`,
      params,
    );
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;
    const rowsResult = await this.pool.query<DbRow>(
      `SELECT ${columns} FROM memory_items m
       JOIN memory_sources s ON s.memory_id = m.id
       WHERE ${whereClause}
       ORDER BY m.updated_at DESC, m.created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      [...params, filter.limit, filter.offset],
    );
    return {
      items: rowsResult.rows.map(toRecord),
      total: countResult.rows[0]?.total ?? 0,
      limit: filter.limit,
      offset: filter.offset,
    };
  }

  async stats(scopes: string[]): Promise<MemoryStats> {
    type SummaryRow = {
      total: number;
      proposed: number; confirmed: number; rejected: number; superseded: number; expired: number;
      short: number; medium: number; long: number;
      fact: number; preference: number; episode: number; goal: number; procedure: number; hypothesis: number;
      expired_count: number; expiring_soon_count: number; review_due_count: number; review_upcoming_count: number; missing_evidence_count: number; last_updated_at: Date | null;
    };
    const summaryPromise = this.pool.query<SummaryRow>(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'proposed')::int AS proposed,
         COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
         COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
         COUNT(*) FILTER (WHERE status = 'superseded')::int AS superseded,
         COUNT(*) FILTER (WHERE status = 'expired')::int AS expired,
         COUNT(*) FILTER (WHERE horizon = 'short')::int AS short,
         COUNT(*) FILTER (WHERE horizon = 'medium')::int AS medium,
         COUNT(*) FILTER (WHERE horizon = 'long')::int AS long,
         COUNT(*) FILTER (WHERE kind = 'fact')::int AS fact,
         COUNT(*) FILTER (WHERE kind = 'preference')::int AS preference,
         COUNT(*) FILTER (WHERE kind = 'episode')::int AS episode,
         COUNT(*) FILTER (WHERE kind = 'goal')::int AS goal,
         COUNT(*) FILTER (WHERE kind = 'procedure')::int AS procedure,
         COUNT(*) FILTER (WHERE kind = 'hypothesis')::int AS hypothesis,
         COUNT(*) FILTER (WHERE valid_until IS NOT NULL AND valid_until <= now())::int AS expired_count,
         COUNT(*) FILTER (WHERE valid_until IS NOT NULL AND valid_until > now() AND valid_until <= now() + interval '7 days')::int AS expiring_soon_count,
         COUNT(*) FILTER (WHERE status='confirmed' AND review_due_at IS NOT NULL AND review_due_at<=now() AND (valid_until IS NULL OR valid_until>now()))::int AS review_due_count,
         COUNT(*) FILTER (WHERE status='confirmed' AND review_due_at>now() AND review_due_at<=now()+interval '14 days' AND (valid_until IS NULL OR valid_until>review_due_at))::int AS review_upcoming_count,
         COUNT(*) FILTER (WHERE status='confirmed' AND (valid_until IS NULL OR valid_until>now())
           AND NOT EXISTS (SELECT 1 FROM memory_evidence me WHERE me.memory_id=memory_items.id))::int AS missing_evidence_count,
         MAX(updated_at) AS last_updated_at
       FROM memory_items
       WHERE scope = ANY($1::text[])`,
      [scopes],
    );
    const scopesPromise = this.pool.query<{ scope: string; count: number }>(
      `SELECT scope, COUNT(*)::int AS count FROM memory_items WHERE scope = ANY($1::text[]) GROUP BY scope ORDER BY count DESC, scope ASC LIMIT 20`,
      [scopes],
    );
    const topicsPromise = this.pool.query<{ topic: string; count: number }>(
      `SELECT topic, COUNT(*)::int AS count FROM memory_items WHERE scope = ANY($1::text[]) GROUP BY topic ORDER BY count DESC, topic ASC LIMIT 10`,
      [scopes],
    );
    const clientsPromise = this.pool.query<{ client: string; count: number }>(
      `SELECT s.client, COUNT(*)::int AS count
       FROM memory_items m JOIN memory_sources s ON s.memory_id = m.id
       WHERE m.scope = ANY($1::text[])
       GROUP BY s.client ORDER BY count DESC, s.client ASC LIMIT 10`,
      [scopes],
    );
    const conflictsPromise = this.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM memory_conflict_groups WHERE scope=ANY($1::text[]) AND status='unresolved'`, [scopes]);
    const [summaryRes, scopesRes, topicsRes, clientsRes, conflictsRes] = await Promise.all([summaryPromise, scopesPromise, topicsPromise, clientsPromise, conflictsPromise]);
    const s = summaryRes.rows[0];
    return {
      total: s?.total ?? 0,
      byStatus: {
        proposed: s?.proposed ?? 0,
        confirmed: s?.confirmed ?? 0,
        rejected: s?.rejected ?? 0,
        superseded: s?.superseded ?? 0,
        expired: s?.expired ?? 0,
      },
      byHorizon: {
        short: s?.short ?? 0,
        medium: s?.medium ?? 0,
        long: s?.long ?? 0,
      },
      byKind: {
        fact: s?.fact ?? 0,
        preference: s?.preference ?? 0,
        episode: s?.episode ?? 0,
        goal: s?.goal ?? 0,
        procedure: s?.procedure ?? 0,
        hypothesis: s?.hypothesis ?? 0,
      },
      byScope: scopesRes.rows,
      topTopics: topicsRes.rows,
      topClients: clientsRes.rows,
      expiredCount: s?.expired_count ?? 0,
      expiringSoonCount: s?.expiring_soon_count ?? 0,
      reviewDueCount: s?.review_due_count ?? 0,
      reviewUpcomingCount: s?.review_upcoming_count ?? 0,
      unresolvedConflictCount: conflictsRes.rows[0]?.count ?? 0,
      missingEvidenceCount: s?.missing_evidence_count ?? 0,
      lastUpdatedAt: s?.last_updated_at ? s.last_updated_at.toISOString() : null,
    };
  }

  async ensureEmbeddingProfile(provider: string, model: string, dimensions: number): Promise<string> {
    const result = await this.pool.query<{ id: string }>(
      `INSERT INTO embedding_profiles (provider, model, dimensions)
       VALUES ($1, $2, $3)
       ON CONFLICT (provider, model, dimensions) DO UPDATE SET model = EXCLUDED.model
       RETURNING id`,
      [provider, model, dimensions],
    );
    return result.rows[0]!.id;
  }

  async setMemoryEmbedding(id: string, profileId: string, vector: number[], fence: { revision: number; inputSha256: string; modelFingerprint: string }): Promise<boolean> {
    const literal = `[${vector.join(',')}]`;
    const result = await this.pool.query(
      `UPDATE memory_items
       SET embedding_profile_id = $2, embedding = $3::vector,
           embedding_input_sha256=$5, embedding_revision=$6,
           embedding_model_fingerprint=$7, embedding_status='ready'
       WHERE id=$1 AND revision=$4
         AND encode(digest(topic || ': ' || content,'sha256'),'hex')=$5`,
      [id, profileId, literal, fence.revision, fence.inputSha256,
        fence.revision, fence.modelFingerprint],
    );
    return Boolean(result.rowCount);
  }

  async listMemoriesMissingEmbedding(
    profileId: string,
    scopes: string[],
    limit: number,
    modelFingerprint: string,
  ): Promise<Array<{ id: string; topic: string; content: string; revision: number; inputSha256: string }>> {
    const result = await this.pool.query<{ id: string; topic: string; content: string; revision: number; input_sha256: string }>(
      `SELECT id, topic, content, revision, encode(digest(topic || ': ' || content,'sha256'),'hex') AS input_sha256
       FROM memory_items
       WHERE scope = ANY($2::text[])
         AND status IN ('proposed', 'confirmed')
         AND (embedding IS NULL OR embedding_profile_id IS DISTINCT FROM $1
           OR embedding_input_sha256 IS DISTINCT FROM encode(digest(topic || ': ' || content,'sha256'),'hex')
           OR embedding_revision IS DISTINCT FROM revision
           OR embedding_model_fingerprint IS DISTINCT FROM $4)
       ORDER BY updated_at DESC
       LIMIT $3`,
      [profileId, scopes, limit, modelFingerprint],
    );
    return result.rows.map(({ input_sha256, ...row }) => ({ ...row, inputSha256: input_sha256 }));
  }

  async listChunksMissingEmbedding(profileId: string, scopes: string[], limit: number, modelFingerprint: string) {
    const result = await this.pool.query<{ id: string; document_id: string; generation: number; text_content: string; input_sha256: string }>(
      `SELECT c.id,c.document_id,d.generation,c.text_content,c.content_sha256 AS input_sha256
       FROM document_chunks c JOIN documents d ON d.id=c.document_id
       WHERE d.scope=ANY($2::text[])
         AND (c.embedding IS NULL OR c.embedding_profile_id IS DISTINCT FROM $1
           OR c.embedding_input_sha256 IS DISTINCT FROM c.content_sha256
           OR c.embedding_generation IS DISTINCT FROM d.generation
           OR c.embedding_model_fingerprint IS DISTINCT FROM $4)
       ORDER BY d.created_at,c.document_id,c.ordinal,c.id LIMIT $3`, [profileId, scopes, limit, modelFingerprint]);
    return result.rows.map(({ document_id, text_content, input_sha256, ...row }) => ({
      ...row, documentId: document_id, textContent: text_content, inputSha256: input_sha256.trim(),
    }));
  }

  async setChunkEmbedding(id: string, profileId: string, vector: number[], fence: { generation: number; inputSha256: string; modelFingerprint: string }): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE document_chunks c SET embedding_profile_id=$2,embedding=$3::vector,
         embedding_input_sha256=$5,embedding_generation=$4,embedding_model_fingerprint=$6,embedding_status='ready'
       FROM documents d WHERE c.id=$1 AND d.id=c.document_id AND d.generation=$4
         AND c.content_sha256=$5 AND encode(digest(c.text_content,'sha256'),'hex')=$5`,
      [id, profileId, `[${vector.join(',')}]`, fence.generation, fence.inputSha256, fence.modelFingerprint]);
    return Boolean(result.rowCount);
  }

  async search(query: string, limit: number, scopes: string[], embedding?: SearchEmbedding): Promise<MemoryRecord[]> {
    if (embedding) {
      const literal = `[${embedding.vector.join(',')}]`;
      const term = escapeIlikeTerm(query);
      const result = await this.pool.query<DbRow>(
        `SELECT ${columns} FROM memory_items m
         JOIN memory_sources s ON s.memory_id = m.id
         WHERE m.status = 'confirmed' AND m.scope = ANY($3::text[])
           AND m.valid_from <= now()
           AND (m.valid_until IS NULL OR m.valid_until > now())
           AND (
             m.search_vector @@ websearch_to_tsquery('simple', $1)
             OR m.content ILIKE '%' || $1 || '%' ESCAPE '\\'
             OR (m.embedding_profile_id = $5 AND m.embedding IS NOT NULL AND m.embedding_status='ready' AND m.embedding_revision=m.revision AND m.embedding_input_sha256=encode(digest(m.topic || ': ' || m.content,'sha256'),'hex') AND ($6::text IS NULL OR m.embedding_model_fingerprint=$6) AND 1.0-(m.embedding <=> $4::vector) >= $7)
           )
         ORDER BY (
           0.4 * LEAST(1.0, ts_rank(m.search_vector, websearch_to_tsquery('simple', $1)) + CASE WHEN m.content ILIKE '%' || $1 || '%' ESCAPE '\\' THEN 0.25 ELSE 0 END)
           + 0.6 * CASE WHEN m.embedding_profile_id = $5 AND m.embedding IS NOT NULL AND m.embedding_status='ready' AND m.embedding_revision=m.revision AND m.embedding_input_sha256=encode(digest(m.topic || ': ' || m.content,'sha256'),'hex') AND ($6::text IS NULL OR m.embedding_model_fingerprint=$6) AND 1.0-(m.embedding <=> $4::vector) >= $7 THEN GREATEST(0.0, 1.0 - (m.embedding <=> $4::vector)) ELSE 0.0 END
         ) DESC, m.created_at DESC
         LIMIT $2`,
        [term, limit, scopes, literal, embedding.profileId, embedding.modelFingerprint ?? null, embedding.minSimilarity ?? 0.7],
      );
      return result.rows.map(toRecord);
    }

    const term = escapeIlikeTerm(query);
    const result = await this.pool.query<DbRow>(
      `SELECT ${columns} FROM memory_items m
       JOIN memory_sources s ON s.memory_id = m.id
       WHERE m.status = 'confirmed' AND m.scope = ANY($3::text[])
         AND m.valid_from <= now()
         AND (m.valid_until IS NULL OR m.valid_until > now())
         AND (m.search_vector @@ websearch_to_tsquery('simple', $1)
              OR m.content ILIKE '%' || $1 || '%' ESCAPE '\\')
       ORDER BY ts_rank(m.search_vector, websearch_to_tsquery('simple', $1)) DESC, m.created_at DESC
       LIMIT $2`, [term, limit, scopes],
    );
    return result.rows.map(toRecord);
  }

  async addEvidenceSource(id: string, scopes: string[], source: EvidenceSourceRequest, actorClient: string): Promise<string | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const memory = await client.query<{ scope: string }>('SELECT scope FROM memory_items WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [id, scopes]);
      if (!memory.rowCount) { await client.query('ROLLBACK'); return null; }
      const scope = memory.rows[0]!.scope;
      if (source.documentId) {
        const exactChunk = await client.query(
          `SELECT 1 FROM document_versions v JOIN document_version_chunks c
             ON c.document_id=v.document_id AND c.generation=v.generation
           WHERE v.document_id=$1 AND v.generation=$2 AND c.chunk_id=$3 AND v.scope=$4 AND v.status='available'`,
          [source.documentId, source.documentGeneration, source.documentChunkId, scope]);
        if (!exactChunk.rowCount) throw new Error('evidence_document_version_unavailable');
      }
      const sourceFingerprint = createHash('sha256').update(JSON.stringify({ scope, type: source.type, client: actorClient,
        sourceIdentity: source.sourceIdentity ?? null, sourceVersion: source.sourceVersion ?? null,
        locator: canonicalJson(source.locator), excerpt: source.excerpt?.normalize('NFKC').replace(/\s+/g, ' ').trim() ?? null,
        capturedAt: source.capturedAt ?? null, documentId: source.documentId ?? null,
        documentGeneration: source.documentGeneration ?? null, documentChunkId: source.documentChunkId ?? null })).digest('hex');
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO evidence_sources(source_type,scope,client,source_identity,source_version,locator,excerpt,excerpt_sha256,captured_at,
           source_fingerprint,
           document_id,document_generation,document_chunk_id)
         VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,CASE WHEN $7::text IS NULL THEN NULL ELSE encode(digest($7,'sha256'),'hex') END,$8,$9,$10,$11,$12)
         ON CONFLICT(source_fingerprint) WHERE source_fingerprint IS NOT NULL DO NOTHING RETURNING id`,
        [source.type, scope, actorClient, source.sourceIdentity ?? null, source.sourceVersion ?? null, JSON.stringify(source.locator), source.excerpt ?? null,
          source.capturedAt ?? null, sourceFingerprint, source.documentId ?? null, source.documentGeneration ?? null, source.documentChunkId ?? null]);
      const sourceId = inserted.rows[0]?.id ?? (await client.query<{ id: string }>('SELECT id FROM evidence_sources WHERE source_fingerprint=$1', [sourceFingerprint])).rows[0]?.id;
      if (!sourceId) throw new Error('evidence_source_conflict_unresolved');
      const link = await client.query('INSERT INTO memory_evidence(memory_id,source_id,linked_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [id, sourceId, actorClient]);
      if (link.rowCount) await client.query(`INSERT INTO memory_audit(actor_client,action,memory_id,target_id,metadata)
        VALUES($1,'link_evidence',$2,$3,jsonb_build_object('source_type',$4::text,'document_linked',$5::boolean))`,
        [actorClient, id, sourceId, source.type, Boolean(source.documentId)]);
      await client.query('COMMIT');
      return sourceId;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async openMemoryConflict(memoryIds: string[], scopes: string[], actorClient: string, note: string): Promise<string | null> {
    if (memoryIds.length < 2 || new Set(memoryIds).size !== memoryIds.length) throw new Error('invalid_conflict_members');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const members = await client.query<{ id: string; scope: string }>(
        `SELECT id,scope FROM memory_items WHERE id=ANY($1::uuid[]) AND scope=ANY($2::text[])
          AND status IN ('proposed','confirmed') ORDER BY id FOR UPDATE`, [memoryIds, scopes]);
      if (members.rowCount !== memoryIds.length || new Set(members.rows.map((row) => row.scope)).size !== 1) {
        await client.query('ROLLBACK'); return null;
      }
      const scope = members.rows[0]!.scope;
      const group = await client.query<{ id: string }>(
        `INSERT INTO memory_conflict_groups(scope,opened_by,opening_note) VALUES($1,$2,$3) RETURNING id`, [scope, actorClient, note]);
      const groupId = group.rows[0]!.id;
      for (const member of members.rows) await client.query('INSERT INTO memory_conflict_members(group_id,memory_id) VALUES($1,$2)', [groupId, member.id]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
        VALUES($1,'open_conflict',$2,jsonb_build_object('member_count',$3::int,'scope',$4::text))`, [actorClient, groupId, memoryIds.length, scope]);
      await client.query('COMMIT');
      return groupId;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async listMemoryConflicts(scopes: string[], status?: 'unresolved' | 'resolved'): Promise<MemoryConflictRecord[]> {
    const result = await this.pool.query<{
      id: string; scope: string; status: 'unresolved' | 'resolved'; memory_ids: string[]; selected_memory_id: string | null;
      opening_note: string; resolution_note: string | null; selected_valid_from: Date | null; selected_valid_until: Date | null;
      created_at: Date; resolved_at: Date | null;
    }>(
      `SELECT g.id,g.scope,g.status,array_agg(m.memory_id ORDER BY m.memory_id) AS memory_ids,
        g.selected_memory_id,g.opening_note,g.resolution_note,g.selected_valid_from,g.selected_valid_until,g.created_at,g.resolved_at
       FROM memory_conflict_groups g JOIN memory_conflict_members m ON m.group_id=g.id
       WHERE g.scope=ANY($1::text[]) AND ($2::text IS NULL OR g.status=$2)
       GROUP BY g.id ORDER BY g.created_at DESC`, [scopes, status ?? null]);
    return result.rows.map((row) => ({ id: row.id, scope: row.scope, status: row.status, memoryIds: row.memory_ids,
      selectedMemoryId: row.selected_memory_id, note: row.resolution_note ?? row.opening_note,
      selectedValidFrom: row.selected_valid_from?.toISOString() ?? null, selectedValidUntil: row.selected_valid_until?.toISOString() ?? null,
      createdAt: row.created_at.toISOString(), resolvedAt: row.resolved_at?.toISOString() ?? null }));
  }

  async resolveMemoryConflict(groupId: string, selectedMemoryId: string, scopes: string[], actorClient: string, note: string, validFrom: string, validUntil: string | null): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const group = await client.query<{ scope: string; status: string }>(
        'SELECT scope,status FROM memory_conflict_groups WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [groupId, scopes]);
      if (!group.rowCount || group.rows[0]!.status !== 'unresolved') { await client.query('ROLLBACK'); return false; }
      const selected = await client.query<{ id: string }>(
        'SELECT i.id FROM memory_items i JOIN memory_conflict_members c ON c.memory_id=i.id WHERE c.group_id=$1 AND i.id=$2 AND i.scope=$3 FOR UPDATE',
        [groupId, selectedMemoryId, group.rows[0]!.scope]);
      if (!selected.rowCount) { await client.query('ROLLBACK'); return false; }
      // Preserve each competing claim's evidence on the selected memory while
      // leaving the original claim, its own links, and all audit rows intact.
      await client.query(
        `INSERT INTO evidence_sources(source_type,scope,client,source_identity,source_version,locator,excerpt,excerpt_sha256,captured_at,source_fingerprint)
         SELECT s.source_type,m.scope,s.client,s.reference,NULL,'{}'::jsonb,NULL,NULL,s.captured_at,
           encode(digest(concat_ws(E'\\x1f',m.scope,s.source_type,s.client,coalesce(s.reference,''),coalesce(s.captured_at::text,''),'legacy:'||s.id::text),'sha256'),'hex')
         FROM memory_conflict_members cm JOIN memory_items m ON m.id=cm.memory_id JOIN memory_sources s ON s.memory_id=m.id
         WHERE cm.group_id=$1
         ON CONFLICT(source_fingerprint) WHERE source_fingerprint IS NOT NULL DO NOTHING`, [groupId]);
      await client.query(
        `INSERT INTO memory_evidence(memory_id,source_id,linked_by)
         SELECT $2,es.id,$3 FROM memory_conflict_members cm JOIN memory_items m ON m.id=cm.memory_id
         JOIN memory_sources s ON s.memory_id=m.id JOIN evidence_sources es ON es.source_fingerprint=
           encode(digest(concat_ws(E'\\x1f',m.scope,s.source_type,s.client,coalesce(s.reference,''),coalesce(s.captured_at::text,''),'legacy:'||s.id::text),'sha256'),'hex')
         WHERE cm.group_id=$1 ON CONFLICT DO NOTHING`, [groupId, selectedMemoryId, actorClient]);
      await client.query(
        `INSERT INTO memory_evidence(memory_id,source_id,linked_by)
         SELECT $2,me.source_id,$3 FROM memory_conflict_members cm JOIN memory_evidence me ON me.memory_id=cm.memory_id
         WHERE cm.group_id=$1 AND cm.memory_id<>$2 ON CONFLICT DO NOTHING`, [groupId, selectedMemoryId, actorClient]);
      const superseded = await client.query<{ memory_id: string }>(
        `UPDATE memory_items i SET status='superseded',superseded_by=$2,revision=revision+1,updated_at=now(),
           embedding=NULL,embedding_profile_id=NULL,embedding_input_sha256=NULL,embedding_revision=NULL,embedding_model_fingerprint=NULL,embedding_status='pending'
         FROM memory_conflict_members c WHERE c.group_id=$1 AND c.memory_id=i.id AND i.id<>$2 RETURNING i.id AS memory_id`, [groupId, selectedMemoryId]);
      await client.query(
        `UPDATE memory_items SET status='confirmed',superseded_by=NULL,valid_from=$2::timestamptz,valid_until=$3::timestamptz,
           revision=revision+1,updated_at=now(),embedding=NULL,embedding_profile_id=NULL,embedding_input_sha256=NULL,embedding_revision=NULL,embedding_model_fingerprint=NULL,embedding_status='pending'
         WHERE id=$1`, [selectedMemoryId, validFrom, validUntil]);
      for (const row of superseded.rows) await client.query("SELECT sapiens_record_memory_revision($1,$2,'conflict resolution: superseded')", [row.memory_id, actorClient]);
      await client.query("SELECT sapiens_record_memory_revision($1,$2,'conflict resolution: selected')", [selectedMemoryId, actorClient]);
      await client.query(`UPDATE memory_conflict_groups SET status='resolved',selected_memory_id=$2,selected_valid_from=$3::timestamptz,
        selected_valid_until=$4::timestamptz,resolution_note=$5,resolved_by=$6,resolved_at=now() WHERE id=$1`,
        [groupId, selectedMemoryId, validFrom, validUntil, note, actorClient]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,memory_id,target_id,metadata)
        VALUES($1,'resolve_conflict',$2,$3,jsonb_build_object('member_count',$4::int))`, [actorClient, selectedMemoryId, groupId, superseded.rows.length + 1]);
      await client.query('COMMIT');
      return true;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  /** Safe recall without a query; unlike administrative list, always current. */
  async recent(limit: number, scopes: string[]): Promise<MemoryRecord[]> {
    const result = await this.pool.query<DbRow>(
      `SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id = m.id
       WHERE m.scope = ANY($1::text[]) AND m.status = 'confirmed'
         AND m.valid_from <= now() AND (m.valid_until IS NULL OR m.valid_until > now())
       ORDER BY m.updated_at DESC, m.id ASC LIMIT $2`,
      [scopes, limit],
    );
    return result.rows.map(toRecord);
  }

  async export(scopes: string[]): Promise<MemoryRecord[]> {
    const result = await this.pool.query<DbRow>(
      `SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id = m.id
       WHERE m.scope = ANY($1::text[]) ORDER BY m.created_at, m.id`, [scopes],
    );
    return result.rows.map(toRecord);
  }

  async correct(id: string, correction: MemoryCorrection, actorClient: string, scopes: string[], options: MemoryMutationOptions = {}): Promise<MemoryRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const observed = await client.query<{ revision: number; status: string; valid_from: Date }>(
        'SELECT revision,status,valid_from FROM memory_items WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [id, scopes]);
      if (!observed.rows[0]) { await client.query('ROLLBACK'); return null; }
      if (options.expectedRevision !== undefined && observed.rows[0].revision !== options.expectedRevision) throw new MemoryRevisionConflict();
      if (observed.rows[0].status === 'confirmed' && options.ownerDirect !== true) throw new MemoryPermissionDenied('confirmed_edit_forbidden');
      const hasValidUntil = 'validUntil' in correction;
      if (correction.validUntil && Date.parse(correction.validUntil) <= observed.rows[0].valid_from.getTime()) {
        throw Object.assign(new Error('invalid_temporal_window'), { statusCode: 400 });
      }
      const updated = await client.query<{ content: string }>(
        `UPDATE memory_items SET
           content = COALESCE($2, content), horizon = COALESCE($3::memory_horizon, horizon),
           topic = COALESCE($4, topic), confidence = COALESCE($5, confidence),
           valid_until = CASE WHEN $6::boolean THEN $7::timestamptz ELSE valid_until END,
           status = CASE WHEN status = 'confirmed' AND NOT $9::boolean THEN 'proposed'::memory_status ELSE status END,
           revision = revision + 1, updated_at = now(), embedding=NULL, embedding_profile_id=NULL, embedding_input_sha256=NULL, embedding_revision=NULL, embedding_model_fingerprint=NULL, embedding_status='pending'
         WHERE id = $1 AND status NOT IN ('rejected', 'expired') AND scope = ANY($8::text[])
         RETURNING content`,
        [id, correction.content ?? null, correction.horizon ?? null, correction.topic ?? null, correction.confidence ?? null, hasValidUntil, correction.validUntil ?? null, scopes, options.ownerDirect === true],
      );
      if (!updated.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      await client.query(
        `SELECT sapiens_record_memory_revision($1,$2,'correction')`, [id, actorClient],
      );
      await client.query(
        `INSERT INTO memory_audit (actor_client, action, memory_id, target_id, metadata)
         VALUES ($1, 'correct', $2, $2, jsonb_build_object('previousRevision',$3::int,'resultingRevision',$4::int,'ownerDirect',$5::boolean))`, [actorClient, id, observed.rows[0].revision, observed.rows[0].revision + 1, options.ownerDirect === true],
      );
      const result = await client.query<DbRow>(
        `SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id = m.id WHERE m.id = $1`, [id],
      );
      await client.query('COMMIT');
      return result.rows[0] ? toRecord(result.rows[0]) : null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateMemoryReview(id: string, action: 'reconfirm' | 'postpone' | 'disable', reviewDueAt: string | undefined, actorClient: string, scopes: string[], options: MemoryMutationOptions): Promise<MemoryRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const observed = await client.query<{ revision:number; scope:string; horizon:MemoryRecord['horizon']; status:string; valid_until:Date|null; review_due_at:Date|null }>(
        'SELECT revision,scope,horizon,status,valid_until,review_due_at FROM memory_items WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [id, scopes]);
      if (!observed.rowCount || observed.rows[0]!.status !== 'confirmed') { await client.query('ROLLBACK'); return null; }
      const row = observed.rows[0]!;
      if (options.expectedRevision !== undefined && row.revision !== options.expectedRevision) throw new MemoryRevisionConflict();
      let nextReview: string | null = null;
      if (action === 'postpone') {
        if (!reviewDueAt || Date.parse(reviewDueAt) <= Date.now()) throw new Error('review_due_must_be_future');
        nextReview = reviewDueAt;
      } else if (action === 'reconfirm') {
        const policy = await client.query<{ review_days:number|null }>('SELECT review_days FROM memory_horizon_policies WHERE scope=$1 AND horizon=$2', [row.scope, row.horizon]);
        const days = policy.rows[0]?.review_days ?? null;
        if (days === null) throw new Error('memory_review_policy_disabled');
        nextReview = new Date(Date.now() + days * 86_400_000).toISOString();
      }
      if (nextReview && row.valid_until && Date.parse(nextReview) >= row.valid_until.getTime()) throw new Error('review_after_memory_expiry');
      await client.query(
        `UPDATE memory_items SET review_due_at=$2::timestamptz,revision=revision+1,updated_at=now(),
           embedding_revision=CASE WHEN embedding IS NOT NULL THEN revision+1 ELSE embedding_revision END
         WHERE id=$1`, [id, nextReview]);
      await client.query('SELECT sapiens_record_memory_revision($1,$2,$3)', [id, actorClient, `review reminder ${action}`]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,memory_id,target_id,metadata)
        VALUES($1,'review_reminder',$2,$2,jsonb_build_object('action',$3::text,'previousDueAt',$4::timestamptz,'nextDueAt',$5::timestamptz,'revision',$6::int))`,
        [actorClient, id, action, row.review_due_at, nextReview, row.revision + 1]);
      const result = await client.query<DbRow>(`SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id=m.id WHERE m.id=$1`, [id]);
      await client.query('COMMIT');
      return result.rows[0] ? toRecord(result.rows[0]) : null;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async forget(id: string, actorClient: string, scopes: string[]): Promise<DeletionReceipt | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const observed = await client.query<{ scope: string }>(
        'SELECT scope FROM memory_items WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [id, scopes]);
      if (!observed.rows[0]) {
        const prior = await client.query<DeletionDbRow>(`SELECT id,target_kind,target_id,scope,current_store_status,
          original_status,backup_status,requested_at,to_char(requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,completed_at FROM deletion_operations
          WHERE target_kind='memory' AND target_id=$1 AND scope=ANY($2::text[])`, [id, scopes]);
        if (prior.rows[0]) { await client.query('COMMIT'); return toDeletionReceipt(prior.rows[0], true); }
        await client.query('ROLLBACK');
        return null;
      }
      const operation = await client.query<DeletionDbRow>(`INSERT INTO deletion_operations
        (target_kind,target_id,scope,actor_client,current_store_status,original_status,backup_status,completed_at)
        VALUES('memory',$1,$2,$3,'complete','not_applicable','retained_until_expiry',now())
        RETURNING id,target_kind,target_id,scope,current_store_status,original_status,backup_status,requested_at,to_char(requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,completed_at`,
      [id, observed.rows[0]!.scope, actorClient]);
      await client.query('DELETE FROM memory_items WHERE id=$1 AND scope=$2', [id, observed.rows[0]!.scope]);
      await client.query(
        `INSERT INTO memory_audit (actor_client, action, target_id, metadata)
         VALUES ($1, 'forget', $2, jsonb_build_object('deletionOperationId',$3::uuid,'scope',$4::text,'backupStatus','retained_until_expiry'))`,
        [actorClient, id, operation.rows[0]!.id, observed.rows[0]!.scope],
      );
      await client.query('COMMIT');
      return toDeletionReceipt(operation.rows[0]!);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getDeletionReceipt(id: string, scopes: string[]): Promise<DeletionReceipt | null> {
    const result = await this.pool.query<DeletionDbRow>(`SELECT id,target_kind,target_id,scope,current_store_status,
      original_status,backup_status,requested_at,to_char(requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,completed_at FROM deletion_operations WHERE id=$1 AND scope=ANY($2::text[])`, [id, scopes]);
    return result.rows[0] ? toDeletionReceipt(result.rows[0]) : null;
  }

  async listDeletionEvents(after: string, scopes: string[], limit: number): Promise<{ items: DeletionReceipt[]; nextCursor: string }> {
    let cursorTime: string | null = null;
    let cursorId: string | null = null;
    if (after) {
      try {
        const decoded: unknown = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
        if (Buffer.from(after, 'base64url').toString('base64url') !== after || !Array.isArray(decoded) || decoded.length !== 2 ||
            typeof decoded[0] !== 'string' || !Number.isFinite(Date.parse(decoded[0])) || typeof decoded[1] !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decoded[1])) throw new Error();
        [cursorTime, cursorId] = decoded as [string, string];
      } catch { throw new Error('invalid_deletion_cursor'); }
    }
    const result = await this.pool.query<DeletionDbRow>(`SELECT id,target_kind,target_id,scope,current_store_status,
      original_status,backup_status,requested_at,to_char(requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,completed_at FROM deletion_operations
      WHERE scope=ANY($1::text[]) AND ($2::timestamptz IS NULL OR (requested_at,id)>($2::timestamptz,$3::uuid))
      ORDER BY requested_at,id LIMIT $4`, [scopes, cursorTime, cursorId, limit]);
    const items = result.rows.map((row) => toDeletionReceipt(row));
    return { items, nextCursor: items.at(-1)?.cursor ?? after };
  }

  async listScopeChanges(scope: string, kind: ChangeKind, after: string, limit: number, retentionDays: number): Promise<ScopeChangePage> {
    if (!scope || scope.length > 240 || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new Error('invalid_change_feed_request');
    const requestedSequence = after ? decodeScopeChangeCursor(after, scope, kind) : null;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO scope_change_counters(scope,target_kind,last_sequence,earliest_sequence)
        VALUES($1,$2,0,1) ON CONFLICT(scope,target_kind) DO NOTHING`, [scope, kind]);
      const counter = await client.query<{ last_sequence: string; earliest_sequence: string }>(
        'SELECT last_sequence,earliest_sequence FROM scope_change_counters WHERE scope=$1 AND target_kind=$2 FOR UPDATE', [scope, kind]);
      const state = counter.rows[0]!;
      await client.query(`DELETE FROM scope_change_events WHERE scope=$1 AND target_kind=$2
        AND created_at < clock_timestamp()-make_interval(days=>$3::int)`, [scope, kind, retentionDays]);
      const available = await client.query<{ earliest: string | null }>(
        'SELECT min(sequence)::text AS earliest FROM scope_change_events WHERE scope=$1 AND target_kind=$2', [scope, kind]);
      const lastSequence = Number(state.last_sequence);
      const earliestSequence = available.rows[0]?.earliest === null || !available.rows[0]
        ? lastSequence + 1 : Number(available.rows[0].earliest);
      await client.query('UPDATE scope_change_counters SET earliest_sequence=$3 WHERE scope=$1 AND target_kind=$2', [scope, kind, earliestSequence]);
      if (requestedSequence === null) {
        await client.query('COMMIT');
        return { resyncRequired: true, reason: 'initial_sync', snapshotCursor: encodeScopeChangeCursor(scope, kind, lastSequence) };
      }
      if (requestedSequence > lastSequence) throw new Error('invalid_change_cursor');
      if (requestedSequence < earliestSequence - 1) {
        await client.query('COMMIT');
        return { resyncRequired: true, reason: 'cursor_expired', snapshotCursor: encodeScopeChangeCursor(scope, kind, lastSequence) };
      }
      const events = await client.query<{ sequence: string; target_id: string; action: 'upsert' | 'delete'; revision: number; created_at: Date }>(
        `SELECT sequence,target_id,action,revision,created_at FROM scope_change_events
         WHERE scope=$1 AND target_kind=$2 AND sequence>$3 ORDER BY sequence LIMIT $4`, [scope, kind, requestedSequence, limit]);
      const items: ScopeChangeEvent[] = events.rows.map((row) => ({ scope, kind, sequence: Number(row.sequence),
        cursor: encodeScopeChangeCursor(scope, kind, Number(row.sequence)), targetId: row.target_id, action: row.action,
        revision: row.revision, changedAt: row.created_at.toISOString() }));
      await client.query('COMMIT');
      return { resyncRequired: false, items, nextCursor: items.at(-1)?.cursor ?? after };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async pruneExpiredScopeChanges(retentionDays: number): Promise<number> {
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) throw new Error('invalid_change_feed_retention');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Match listScopeChanges lock ordering (counter before events) so a poll
      // and the global retention sweep cannot deadlock while pruning a scope.
      const affected = await client.query<{ scope: string; target_kind: ChangeKind }>(
        `SELECT c.scope,c.target_kind FROM scope_change_counters c
         WHERE EXISTS (SELECT 1 FROM scope_change_events e WHERE e.scope=c.scope AND e.target_kind=c.target_kind
           AND e.created_at < clock_timestamp()-make_interval(days=>$1::int))
         ORDER BY c.scope,c.target_kind FOR UPDATE OF c`, [retentionDays]);
      const deleted = await client.query(`DELETE FROM scope_change_events WHERE created_at < clock_timestamp()-make_interval(days=>$1::int)`, [retentionDays]);
      for (const counter of affected.rows) {
        await client.query(`UPDATE scope_change_counters c SET earliest_sequence=COALESCE(
          (SELECT min(e.sequence) FROM scope_change_events e WHERE e.scope=c.scope AND e.target_kind=c.target_kind),c.last_sequence+1)
          WHERE c.scope=$1 AND c.target_kind=$2`, [counter.scope, counter.target_kind]);
      }
      await client.query('COMMIT');
      return deleted.rowCount ?? 0;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async transition(id: string, status: 'confirmed' | 'rejected', actorClient: string, scopes: string[], options: MemoryMutationOptions = {}): Promise<MemoryRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const observed = await client.query<{ revision: number; status: string; scope: string }>(
        'SELECT revision,status,scope FROM memory_items WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [id, scopes]);
      if (!observed.rows[0]) { await client.query('ROLLBACK'); return null; }
      if (options.expectedRevision !== undefined && observed.rows[0].revision !== options.expectedRevision) throw new MemoryRevisionConflict();
      const updated = await client.query(
        `UPDATE memory_items SET status = $2, revision = revision + 1, updated_at = now(), embedding=NULL, embedding_profile_id=NULL, embedding_input_sha256=NULL, embedding_revision=NULL, embedding_model_fingerprint=NULL, embedding_status='pending'
         WHERE id = $1 AND status = 'proposed' AND scope = ANY($3::text[])
         RETURNING id, content`, [id, status, scopes],
      );
      if (!updated.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      await client.query(
        `INSERT INTO memory_audit (actor_client, action, memory_id, target_id, metadata)
         VALUES ($1, $2, $3, $3, jsonb_build_object('reviewedRevision',$4::int,'resultingRevision',$5::int))`,
        [actorClient, status === 'confirmed' ? 'confirm' : 'reject', id, observed.rows[0].revision, observed.rows[0].revision + 1],
      );
      if (status === 'rejected' && options.feedback) await client.query(
        `INSERT INTO memory_feedback(scope,client,kind,label,memory_id,note)
         VALUES($1,$2,'rejection',$3,$4,$5)`,
        [observed.rows[0].scope, actorClient, options.feedback.label, id, options.feedback.note ?? null]);
      await client.query(
        `SELECT sapiens_record_memory_revision($1,$2,$3)`,
        [id, actorClient, status],
      );
      const result = await client.query<DbRow>(
        `SELECT ${columns} FROM memory_items m JOIN memory_sources s ON s.memory_id = m.id WHERE m.id = $1`, [id],
      );
      await client.query('COMMIT');
      return result.rows[0] ? toRecord(result.rows[0]) : null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async recordRetrievalFeedback(input: { scope: string; label: 'irrelevant' | 'missing' | 'outdated' | 'wrong_scope' | 'other'; memoryId?: string; queryFingerprint: string; note?: string }, scopes: string[], actorClient: string): Promise<string | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (input.memoryId) {
        const memory = await client.query('SELECT id FROM memory_items WHERE id=$1 AND scope=$2 AND scope=ANY($3::text[])', [input.memoryId, input.scope, scopes]);
        if (!memory.rowCount) { await client.query('ROLLBACK'); return null; }
      }
      if (!scopes.includes(input.scope)) { await client.query('ROLLBACK'); return null; }
      const result = await client.query<{ id: string }>(
        `INSERT INTO memory_feedback(scope,client,kind,label,memory_id,note,query_fingerprint)
         VALUES($1,$2,'retrieval',$3,$4,$5,$6) RETURNING id`,
        [input.scope, actorClient, input.label, input.memoryId ?? null, input.note ?? null, input.queryFingerprint]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,memory_id,target_id,metadata)
        VALUES($1,'retrieval_feedback',$2,$3,jsonb_build_object('label',$4::text,'has_memory_id',$5::boolean))`,
        [actorClient, input.memoryId ?? null, result.rows[0]!.id, input.label, Boolean(input.memoryId)]);
      await client.query('COMMIT');
      return result.rows[0]!.id;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async listFeedback(scopes: string[], limit: number): Promise<MemoryFeedbackRecord[]> {
    const result = await this.pool.query<{ id:string; scope:string; client:string; kind:'rejection'|'retrieval'; label:string; memory_id:string|null; note:string|null; query_fingerprint:string|null; created_at:Date; retention_until:Date }>(
      `SELECT id,scope,client,kind,label,memory_id,note,query_fingerprint,created_at,retention_until FROM memory_feedback
       WHERE scope=ANY($1::text[]) AND retention_until>now() ORDER BY created_at DESC,id DESC LIMIT $2`, [scopes, limit]);
    return result.rows.map((row) => ({ id: row.id, scope: row.scope, client: row.client, kind: row.kind, label: row.label,
      memoryId: row.memory_id, note: row.note, queryFingerprint: row.query_fingerprint?.trim() ?? null,
      createdAt: row.created_at.toISOString(), retentionUntil: row.retention_until.toISOString() }));
  }

  private async writeDocument(client: PoolClient, input: DocumentRegistration): Promise<DocumentRecord> {
    const result = await client.query<{
      id: string; title: string; mime_type: string; content_sha256: string; blob_key: string;
      scope: string; status: string; created_at: Date; generation: number; original_byte_length: string | null; extraction_error_code: string | null;
    }>(
      `INSERT INTO documents (title, mime_type, content_sha256, blob_key, scope, status, original_byte_length)
       VALUES ($1, $2, $3, $4, $5, 'registered', $6)
       ON CONFLICT (scope, content_sha256) DO UPDATE SET title = EXCLUDED.title
       RETURNING id, title, mime_type, content_sha256, blob_key, scope, status, created_at, generation, original_byte_length, extraction_error_code`,
      [input.title, input.mimeType, input.contentSha256, input.blobKey, input.scope, input.originalByteLength ?? null],
    );
    const row = result.rows[0]!;
    await client.query(
      `INSERT INTO memory_audit (actor_client, action, target_id, metadata)
       VALUES ($1, 'register_document', $2, jsonb_build_object('scope', $3::text))`,
      [input.actorClient, row.id, input.scope],
    );
    return { id: row.id, title: row.title, mimeType: row.mime_type, contentSha256: row.content_sha256.trim(),
      blobKey: row.blob_key, scope: row.scope, status: row.status, createdAt: row.created_at.toISOString(), generation: row.generation,
      ...(row.original_byte_length ? { originalByteLength: Number(row.original_byte_length) } : {}), extractionErrorCode: row.extraction_error_code };
  }

  /** Metadata registration for administrative compatibility; HTTP uses the durable path below. */
  async registerDocument(input: DocumentRegistration): Promise<DocumentRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const document = await this.writeDocument(client, input);
      await client.query('COMMIT');
      return document;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async registerDocumentWithJob(input: DocumentRegistration, publish: () => Promise<void>): Promise<{ document: DocumentRecord; jobId: string }> {
    const client = await this.pool.connect();
    const key = physicalBlobKey(input.blobKey);
    let locked = false;
    let barrier = false;
    let transaction = false;
    let destroy = false;
    try {
      // The session lock spans the durable cleanup intent and publication.
      // No second pool connection is needed while this lock is held.
      await client.query('SELECT pg_advisory_lock_shared($1)', [DOCUMENT_STORAGE_BARRIER_KEY]);
      barrier = true;
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, $2))', [key, BLOB_LOCK_HASH_SEED]);
      locked = true;
      const cleanup = await client.query<{ id: string }>(
        `INSERT INTO jobs (kind,payload) VALUES ('blob_cleanup',$1::jsonb) RETURNING id`,
        [JSON.stringify({ blobKey: input.blobKey, scope: input.scope })],
      );
      await client.query('BEGIN');
      transaction = true;
      await publish();
      const document = await this.writeDocument(client, input);
      const job = await client.query<{ id: string }>(
        `INSERT INTO jobs (kind,payload,deduplication_key)
         VALUES ('document_ingest',$1::jsonb,$2)
         ON CONFLICT (deduplication_key) WHERE deduplication_key IS NOT NULL
         DO UPDATE SET deduplication_key = EXCLUDED.deduplication_key RETURNING id`,
        [JSON.stringify({ documentId: document.id, scope: document.scope, generation: document.generation }),
          `document_ingest:${document.id}:${document.generation}`],
      );
      // An existing legacy record keeps its original reference. In that case,
      // the durable intent removes only the unused newly published v2 copy.
      if (document.blobKey === input.blobKey) {
        await client.query(`UPDATE jobs SET status='cancelled',lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`, [cleanup.rows[0]!.id]);
      }
      await client.query('COMMIT');
      transaction = false;
      return { document, jobId: job.rows[0]!.id };
    } catch (error) {
      if (transaction) await client.query('ROLLBACK');
      // The committed cleanup intent survives a failed/abandoned publication.
      throw error;
    } finally {
      if (locked) {
        try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, $2))', [key, BLOB_LOCK_HASH_SEED]); }
        catch { destroy = true; }
      }
      if (barrier) {
        try { await client.query('SELECT pg_advisory_unlock_shared($1)', [DOCUMENT_STORAGE_BARRIER_KEY]); }
        catch { destroy = true; }
      }
      client.release(destroy);
    }
  }

  async getDocument(id: string, scopes: string[]): Promise<DocumentRecord | null> {
    const res = await this.pool.query<{
      id: string; title: string; mime_type: string; content_sha256: string;
      blob_key: string; scope: string; status: string; created_at: Date; generation: number; original_byte_length: string | null; extraction_error_code: string | null;
      parser_id: string | null; ocr_status: 'not_used' | 'complete' | 'low_confidence' | 'unavailable' | null; lexical_chunk_count: string; embedded_chunk_count: string; cursor_created_at: string;
    }>(
      `SELECT d.id, d.title, d.mime_type, d.content_sha256, d.blob_key, d.scope, d.status, d.created_at, d.generation, d.original_byte_length, d.extraction_error_code,
              v.parser_id, v.ocr_status,
              (SELECT count(*) FROM document_chunks c WHERE c.document_id=d.id)::text AS lexical_chunk_count,
              (SELECT count(*) FROM document_chunks c WHERE c.document_id=d.id AND c.embedding IS NOT NULL AND c.embedding_status='ready' AND c.embedding_generation=d.generation AND c.embedding_input_sha256=c.content_sha256)::text AS embedded_chunk_count,
              to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
       FROM documents d LEFT JOIN document_versions v ON v.document_id=d.id AND v.generation=d.generation AND v.status='available'
       WHERE d.id = $1 AND d.scope = ANY($2::text[])`,
      [id, scopes],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      mimeType: row.mime_type,
      contentSha256: row.content_sha256.trim(),
      blobKey: row.blob_key,
      scope: row.scope,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      generation: row.generation,
      ...(row.original_byte_length ? { originalByteLength: Number(row.original_byte_length) } : {}),
      extractionErrorCode: row.extraction_error_code,
      parserId: row.parser_id,
      ocrStatus: row.ocr_status,
      lexicalChunkCount: Number(row.lexical_chunk_count),
      embeddedChunkCount: Number(row.embedded_chunk_count),
    };
  }

  async listDocuments(scopes: string[], limit: number, cursor?: { createdAt: string; id: string }): Promise<{ items: DocumentRecord[]; nextCursor: string | null }> {
    const res = await this.pool.query<{
      id: string; title: string; mime_type: string; content_sha256: string;
      blob_key: string; scope: string; status: string; created_at: Date; generation: number; original_byte_length: string | null; extraction_error_code: string | null;
      parser_id: string | null; ocr_status: 'not_used' | 'complete' | 'low_confidence' | 'unavailable' | null; lexical_chunk_count: string; embedded_chunk_count: string; cursor_created_at: string;
    }>(
      `SELECT d.id, d.title, d.mime_type, d.content_sha256, d.blob_key, d.scope, d.status, d.created_at, d.generation, d.original_byte_length, d.extraction_error_code,
              v.parser_id, v.ocr_status,
              (SELECT count(*) FROM document_chunks c WHERE c.document_id=d.id)::text AS lexical_chunk_count,
              (SELECT count(*) FROM document_chunks c WHERE c.document_id=d.id AND c.embedding IS NOT NULL AND c.embedding_status='ready' AND c.embedding_generation=d.generation AND c.embedding_input_sha256=c.content_sha256)::text AS embedded_chunk_count,
              to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
       FROM documents d LEFT JOIN document_versions v ON v.document_id=d.id AND v.generation=d.generation AND v.status='available'
       WHERE d.scope = ANY($1::text[]) AND ($2::timestamptz IS NULL OR (d.created_at,d.id) < ($2::timestamptz,$3::uuid))
       ORDER BY d.created_at DESC, d.id DESC LIMIT $4`,
      [scopes, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    );
    const hasMore = res.rows.length > limit;
    const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const items = rows.map((row) => ({
      id: row.id,
      title: row.title,
      mimeType: row.mime_type,
      contentSha256: row.content_sha256.trim(),
      blobKey: row.blob_key,
      scope: row.scope,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      generation: row.generation,
      ...(row.original_byte_length ? { originalByteLength: Number(row.original_byte_length) } : {}),
      extractionErrorCode: row.extraction_error_code,
      parserId: row.parser_id,
      ocrStatus: row.ocr_status,
      lexicalChunkCount: Number(row.lexical_chunk_count),
      embeddedChunkCount: Number(row.embedded_chunk_count),
    }));
    const last = rows.at(-1);
    return { items, nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ createdAt: last.cursor_created_at, id: last.id })).toString('base64url') : null };
  }

  async replaceDocumentChunks(
    documentId: string,
    chunks: Array<{ ordinal: number; textContent: string; sha256: string; locator: Record<string, unknown>; extractionQuality?: 'native' | 'ocr_high_confidence' | 'ocr_low_confidence'; embedding?: SearchEmbedding }>,
    status: string,
    fence: DocumentFence,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{ content_sha256: string; scope: string }>('SELECT id, content_sha256, scope FROM documents WHERE id=$1 AND generation=$2 FOR UPDATE', [documentId, fence.generation]);
      if (!current.rowCount) throw new Error('stale_document_generation');
      if (fence.job) await this.assertJobLease(client, fence.job);
      const priorVersion = await client.query<{ content_sha256: string; status: string }>(
        'SELECT content_sha256,status FROM document_versions WHERE document_id=$1 AND generation=$2', [documentId, fence.generation]);
      if (priorVersion.rowCount) {
        if (priorVersion.rows[0]!.content_sha256.trim() !== current.rows[0]!.content_sha256.trim()) throw new Error('document_version_hash_conflict');
        if (priorVersion.rows[0]!.status === 'tombstone') throw new Error('document_version_tombstoned');
        // The generation is immutable. Retries keep the exact same chunk IDs,
        // locators and hashes already committed by the first successful ingest.
        await client.query('UPDATE documents SET status=$2, extraction_error_code=NULL WHERE id=$1', [documentId, status]);
        await client.query('COMMIT');
        return;
      }
      await client.query(
        `INSERT INTO document_versions(document_id,generation,content_sha256,scope,parser_id,status,ocr_status)
         VALUES($1,$2,$3,$4,$5,'available',$6)`,
        [documentId, fence.generation, current.rows[0]!.content_sha256, current.rows[0]!.scope, fence.parserId ?? 'sapiens-chunker-v1', fence.ocrStatus ?? 'not_used'],
      );
      await client.query('DELETE FROM document_version_chunks WHERE document_id=$1 AND generation=$2', [documentId, fence.generation]);
      await client.query(`DELETE FROM document_chunks WHERE document_id = $1`, [documentId]);
      for (const chunk of chunks) {
        const vectorLiteral = chunk.embedding ? `[${chunk.embedding.vector.join(',')}]` : null;
        await client.query(
          `INSERT INTO document_chunks (document_id, ordinal, text_content, locator, content_sha256, embedding_profile_id, embedding)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::vector)`,
          [documentId, chunk.ordinal, chunk.textContent, JSON.stringify(chunk.locator), chunk.sha256, chunk.embedding?.profileId ?? null, vectorLiteral],
        );
        const saved = await client.query<{ id: string }>(
          'SELECT id FROM document_chunks WHERE document_id=$1 AND ordinal=$2 AND content_sha256=$3',
          [documentId, chunk.ordinal, chunk.sha256],
        );
        await client.query(
          `INSERT INTO document_version_chunks(document_id,generation,chunk_id,ordinal,text_content,locator,content_sha256,extraction_quality)
           VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
          [documentId, fence.generation, saved.rows[0]!.id, chunk.ordinal, chunk.textContent, JSON.stringify(chunk.locator), chunk.sha256, chunk.extractionQuality ?? 'native'],
        );
      }
      await client.query(`UPDATE documents SET status = $2, extraction_error_code=NULL WHERE id = $1`, [documentId, status]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async resolveDocumentVersion(id: string, generation: number, scopes: string[]): Promise<DocumentVersionCitation | null> {
    const version = await this.pool.query<{ content_sha256: string; parser_id: string; status: 'available' | 'tombstone'; ocr_status: 'not_used' | 'complete' | 'low_confidence' | 'unavailable' }>(
      `SELECT v.content_sha256,v.parser_id,v.status,v.ocr_status FROM document_versions v
       WHERE v.document_id=$1 AND v.generation=$2 AND v.scope=ANY($3::text[])`, [id, generation, scopes]);
    const row = version.rows[0];
    if (!row) {
      const known = await this.pool.query(
        `SELECT 1 FROM documents WHERE id=$1 AND scope=ANY($2::text[])
         UNION ALL SELECT 1 FROM document_versions WHERE document_id=$1 AND scope=ANY($2::text[]) LIMIT 1`, [id, scopes]);
      return known.rowCount ? { documentId: id, generation, status: 'unavailable' } : null;
    }
    if (row.status === 'tombstone') return { documentId: id, generation, status: 'tombstone' };
    const chunks = await this.pool.query<{ chunk_id: string; ordinal: number; text_content: string; locator: Record<string, unknown>; content_sha256: string }>(
      `SELECT chunk_id,ordinal,text_content,locator,content_sha256 FROM document_version_chunks
       WHERE document_id=$1 AND generation=$2 ORDER BY ordinal`, [id, generation]);
    return { documentId: id, generation, status: 'available', contentSha256: row.content_sha256.trim(), parserId: row.parser_id,
      ocrStatus: row.ocr_status,
      chunks: chunks.rows.map((c) => ({ chunkId: c.chunk_id, ordinal: c.ordinal, textContent: c.text_content, locator: c.locator, contentSha256: c.content_sha256.trim() })) };
  }

  async searchDocuments(query: string, limit: number, scopes: string[], embedding?: SearchEmbedding): Promise<DocumentChunkHit[]> {
    type HitRow = {
      chunk_id: string; document_id: string; document_title: string; scope: string;
      ordinal: number; generation: number; content_sha256: string; text_content: string; locator: Record<string, unknown>;
    };
    const res = embedding
      ? await this.pool.query<HitRow>(
        `SELECT c.id AS chunk_id, d.id AS document_id, d.title AS document_title, d.scope,
                c.ordinal, d.generation, c.content_sha256, c.text_content, c.locator
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.scope = ANY($3::text[])
           AND (
             c.search_vector @@ websearch_to_tsquery('simple', $1)
             OR c.text_content ILIKE '%' || $1 || '%'
             OR (c.embedding_profile_id = $5 AND c.embedding IS NOT NULL AND c.embedding_status='ready' AND c.embedding_generation=d.generation AND c.embedding_input_sha256=c.content_sha256 AND ($6::text IS NULL OR c.embedding_model_fingerprint=$6) AND 1.0-(c.embedding <=> $4::vector) >= $7)
           )
         ORDER BY (
           0.4 * LEAST(1.0, ts_rank(c.search_vector, websearch_to_tsquery('simple', $1)) + CASE WHEN c.text_content ILIKE '%' || $1 || '%' THEN 0.25 ELSE 0 END)
           + 0.6 * CASE WHEN c.embedding_profile_id = $5 AND c.embedding IS NOT NULL AND c.embedding_status='ready'
             AND c.embedding_generation=d.generation AND c.embedding_input_sha256=c.content_sha256 AND ($6::text IS NULL OR c.embedding_model_fingerprint=$6) AND 1.0-(c.embedding <=> $4::vector) >= $7
             THEN GREATEST(0.0, 1.0 - (c.embedding <=> $4::vector)) ELSE 0.0 END
         ) DESC, c.ordinal ASC
         LIMIT $2`,
        [query, limit, scopes, `[${embedding.vector.join(',')}]`, embedding.profileId, embedding.modelFingerprint ?? null, embedding.minSimilarity ?? 0.7],
      )
      : await this.pool.query<HitRow>(
        `SELECT c.id AS chunk_id, d.id AS document_id, d.title AS document_title, d.scope,
                c.ordinal, d.generation, c.content_sha256, c.text_content, c.locator
         FROM document_chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.scope = ANY($3::text[])
           AND (c.search_vector @@ websearch_to_tsquery('simple', $1)
                OR c.text_content ILIKE '%' || $1 || '%')
         ORDER BY ts_rank(c.search_vector, websearch_to_tsquery('simple', $1)) DESC, c.ordinal ASC
         LIMIT $2`,
        [query, limit, scopes],
      );
    return res.rows.map((row) => ({
      chunkId: row.chunk_id,
      documentId: row.document_id,
      documentTitle: row.document_title,
      scope: row.scope,
      ordinal: row.ordinal,
      generation: row.generation,
      contentSha256: row.content_sha256.trim(),
      textContent: row.text_content,
      locator: row.locator,
    }));
  }

  async deleteDocument(id: string, actorClient: string, scopes: string[]): Promise<DocumentDeletionResult | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const observed = await client.query<{ scope: string }>(
        'SELECT scope FROM documents WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [id, scopes]);
      if (!observed.rows[0]) {
      const prior = await client.query<DeletionDbRow>(`SELECT id,target_kind,target_id,scope,current_store_status,
          original_status,backup_status,requested_at,to_char(requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,completed_at FROM deletion_operations
          WHERE target_kind='document' AND target_id=$1 AND scope=ANY($2::text[])`, [id, scopes]);
        if (prior.rows[0]) { await client.query('COMMIT'); return { receipt: toDeletionReceipt(prior.rows[0], true), deleted: false }; }
        await client.query('ROLLBACK');
        return null;
      }
      await client.query(`UPDATE document_versions SET status='tombstone',tombstoned_at=now() WHERE document_id=$1`, [id]);
      await client.query(`UPDATE document_version_chunks SET text_content=NULL,locator='{}'::jsonb WHERE document_id=$1`, [id]);
      const deleted = await client.query<{
        id: string; title: string; mime_type: string; content_sha256: string;
        blob_key: string; scope: string; status: string; created_at: Date; generation: number;
      }>(
        `DELETE FROM documents WHERE id = $1 AND scope = $2
         RETURNING id, title, mime_type, content_sha256, blob_key, scope, status, created_at, generation`,
        [id, observed.rows[0]!.scope],
      );
      const row = deleted.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }
      // Legacy aliases can span scopes. Prefer an orphan to deleting another
      // document's original when concurrent legacy deletes overlap.
      await client.query(
        `UPDATE jobs SET status='cancelled',lease_token=NULL,lease_until=NULL,updated_at=now()
         WHERE kind='document_ingest' AND payload->>'documentId'=$1 AND status IN ('pending','running')`, [id],
      );
      const cleanup = await client.query<{ id: string }>(
        `INSERT INTO jobs (kind,payload) VALUES ('blob_cleanup',$1::jsonb) RETURNING id`,
        [JSON.stringify({ blobKey: row.blob_key, scope: row.scope })],
      );
      const remaining = await client.query<{ blob_key: string }>('SELECT blob_key FROM documents');
      const deletedPhysicalKey = physicalBlobKey(row.blob_key);
      const blobRetained = remaining.rows.some((item) => physicalBlobKey(item.blob_key) === deletedPhysicalKey);
      const operation = await client.query<DeletionDbRow>(`INSERT INTO deletion_operations
        (target_kind,target_id,scope,actor_client,current_store_status,original_status,backup_status,cleanup_job_id)
        VALUES('document',$1,$2,$3,'pending',$4,'retained_until_expiry',$5)
        RETURNING id,target_kind,target_id,scope,current_store_status,original_status,backup_status,requested_at,to_char(requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,completed_at`,
      [row.id, row.scope, actorClient, blobRetained ? 'shared' : 'pending', cleanup.rows[0]!.id]);
      await client.query(
        `INSERT INTO memory_audit (actor_client, action, target_id, metadata)
         VALUES ($1, 'forget_document', $2, jsonb_build_object('scope', $3::text, 'shared_blob_retained', $4::boolean,'deletionOperationId',$5::uuid,'backupStatus','retained_until_expiry'))`,
        [actorClient, id, row.scope, blobRetained, operation.rows[0]!.id],
      );
      await client.query('COMMIT');
      return {
        receipt: toDeletionReceipt(operation.rows[0]!),
        deleted: true,
        blobKey: row.blob_key,
        blobRetained,
        cleanupJobId: cleanup.rows[0]!.id,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async enqueueJob(kind: string, payload: Record<string, unknown>): Promise<JobRecord> {
    const res = await this.pool.query<{
      id: string; kind: string; payload: Record<string, unknown>; status: JobRecord['status']; attempts: number;
    }>(
      `INSERT INTO jobs (kind, payload, status) VALUES ($1, $2::jsonb, 'pending')
       RETURNING id, kind, payload, status, attempts`,
      [kind, JSON.stringify(payload)],
    );
    return res.rows[0]!;
  }

  async enqueueEmbeddingBackfill(scopes: string[]): Promise<JobRecord> {
    const normalized = [...new Set(scopes)].sort();
    if (!normalized.length) throw new Error('invalid_scope');
    const result = await this.pool.query<{ id: string; kind: string; payload: Record<string, unknown>; status: JobRecord['status']; attempts: number }>(
      `INSERT INTO jobs(kind,payload,status,deduplication_key)
       VALUES('embedding_backfill',$1::jsonb,'pending',$2)
       ON CONFLICT (deduplication_key) WHERE deduplication_key IS NOT NULL
       DO UPDATE SET status=CASE WHEN jobs.status IN ('complete','cancelled','failed') THEN 'pending' ELSE jobs.status END,
         attempts=CASE WHEN jobs.status IN ('complete','cancelled','failed') THEN 0 ELSE jobs.attempts END,
         available_at=CASE WHEN jobs.status IN ('complete','cancelled','failed') THEN now() ELSE jobs.available_at END,
         lease_token=CASE WHEN jobs.status IN ('complete','cancelled','failed') THEN NULL ELSE jobs.lease_token END,
         lease_until=CASE WHEN jobs.status IN ('complete','cancelled','failed') THEN NULL ELSE jobs.lease_until END,
         updated_at=CASE WHEN jobs.status IN ('complete','cancelled','failed') THEN now() ELSE jobs.updated_at END
       RETURNING id,kind,payload,status,attempts`,
      [JSON.stringify({ scopes: normalized }), `embedding_backfill:${normalized.join(',')}`]);
    return result.rows[0]!;
  }

  async listDocumentJobs(documentId: string, scopes: string[]): Promise<DocumentJobStatus[] | null> {
    const result = await this.pool.query<DocumentJobDbRow>(
      `SELECT j.id,j.status,j.stage,j.progress_percent,j.attempts,j.last_error_code,j.available_at,
              j.created_at,j.updated_at,j.started_at,j.finished_at,d.generation
       FROM documents d JOIN jobs j ON j.kind='document_ingest' AND j.payload->>'documentId'=d.id::text
       WHERE d.id=$1 AND d.scope=ANY($2::text[])
         AND (j.payload->>'generation' IS NULL OR j.payload->>'generation'=d.generation::text)
       ORDER BY j.created_at DESC,j.id DESC LIMIT 20`, [documentId, scopes]);
    if (!result.rowCount) {
      const visible = await this.pool.query('SELECT 1 FROM documents WHERE id=$1 AND scope=ANY($2::text[])', [documentId, scopes]);
      return visible.rowCount ? [] : null;
    }
    return result.rows.map(toDocumentJob);
  }

  async retryDocumentJob(id: string, expectedGeneration: number, actorClient: string, scopes: string[]): Promise<DocumentJobActionResult | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const hint = await client.query<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE id=$1 AND kind='document_ingest'", [id]);
      const documentId = hint.rows[0]?.payload.documentId;
      if (typeof documentId !== 'string') { await client.query('ROLLBACK'); return null; }
      const doc = await client.query<{ generation: number; scope: string }>(
        'SELECT generation,scope FROM documents WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [documentId, scopes]);
      if (!doc.rowCount) { await client.query('ROLLBACK'); return null; }
      const selected = await client.query<DocumentJobDbRow & { payload: Record<string, unknown> }>(
        `SELECT j.id,j.status,j.stage,j.progress_percent,j.attempts,j.last_error_code,j.available_at,
                j.created_at,j.updated_at,j.started_at,j.finished_at,j.payload,d.generation
         FROM jobs j JOIN documents d ON d.id=$2
         WHERE j.id=$1 AND j.kind='document_ingest' AND j.payload->>'documentId'=d.id::text AND d.scope=ANY($3::text[])
         FOR UPDATE OF j`, [id, documentId, scopes]);
      const row = selected.rows[0];
      if (!row) { await client.query('ROLLBACK'); return null; }
      const boundGeneration = row.payload.generation;
      if (row.generation !== expectedGeneration || boundGeneration !== expectedGeneration) {
        const result = { outcome: 'stale_generation' as const, job: toDocumentJob(row) };
        await client.query('COMMIT'); return result;
      }
      const committed = await client.query("SELECT 1 FROM document_versions WHERE document_id=$1 AND generation=$2 AND status='available'", [documentId, expectedGeneration]);
      if (committed.rowCount) {
        if (row.status !== 'complete') await client.query(
          `UPDATE jobs SET status='complete',stage='complete',progress_percent=100,finished_at=now(),lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`, [id]);
        const final = await this.loadDocumentJob(client, id, expectedGeneration);
        await client.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
          VALUES($1,'retry_document_job',$2,jsonb_build_object('scope',$3::text,'generation',$4::int,'outcome','already_committed'))`,
        [actorClient, id, doc.rows[0]!.scope, expectedGeneration]);
        await client.query('COMMIT');
        return { outcome: 'already_committed', job: final };
      }
      if (row.status === 'complete') {
        const result = { outcome: 'already_complete' as const, job: toDocumentJob(row) };
        await client.query('COMMIT'); return result;
      }
      if (row.status !== 'failed') {
        const final = toDocumentJob(row);
        await client.query('COMMIT');
        return { outcome: 'not_retryable', job: final };
      }
      await client.query(
        `UPDATE jobs SET status='pending',stage='queued',progress_percent=0,attempts=0,last_error_code=NULL,
          available_at=clock_timestamp(),locked_at=NULL,lease_token=NULL,lease_until=NULL,started_at=NULL,finished_at=NULL,updated_at=now()
         WHERE id=$1`, [id]);
      await client.query("UPDATE documents SET status='registered',extraction_error_code=NULL WHERE id=$1 AND generation=$2", [documentId, expectedGeneration]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
        VALUES($1,'retry_document_job',$2,jsonb_build_object('scope',$3::text,'generation',$4::int,'from_status','failed',
          'prior_attempts',$5::int,'prior_error_code',$6::text,'outcome','queued'))`,
      [actorClient, id, doc.rows[0]!.scope, expectedGeneration, row.attempts, row.last_error_code]);
      const final = await this.loadDocumentJob(client, id, expectedGeneration);
      await client.query('COMMIT');
      return { outcome: 'queued', job: final };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async cancelDocumentJob(id: string, expectedGeneration: number, actorClient: string, scopes: string[]): Promise<DocumentJobActionResult | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const hint = await client.query<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE id=$1 AND kind='document_ingest'", [id]);
      const documentId = hint.rows[0]?.payload.documentId;
      if (typeof documentId !== 'string') { await client.query('ROLLBACK'); return null; }
      const doc = await client.query<{ generation: number; scope: string }>(
        'SELECT generation,scope FROM documents WHERE id=$1 AND scope=ANY($2::text[]) FOR UPDATE', [documentId, scopes]);
      if (!doc.rowCount) { await client.query('ROLLBACK'); return null; }
      const selected = await client.query<DocumentJobDbRow & { payload: Record<string, unknown> }>(
        `SELECT j.id,j.status,j.stage,j.progress_percent,j.attempts,j.last_error_code,j.available_at,
                j.created_at,j.updated_at,j.started_at,j.finished_at,j.payload,d.generation
         FROM jobs j JOIN documents d ON d.id=$2
         WHERE j.id=$1 AND j.kind='document_ingest' AND j.payload->>'documentId'=d.id::text AND d.scope=ANY($3::text[])
         FOR UPDATE OF j`, [id, documentId, scopes]);
      const row = selected.rows[0];
      if (!row) { await client.query('ROLLBACK'); return null; }
      if (row.generation !== expectedGeneration || row.payload.generation !== expectedGeneration) {
        const result = { outcome: 'stale_generation' as const, job: toDocumentJob(row) };
        await client.query('COMMIT'); return result;
      }
      const committed = await client.query("SELECT 1 FROM document_versions WHERE document_id=$1 AND generation=$2 AND status='available'", [documentId, expectedGeneration]);
      if (committed.rowCount) {
        if (row.status !== 'complete') await client.query(
          `UPDATE jobs SET status='complete',stage='complete',progress_percent=100,finished_at=now(),lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`, [id]);
        const final = await this.loadDocumentJob(client, id, expectedGeneration);
        await client.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
          VALUES($1,'cancel_document_job',$2,jsonb_build_object('scope',$3::text,'generation',$4::int,'outcome','already_committed'))`,
        [actorClient, id, doc.rows[0]!.scope, expectedGeneration]);
        await client.query('COMMIT');
        return { outcome: 'already_committed', job: final };
      }
      if (row.status === 'complete') {
        const result = { outcome: 'already_complete' as const, job: toDocumentJob(row) };
        await client.query('COMMIT'); return result;
      }
      if (row.status === 'cancelled') {
        const result = { outcome: 'already_cancelled' as const, job: toDocumentJob(row) };
        await client.query('COMMIT'); return result;
      }
      if (row.status !== 'pending' && row.status !== 'running') {
        const result = { outcome: 'not_retryable' as const, job: toDocumentJob(row) };
        await client.query('COMMIT'); return result;
      }
      await client.query(
        `UPDATE jobs SET status='cancelled',stage='cancelled',finished_at=now(),lease_token=NULL,lease_until=NULL,updated_at=now() WHERE id=$1`, [id]);
      await client.query("UPDATE documents SET status='cancelled',extraction_error_code=NULL WHERE id=$1 AND generation=$2", [documentId, expectedGeneration]);
      await client.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
        VALUES($1,'cancel_document_job',$2,jsonb_build_object('scope',$3::text,'generation',$4::int,'from_status',$5::text,'outcome','cancelled'))`,
      [actorClient, id, doc.rows[0]!.scope, expectedGeneration, row.status]);
      const final = await this.loadDocumentJob(client, id, expectedGeneration);
      await client.query('COMMIT');
      return { outcome: 'cancelled', job: final };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  private async loadDocumentJob(client: PoolClient, id: string, generation: number): Promise<DocumentJobStatus> {
    const result = await client.query<DocumentJobDbRow>(
      `SELECT id,status,stage,progress_percent,attempts,last_error_code,available_at,created_at,updated_at,started_at,finished_at,$2::int AS generation
       FROM jobs WHERE id=$1`, [id, generation]);
    return toDocumentJob(result.rows[0]!);
  }

  private async assertJobLease(client: PoolClient, fence: JobFence): Promise<void> {
    const result = await client.query(
      `SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running'
       AND lease_until > clock_timestamp() FOR UPDATE`, [fence.jobId, fence.leaseToken],
    );
    if (!result.rowCount) throw new Error('job_lease_lost');
  }

  async cleanupBlob(blobKey: string, fence: JobFence, remove: () => Promise<void>): Promise<void> {
    const client = await this.pool.connect();
    const key = physicalBlobKey(blobKey);
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock_shared($1)', [DOCUMENT_STORAGE_BARRIER_KEY]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, $2))', [key, BLOB_LOCK_HASH_SEED]);
      await this.assertJobLease(client, fence);
      const references = await client.query<{ blob_key: string }>('SELECT blob_key FROM documents');
      const shared = references.rows.some((row) => physicalBlobKey(row.blob_key) === key);
      if (!shared) await remove();
      await client.query(`UPDATE deletion_operations SET current_store_status='complete',original_status=$2,
        completed_at=clock_timestamp() WHERE cleanup_job_id=$1 AND current_store_status='pending'`,
      [fence.jobId, shared ? 'shared' : 'removed']);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async claimNextJob(): Promise<JobRecord | null> {
    const result = await this.pool.query<{
      id: string; kind: string; payload: Record<string, unknown>; status: JobRecord['status']; attempts: number;
      lease_token: string; lease_until: Date;
    }>(
      `WITH exhausted AS (
         UPDATE jobs SET status='failed',stage='failed',finished_at=now(),last_error_code='lease_exhausted',lease_token=NULL,lease_until=NULL,updated_at=now()
         WHERE status='running' AND lease_until <= clock_timestamp() AND attempts >= 5
         RETURNING payload
       ), exhausted_documents AS (
         UPDATE documents d SET status='failed',extraction_error_code='lease_exhausted'
         FROM exhausted e WHERE d.id::text=e.payload->>'documentId'
           AND ((e.payload->>'generation') IS NULL OR e.payload->>'generation'=d.generation::text)
         RETURNING d.id
       ), candidate AS (
         SELECT id FROM jobs WHERE attempts < 5 AND (
           (status='pending' AND available_at <= clock_timestamp())
           OR (status='running' AND lease_until <= clock_timestamp())
         ) ORDER BY available_at,created_at FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE jobs SET status='running',stage='starting',progress_percent=GREATEST(progress_percent,1),attempts=attempts+1,
         locked_at=clock_timestamp(),started_at=clock_timestamp(),finished_at=NULL,updated_at=now(),
         lease_token=gen_random_uuid(),lease_until=clock_timestamp()+interval '30 seconds'
       WHERE id=(SELECT id FROM candidate)
       RETURNING id,kind,payload,status,attempts,lease_token,lease_until`,
    );
    const row = result.rows[0];
    return row ? { id: row.id, kind: row.kind, payload: row.payload, status: row.status, attempts: row.attempts,
      leaseToken: row.lease_token, leaseUntil: row.lease_until.toISOString() } : null;
  }

  async renewJobLease(id: string, leaseToken: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE jobs SET lease_until=clock_timestamp()+interval '30 seconds'
       WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until > clock_timestamp()`, [id, leaseToken],
    );
    return Boolean(result.rowCount);
  }

  async updateJobProgress(id: string, leaseToken: string, stage: DocumentJobStage, progressPercent: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE jobs SET stage=$3,progress_percent=$4,updated_at=now()
       WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until>clock_timestamp()`,
      [id, leaseToken, stage, Math.max(0, Math.min(99, Math.trunc(progressPercent)))],
    );
    return Boolean(result.rowCount);
  }

  async completeJob(id: string, leaseToken?: string): Promise<void> {
    if (!leaseToken) throw new Error('job_lease_lost');
    const result = await this.pool.query(
      `UPDATE jobs SET status='complete',stage='complete',progress_percent=100,finished_at=now(),lease_token=NULL,lease_until=NULL,updated_at=now()
       WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until > clock_timestamp()`, [id, leaseToken],
    );
    if (!result.rowCount) throw new Error('job_lease_lost');
  }

  async failJob(id: string, errorCode: string, retryDelaySeconds = 60, leaseToken?: string, terminal = false): Promise<void> {
    if (!leaseToken) return;
    const safeCode = /^[a-z_]{1,80}$/.test(errorCode) ? errorCode : 'job_failed';
    await this.pool.query(
      `WITH changed AS (
       UPDATE jobs SET status=CASE WHEN attempts >= 5 OR $5 THEN 'failed' ELSE 'pending' END,
         stage=CASE WHEN attempts >= 5 OR $5 THEN 'failed' ELSE 'retry_wait' END,
         last_error_code=$2,lease_token=NULL,lease_until=NULL,
         finished_at=CASE WHEN attempts >= 5 OR $5 THEN now() ELSE NULL END,
         available_at=clock_timestamp()+make_interval(secs => $3::double precision * power(2,LEAST(4,attempts-1))),updated_at=now()
       WHERE id=$1 AND lease_token=$4 AND status='running' AND lease_until > clock_timestamp()
       RETURNING kind,payload,status
       )
       UPDATE documents d SET status='failed',extraction_error_code=$2
       FROM changed c WHERE c.status='failed' AND c.kind='document_ingest'
         AND d.id::text=c.payload->>'documentId'
         AND ((c.payload->>'generation') IS NULL OR c.payload->>'generation'=d.generation::text)`,
      [id, safeCode, retryDelaySeconds, leaseToken, terminal],
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
