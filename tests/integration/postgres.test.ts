import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requireTestDatabase } from '../../scripts/require-test-database.mjs';
import { buildApp } from '../../src/app.js';
import { FileBlobStore, documentBlobKey, physicalBlobKey } from '../../src/documents/blob-store.js';
import { chunkDocumentText } from '../../src/documents/chunker.js';
import { inventoryBlobs } from '../../src/documents/blob-inventory.js';
import { DOCUMENT_STORAGE_BARRIER_KEY } from '../../src/documents/storage-protocol.js';
import { PostgresMemoryRepository } from '../../src/memory/postgres.js';
import type { MemoryProposal } from '../../src/memory/types.js';
import { MemoryProposalSuppressed } from '../../src/memory/suppression.js';
import { createRecoverySnapshot } from '../../src/recovery/snapshot.js';
import { ingestDocument, processNextJob } from '../../src/worker.js';
import { runPortableCli } from '../../src/portability/cli.js';
import { validatePortablePackage } from '../../src/portability/package.js';

const databaseUrl = process.env.SAPIENS_TEST_DATABASE_URL;
const token = 'synthetic-integration-token';
const scopes = ['personal', 'project:a', 'project_a', 'documents:a', 'documents_a'];
const baseProposal = (scope = 'personal'): MemoryProposal => ({
  content: 'Synthetic current preference.', kind: 'preference', horizon: 'long', scope,
  topic: 'integration', confidence: 0.9, source: { type: 'user_input', client: 'integration' },
  validFrom: '2020-01-01T00:00:00Z',
});

// Normal unit runs explicitly report this suite as skipped. The integration
// command refuses missing configuration before invoking Vitest.
describe.skipIf(!databaseUrl)('real isolated PostgreSQL 17 + pgvector acceptance', () => {
  it('persists idempotency receipts, rejects changed payloads, and replays completed outcomes', async () => {
    const input = { client: 'operation-client', key: createHash('sha256').update('stable-key').digest('hex'), operation: 'memory.create', scope: 'operation_scope', payloadSha256: createHash('sha256').update('payload-a').digest('hex') };
    const first = await repository.startClientOperation!(input);
    expect(first).toMatchObject({ created: true, conflict: false, operation: { status: 'pending' } });
    await repository.completeClientOperation!(first.operation.id, input.client, 'complete', { memoryId: 'synthetic-result' });
    const replay = await repository.startClientOperation!(input);
    expect(replay).toMatchObject({ created: false, conflict: false, operation: { id: first.operation.id, status: 'complete', result: { memoryId: 'synthetic-result' } } });
    const changed = await repository.startClientOperation!({ ...input, payloadSha256: createHash('sha256').update('payload-b').digest('hex') });
    expect(changed).toMatchObject({ created: false, conflict: true, operation: { id: first.operation.id } });
    expect(await repository.getClientOperation!(first.operation.id, 'different-client')).toBeNull();
    await admin.query('UPDATE client_operations SET expires_at=now()-interval \'1 second\' WHERE id=$1', [first.operation.id]);
    expect(await repository.listScopesWithDueMemories!()).toContain(input.scope);
    await repository.expireDue('worker', [input.scope]);
    expect(await repository.getClientOperation!(first.operation.id, input.client)).toBeNull();
  });

  it('defaults inference consent compatibly, persists owner policy, and denies proposal-only confirmed edits', async () => {
    const scope = 'inference_consent_scope';
    expect(await repository.isInferenceAllowed!(scope)).toBe(true);
    const disabled = await repository.setInferencePolicy!(scope, false, 'integration-owner');
    expect(disabled).toMatchObject({ scope, inferenceAllowed: false, configured: true, version: 1 });
    expect(await repository.isInferenceAllowed!(scope)).toBe(false);
    const audit = await admin.query("SELECT metadata FROM memory_audit WHERE action='inference_policy' AND metadata->>'scope'=$1", [scope]);
    expect(audit.rows).toHaveLength(1);
    const proposed = await repository.propose(baseProposal(scope));
    const confirmed = await repository.transition(proposed.id, 'confirmed', 'integration', [scope], { expectedRevision: 1 });
    expect(confirmed?.status).toBe('confirmed');
    await expect(repository.correct(proposed.id, { content: 'A corrected confirmed fact.' }, 'proposal-only', [scope], { expectedRevision: 2 }))
      .rejects.toThrow('confirmed_edit_forbidden');
    expect(await repository.correct(proposed.id, { content: 'Owner corrected confirmed fact.' }, 'owner', [scope], { expectedRevision: 2, ownerDirect: true }))
      .toMatchObject({ status: 'confirmed', content: 'Owner corrected confirmed fact.' });
  });

  it('keeps review-due memories active and supports reconfirm, postponement, and reminder disable', async () => {
    const scope = 'review_schedule_scope';
    await repository.setHorizonPolicy!(scope, {
      short: { validityDays: null, reviewDays: null }, medium: { validityDays: null, reviewDays: null },
      long: { validityDays: null, reviewDays: 1 },
    }, 'integration');
    const proposed = await repository.propose(baseProposal(scope));
    await repository.transition(proposed.id, 'confirmed', 'integration', [scope], { expectedRevision: 1 });
    expect((await repository.stats([scope])).reviewDueCount).toBe(1);
    expect(await repository.expireDue('worker', [scope])).toBe(0);
    expect(await repository.get(proposed.id, [scope])).toMatchObject({ status: 'confirmed' });
    const reconfirmed = await repository.updateMemoryReview!(proposed.id, 'reconfirm', undefined, 'integration', [scope], { expectedRevision: 2 });
    expect(reconfirmed?.reviewDueAt && Date.parse(reconfirmed.reviewDueAt)).toBeGreaterThan(Date.now());
    expect((await repository.stats([scope])).reviewUpcomingCount).toBe(1);
    const postponed = await repository.updateMemoryReview!(proposed.id, 'postpone', '2030-01-01T00:00:00Z', 'integration', [scope], { expectedRevision: 3 });
    expect(postponed?.reviewDueAt).toBe('2030-01-01T00:00:00.000Z');
    const disabled = await repository.updateMemoryReview!(proposed.id, 'disable', undefined, 'integration', [scope], { expectedRevision: 4 });
    expect(disabled).toMatchObject({ status: 'confirmed', validFrom: proposed.validFrom });
    expect(disabled?.reviewDueAt).toBeUndefined();
    expect((await repository.versions(proposed.id, [scope]))?.[0]?.snapshot).toMatchObject({ status: 'confirmed', reviewDueAt: null });
  });
  it('stores evaluation feedback without raw queries and expires it on the configured retention boundary', async () => {
    const scope = 'review_feedback_scope';
    const memory = await repository.propose(baseProposal(scope));
    await repository.transition(memory.id, 'rejected', 'integration', [scope], { expectedRevision: 1, feedback: { label: 'duplicate', note: 'Repeated assertion.' } });
    const feedbackId = await repository.recordRetrievalFeedback!({ scope, label: 'irrelevant', queryFingerprint: 'a'.repeat(64), note: 'Poor task relevance.' }, [scope], 'integration');
    expect(feedbackId).toBeTruthy();
    expect(await repository.listFeedback!([scope], 10)).toHaveLength(2);
    expect((await admin.query('SELECT query_fingerprint,note FROM memory_feedback WHERE id=$1', [feedbackId])).rows[0]).toEqual({ query_fingerprint: 'a'.repeat(64), note: 'Poor task relevance.' });
    await admin.query('UPDATE memory_feedback SET retention_until=now()-interval \'1 second\' WHERE id=$1', [feedbackId]);
    expect(await repository.listScopesWithDueMemories!()).toContain(scope);
    await repository.expireDue('worker', [scope]);
    expect(await repository.listFeedback!([scope], 10)).toMatchObject([{ kind: 'rejection', label: 'duplicate' }]);
    const receipt = await repository.forget(memory.id, 'integration', [scope]);
    expect(receipt?.currentStore).toBe('complete');
    expect(await repository.listFeedback!([scope], 10)).toEqual([]);
  });
  it('deduplicates source replays and requires explicit conflict resolution with immutable history', async () => {
    const scope = 'conflict_resolution_scope';
    const replay = baseProposal(scope);
    replay.source.reference = 'source:item-42';
    const first = await repository.propose(replay);
    const replayed = await repository.propose({ ...replay, content: `  ${replay.content.toUpperCase()}  ` });
    expect(replayed.id).toBe(first.id);
    expect(Number((await admin.query('SELECT count(*) FROM memory_items WHERE source_replay_key IS NOT NULL AND scope=$1', [scope])).rows[0].count)).toBe(1);
    expect(Number((await admin.query('SELECT count(*) FROM memory_sources WHERE memory_id=$1', [first.id])).rows[0].count)).toBe(1);

    const alternative = await repository.propose({ ...baseProposal(scope), content: 'Synthetic alternative preference.', source: { type: 'user_input', client: 'integration', reference: 'source:item-43' } });
    const groupId = await repository.openMemoryConflict([first.id, alternative.id], [scope], 'integration', 'Two incompatible synthetic values.');
    expect(groupId).toBeTruthy();
    expect((await repository.listMemoryConflicts([scope], 'unresolved'))[0]).toMatchObject({ id: groupId, memoryIds: expect.arrayContaining([first.id, alternative.id]) });
    expect(await repository.resolveMemoryConflict(groupId!, first.id, [scope], 'integration', 'Owner selected the first value.', '2026-01-01T00:00:00Z', null)).toBe(true);
    expect(await repository.get(first.id, [scope])).toMatchObject({ status: 'confirmed', validFrom: '2026-01-01T00:00:00.000Z' });
    expect((await repository.get(first.id, [scope]))?.evidenceSources).toHaveLength(2);
    expect((await admin.query('SELECT status,superseded_by FROM memory_items WHERE id=$1', [alternative.id])).rows[0]).toMatchObject({ status: 'superseded', superseded_by: first.id });
    expect((await repository.versions(alternative.id, [scope]))?.[0]?.snapshot).toMatchObject({ status: 'superseded', supersededBy: first.id });
  });
  it('returns one memory with three normalized evidence links and never retains an unselected transcript', async () => {
    const scope = 'multi_evidence_scope';
    const memory = await repository.propose(baseProposal(scope));
    const evidence = [['message','Selected preference statement.'],['decision','Decision confirmed by owner.'],['user_input','Owner explicitly restated preference.']] as const;
    for (const [type, excerpt] of evidence) {
      expect(await repository.addEvidenceSource(memory.id, [scope], { type, locator: {}, excerpt }, 'integration')).toBeTruthy();
    }
    const replayedSourceId = await repository.addEvidenceSource(memory.id, [scope], { type: 'message', locator: {}, excerpt: evidence[0][1] }, 'integration');
    expect(replayedSourceId).toBeTruthy();
    await repository.transition(memory.id, 'confirmed', 'integration', [scope]);
    const found = await repository.search('Synthetic current preference', 10, [scope]);
    expect(found).toHaveLength(1);
    expect(found[0]?.evidenceSources).toHaveLength(3);
    expect(found[0]?.evidenceSources?.map((source) => source.excerpt)).toEqual([
      'Selected preference statement.', 'Decision confirmed by owner.', 'Owner explicitly restated preference.',
    ]);
    expect(found[0]?.evidenceSources?.some((source) => source.excerpt?.includes('full conversation'))).toBe(false);
  });
  it('resolves immutable document version citations and leaves a content-free tombstone after deletion', async () => {
    const scope = 'citation_version_scope';
    const content = 'Exact cited source excerpt.';
    const contentHash = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey(scope, contentHash);
    await store.put(blobKey, content);
    const document = await repository.registerDocument({ title: 'Citation fixture', mimeType: 'text/plain', contentSha256: contentHash, blobKey, scope, actorClient: 'integration' });
    await repository.replaceDocumentChunks(document.id, [{ ordinal: 0, textContent: content, sha256: contentHash, locator: { unit: 'utf16', startOffset: 0, endOffset: content.length } }], 'indexed', { generation: document.generation! });
    expect(await repository.resolveDocumentVersion!(document.id, document.generation!, ['other-scope'])).toBeNull();
    const citation = await repository.resolveDocumentVersion!(document.id, document.generation!, [scope]);
    expect(citation).toMatchObject({
      status: 'available', contentSha256: contentHash, parserId: 'sapiens-chunker-v1',
      chunks: [{ textContent: content, contentSha256: contentHash, locator: { unit: 'utf16', startOffset: 0, endOffset: content.length } }],
    });
    await repository.replaceDocumentChunks(document.id, [{ ordinal: 0, textContent: content, sha256: contentHash, locator: { unit: 'utf16', startOffset: 0, endOffset: content.length } }], 'indexed', { generation: document.generation! });
    expect(await repository.resolveDocumentVersion!(document.id, document.generation!, [scope])).toEqual(citation);
    await repository.deleteDocument(document.id, 'integration', [scope]);
    expect(await repository.resolveDocumentVersion!(document.id, document.generation!, [scope])).toEqual({ documentId: document.id, generation: document.generation, status: 'tombstone' });
    expect((await admin.query('SELECT text_content,locator FROM document_version_chunks WHERE document_id=$1', [document.id])).rows)
      .toEqual([{ text_content: null, locator: {} }]);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
  });

  it('round-trips uploaded PDF bytes, indexes page citations, and includes the original in recovery', async () => {
    const scope = 'binary_ingestion_scope';
    await admin.query("UPDATE connector_grants SET scopes=array_cat(scopes,$2::text[]) WHERE token_hash=digest($1,'sha256')",
      [token, [`memory:write:${scope}`, `document:read:${scope}`]]);
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([400, 300]);
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    page.drawText('Exact source citation from a born digital PDF.', { x: 40, y: 220, size: 18, font });
    const original = Buffer.from(await pdfDoc.save());
    const uploaded = await app.inject({ method: 'POST', url: `/v1/documents/upload?title=Binary%20PDF&scope=${scope}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/pdf' }, payload: original });
    expect(uploaded.statusCode).toBe(201);
    const { document, jobId } = uploaded.json();
    expect(document).toMatchObject({ mimeType: 'application/pdf', status: 'registered', originalByteLength: original.byteLength });
    expect(uploaded.json().document).not.toHaveProperty('blobKey');
    expect(await store.getBytes(documentBlobKey(scope, createHash('sha256').update(original).digest('hex')))).toEqual(original);
    const downloaded = await app.inject({ method: 'GET', url: `/v1/documents/${document.id}/original`, headers: { authorization: `Bearer ${token}` } });
    expect(downloaded.statusCode).toBe(200);
    expect(Buffer.from(downloaded.rawPayload)).toEqual(original);
    expect(downloaded.headers['x-content-sha256']).toBe(createHash('sha256').update(original).digest('hex'));

    await ingestDocument(document.id, [scope], { repository, blobStore: store, ocrEnabled: false });
    const detail = await app.inject({ method: 'GET', url: `/v1/documents/${document.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ status: 'indexed', generation: 1, parserId: 'sapiens-pdfjs-v1', lexicalChunkCount: expect.any(Number), embeddedChunkCount: 0 });
    expect(detail.json()).not.toHaveProperty('blobKey');
    const citation = await repository.resolveDocumentVersion!(document.id, 1, [scope]);
    expect(citation).toMatchObject({ status: 'available', parserId: 'sapiens-pdfjs-v1', ocrStatus: 'not_used' });
    expect(citation?.chunks?.[0]).toMatchObject({ textContent: expect.stringContaining('Exact source citation'), locator: { pageNumber: 1, unit: 'utf16' } });
    await admin.query("UPDATE jobs SET status='cancelled' WHERE id=$1", [jobId]);

    let snapshot: Awaited<ReturnType<typeof createRecoverySnapshot>> | undefined;
    try {
      snapshot = await createRecoverySnapshot({ databaseUrl: databaseUrl!, blobStore: store, stagingRoot: root });
      const originalEntry = snapshot.manifest.originals.find((item) => item.documentId === document.id);
      expect(originalEntry?.contentSha256).toBe(document.contentSha256);
      expect(await readFile(join(snapshot.stageDir, originalEntry!.archivePath))).toEqual(original);
      await snapshot.finishDump();
    } finally { await snapshot?.dispose(); }
  });

  it('records malformed document parser failures as visible terminal job/document states', async () => {
    const scope = 'malformed_ingestion_scope';
    await admin.query("UPDATE connector_grants SET scopes=array_cat(scopes,$2::text[]) WHERE token_hash=digest($1,'sha256')",
      [token, [`memory:write:${scope}`]]);
    const malformed = Buffer.from('%PDF-1.7\nnot a PDF');
    const uploaded = await app.inject({ method: 'POST', url: `/v1/documents/upload?title=Malformed&scope=${scope}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/pdf' }, payload: malformed });
    expect(uploaded.statusCode).toBe(201);
    const { document, jobId } = uploaded.json();
    const leaseToken = '018f6f39-7ac2-7b31-9e6f-49e47cc122a5';
    await admin.query("UPDATE jobs SET status='running',attempts=1,lease_token=$2,lease_until=now()+interval '1 minute' WHERE id=$1", [jobId, leaseToken]);
    await repository.failJob(jobId, 'malformed_document', 60, leaseToken, true);
    expect((await admin.query('SELECT status,last_error_code FROM jobs WHERE id=$1', [jobId])).rows[0])
      .toEqual({ status: 'failed', last_error_code: 'malformed_document' });
    expect((await repository.getDocument!(document.id, [scope]))).toMatchObject({ status: 'failed', extractionErrorCode: 'malformed_document' });
  });

  it('scopes document job visibility, fences running cancellation, retries one generation, and reports committed work', async () => {
    const scope = 'job_operations_scope';
    const jobToken = 'synthetic-job-operations-token';
    await admin.query("INSERT INTO connector_grants(client,token_hash,scopes) VALUES('job-operations-fixture',digest($1,'sha256'),$2)",
      [jobToken, [`document:read:${scope}`, `document:write:${scope}`, `document:manage:${scope}`]]);
    const headers = { authorization: `Bearer ${jobToken}` };
    const create = async (title: string, content: string) => {
      const hash = createHash('sha256').update(content).digest('hex');
      const key = documentBlobKey(scope, hash);
      return repository.registerDocumentWithJob!({ title, mimeType: 'text/plain', contentSha256: hash, blobKey: key,
        scope, actorClient: 'job-operations-fixture', originalByteLength: Buffer.byteLength(content) }, () => store.put(key, content));
    };

    const queued = await create('Queued cancellation fixture', 'Cancellation before claim preserves the exact registered generation.');
    const visible = await app.inject({ method: 'GET', url: `/v1/documents/${queued.document.id}/jobs`, headers });
    expect(visible.statusCode).toBe(200);
    expect(visible.json().items).toMatchObject([{ id: queued.jobId, status: 'pending', generation: 1, nextAction: 'wait' }]);
    expect(visible.json().items[0]).not.toHaveProperty('payload');
    const cancelled = await app.inject({ method: 'POST', url: `/v1/jobs/${queued.jobId}/cancel`, headers, payload: { expectedGeneration: 1 } });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({ outcome: 'cancelled', job: { status: 'cancelled', stage: 'cancelled', generation: 1 } });

    const retryWaiting = await create('Retry waiting fixture', 'Transient worker errors keep a visible safe retry-wait status.');
    const retryLease = '018f6f39-7ac2-7b31-9e6f-49e47cc122a7';
    await admin.query("UPDATE jobs SET status='running',attempts=1,lease_token=$2,lease_until=now()+interval '1 minute' WHERE id=$1", [retryWaiting.jobId, retryLease]);
    await repository.failJob!(retryWaiting.jobId, 'job_failed', 60, retryLease, false);
    expect((await app.inject({ method: 'GET', url: `/v1/documents/${retryWaiting.document.id}/jobs`, headers })).json().items)
      .toMatchObject([{ status: 'retrying', stage: 'retry_wait', lastErrorCode: 'job_failed', nextAction: 'wait' }]);
    const cancelRetryWait = await app.inject({ method: 'POST', url: `/v1/jobs/${retryWaiting.jobId}/cancel`, headers, payload: { expectedGeneration: 1 } });
    expect(cancelRetryWait.json()).toMatchObject({ outcome: 'cancelled', job: { status: 'cancelled' } });

    const running = await create('Running cancellation fixture', 'A cancelled lease must not publish these chunks.');
    const lease = '018f6f39-7ac2-7b31-9e6f-49e47cc122a6';
    await admin.query("UPDATE jobs SET status='running',stage='extracting',progress_percent=40,attempts=1,lease_token=$2,lease_until=now()+interval '1 minute',started_at=now() WHERE id=$1", [running.jobId, lease]);
    expect((await app.inject({ method: 'GET', url: `/v1/documents/${running.document.id}/jobs`, headers })).json().items)
      .toMatchObject([{ status: 'running', stage: 'extracting', progressPercent: 40, nextAction: 'wait' }]);
    const stop = await app.inject({ method: 'POST', url: `/v1/jobs/${running.jobId}/cancel`, headers, payload: { expectedGeneration: 1 } });
    expect(stop.json()).toMatchObject({ outcome: 'cancelled', job: { status: 'cancelled', progressPercent: 40 } });
    await expect(repository.replaceDocumentChunks(running.document.id, [{ ordinal: 0, textContent: 'Must never be published.',
      sha256: createHash('sha256').update('Must never be published.').digest('hex'), locator: {} }], 'indexed',
    { generation: 1, job: { jobId: running.jobId, leaseToken: lease } })).rejects.toThrow('job_lease_lost');
    expect((await admin.query('SELECT count(*)::int AS count FROM document_versions WHERE document_id=$1', [running.document.id])).rows[0].count).toBe(0);
    expect((await repository.getDocument!(running.document.id, [scope]))?.status).toBe('cancelled');

    const retryable = await create('Retry fixture', 'Retry republishes the same immutable generation exactly once.');
    const originalPayload = (await admin.query('SELECT payload FROM jobs WHERE id=$1', [retryable.jobId])).rows[0].payload;
    await admin.query("UPDATE jobs SET status='failed',stage='failed',attempts=5,last_error_code='job_failed',finished_at=now() WHERE id=$1", [retryable.jobId]);
    await admin.query("UPDATE documents SET status='failed',extraction_error_code='job_failed' WHERE id=$1", [retryable.document.id]);
    expect((await app.inject({ method: 'GET', url: `/v1/documents/${retryable.document.id}/jobs`, headers })).json().items)
      .toMatchObject([{ status: 'failed', lastErrorCode: 'job_failed', nextAction: 'retry' }]);
    const retried = await app.inject({ method: 'POST', url: `/v1/jobs/${retryable.jobId}/retry`, headers, payload: { expectedGeneration: 1 } });
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toMatchObject({ outcome: 'queued', job: { id: retryable.jobId, status: 'pending', attempts: 0, generation: 1 } });
    expect((await admin.query('SELECT payload FROM jobs WHERE id=$1', [retryable.jobId])).rows[0].payload).toEqual(originalPayload);
    expect((await app.inject({ method: 'GET', url: `/v1/jobs/${retryable.jobId}/retry`, headers })).statusCode).toBe(404);
    await admin.query("UPDATE jobs SET available_at='2000-01-01T00:00:00Z',created_at='2000-01-01T00:00:00Z' WHERE id=$1", [retryable.jobId]);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect((await admin.query('SELECT status,stage,progress_percent FROM jobs WHERE id=$1', [retryable.jobId])).rows[0])
      .toEqual({ status: 'complete', stage: 'complete', progress_percent: 100 });
    expect(Number((await admin.query('SELECT count(*)::int AS count FROM document_chunks WHERE document_id=$1', [retryable.document.id])).rows[0].count)).toBe(1);
    expect((await app.inject({ method: 'GET', url: `/v1/documents/${retryable.document.id}/jobs`, headers })).json().items)
      .toMatchObject([{ status: 'complete', stage: 'complete', progressPercent: 100, nextAction: 'none' }]);
    await admin.query("UPDATE jobs SET status='failed',stage='failed',last_error_code='job_failed',finished_at=now() WHERE id=$1", [retryable.jobId]);
    const reconcile = await app.inject({ method: 'POST', url: `/v1/jobs/${retryable.jobId}/retry`, headers, payload: { expectedGeneration: 1 } });
    expect(reconcile.json()).toMatchObject({ outcome: 'already_committed', job: { status: 'complete', progressPercent: 100 } });
    expect(Number((await admin.query('SELECT count(*)::int AS count FROM document_chunks WHERE document_id=$1', [retryable.document.id])).rows[0].count)).toBe(1);
    expect((await app.inject({ method: 'POST', url: `/v1/jobs/${retryable.jobId}/cancel`, headers, payload: { expectedGeneration: 1 } })).json())
      .toMatchObject({ outcome: 'already_committed', job: { status: 'complete', progressPercent: 100 } });
    expect((await admin.query("SELECT action,metadata->>'scope' AS scope,metadata->>'generation' AS generation FROM memory_audit WHERE target_id=$1 AND action IN ('retry_document_job','cancel_document_job') ORDER BY action", [retryable.jobId])).rows)
      .toEqual(expect.arrayContaining([
        { action: 'retry_document_job', scope, generation: '1' },
        { action: 'cancel_document_job', scope, generation: '1' },
      ]));
    expect((await admin.query("SELECT metadata FROM memory_audit WHERE target_id=$1 AND action='retry_document_job' AND metadata->>'outcome'='queued'", [retryable.jobId])).rows[0].metadata)
      .toMatchObject({ prior_attempts: 5, prior_error_code: 'job_failed', outcome: 'queued' });
    const outOfScope = await app.inject({ method: 'GET', url: `/v1/documents/${retryable.document.id}/jobs`, headers: { authorization: `Bearer ${token}` } });
    expect(outOfScope.statusCode).toBe(404);
    const foreignScope = 'foreign_job_scope';
    const foreignText = 'Foreign scope must remain inaccessible to this job manager.';
    const foreignHash = createHash('sha256').update(foreignText).digest('hex');
    const foreignKey = documentBlobKey(foreignScope, foreignHash);
    const foreign = await repository.registerDocumentWithJob!({ title: 'Foreign scope fixture', mimeType: 'text/plain', contentSha256: foreignHash,
      blobKey: foreignKey, scope: foreignScope, actorClient: 'integration', originalByteLength: Buffer.byteLength(foreignText) }, () => store.put(foreignKey, foreignText));
    expect((await app.inject({ method: 'POST', url: `/v1/jobs/${foreign.jobId}/retry`, headers, payload: { expectedGeneration: 1 } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/jobs/${foreign.jobId}/cancel`, headers, payload: { expectedGeneration: 1 } })).statusCode).toBe(404);
    const foreignDelete = await repository.deleteDocument!(foreign.document.id, 'integration', [foreignScope]);
    if (foreignDelete.cleanupJobId) await admin.query("UPDATE jobs SET status='cancelled',stage='cancelled',finished_at=now() WHERE id=$1", [foreignDelete.cleanupJobId]);
    for (const document of [retryable.document, running.document, retryWaiting.document, queued.document]) {
      const deleted = await repository.deleteDocument!(document.id, 'job-operations-fixture', [scope]);
      if (deleted?.cleanupJobId) await admin.query("UPDATE jobs SET status='cancelled',stage='cancelled',finished_at=now() WHERE id=$1", [deleted.cleanupJobId]);
    }
  });

  it('runs a real stdio MCP host through initialize, list, call, error and EOF shutdown with a dedicated read-only grant', async () => {
    const scope = 'mcp_stdio_scope';
    const hostToken = 'synthetic-mcp-stdio-read-only-token';
    await admin.query("INSERT INTO connector_grants(client,token_hash,scopes) VALUES('mcp-stdio-fixture',digest($1,'sha256'),$2)",
      [hostToken, [`memory:read:${scope}`]]);
    const memory = await repository.propose({ ...baseProposal(scope), content: 'Synthetic MCP stdio recall fixture.' });
    await repository.transition(memory.id, 'confirmed', 'mcp-stdio-fixture', [scope], { expectedRevision: 1 });
    const mcpApp = buildApp({ repository, blobStore: store });
    const baseUrl = await mcpApp.listen({ host: '127.0.0.1', port: 0 });
    const child = spawn(process.execPath, ['dist/mcp.js'], {
      cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'test', SAPIENS_URL: baseUrl, SAPIENS_TOKEN: hostToken },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const reader = createInterface({ input: child.stdout });
    const lines = reader[Symbol.asyncIterator]();
    const readMessage = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          lines.next(),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('stdio host response timeout')), 5000); }),
        ]);
        if (result.done) throw new Error('stdio host exited before response');
        return JSON.parse(result.value) as Record<string, any>;
      } finally { if (timer) clearTimeout(timer); }
    };
    const send = (value: string | Record<string, unknown>) => child.stdin.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'synthetic-host', version: '1.0' } } });
      expect(await readMessage()).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'sapiens-mcp' } } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'ping' });
      expect(await readMessage()).toMatchObject({ jsonrpc: '2.0', id: 2, result: {} });
      send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      const listed = await readMessage();
      expect((listed.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual([
        'memory_search', 'memory_get', 'memory_propose', 'memory_context', 'memory_correct', 'memory_forget', 'document_search', 'document_forget', 'canonical_facts_get',
      ]);
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'MCP stdio fixture', scope } } });
      const recalled = await readMessage();
      const text = (recalled.result as { content: Array<{ text: string }> }).content[0]!.text;
      expect(JSON.parse(text).items).toMatchObject([{ id: memory.id, scope, status: 'confirmed' }]);
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_propose', arguments: {
        content: 'A valid schema call that exceeds the read-only grant.', kind: 'fact', horizon: 'medium', topic: 'prohibited-write', scope,
        source: { type: 'user_input' },
      } } });
      expect(await readMessage()).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('forbidden_scope') }] } });
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'safe', scope, prohibitedField: true } } });
      expect(await readMessage()).toMatchObject({ result: { isError: true } });
      send('{bad json');
      expect(await readMessage()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      const exited = once(child, 'exit');
      child.stdin.end();
      const [exitCode] = await exited;
      expect(exitCode).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      reader.close();
      await mcpApp.close();
      await repository.forget(memory.id, 'mcp-stdio-fixture', [scope]);
    }
  });

  it('paginates more than 50 documents deterministically and keeps corpus reads separate from memory grants', async () => {
    const scope = 'document_pagination_scope';
    await admin.query("UPDATE connector_grants SET scopes=array_append(scopes,$2) WHERE token_hash=digest($1,'sha256')", [token, `document:read:${scope}`]);
    for (let index = 0; index < 57; index++) {
      const content = `synthetic pagination fixture ${index}`;
      const hash = createHash('sha256').update(content).digest('hex');
      await repository.registerDocument!({ title: `Page ${index}`, mimeType: 'text/plain', contentSha256: hash,
        blobKey: documentBlobKey(scope, hash), scope, actorClient: 'integration', originalByteLength: Buffer.byteLength(content) });
    }
    const first = await app.inject({ method: 'GET', url: `/v1/documents?scope=${scope}&limit=23`, headers: { authorization: `Bearer ${token}` } });
    expect(first.statusCode).toBe(200);
    expect(first.json().items).toHaveLength(23);
    expect(first.json().nextCursor).toBeTruthy();
    const second = await app.inject({ method: 'GET', url: `/v1/documents?scope=${scope}&limit=23&cursor=${first.json().nextCursor}`, headers: { authorization: `Bearer ${token}` } });
    const third = await app.inject({ method: 'GET', url: `/v1/documents?scope=${scope}&limit=23&cursor=${second.json().nextCursor}`, headers: { authorization: `Bearer ${token}` } });
    const ids = [...first.json().items, ...second.json().items, ...third.json().items].map((item: { id: string }) => item.id);
    expect(second.statusCode).toBe(200);
    expect(third.statusCode).toBe(200);
    expect(ids).toHaveLength(57);
    expect(new Set(ids).size).toBe(57);
    expect(ids.every((_: string, index: number) => index === 0 || ids[index - 1] !== ids[index])).toBe(true);
    expect(first.json().items[0]).not.toHaveProperty('blobKey');
    const deniedToken = 'synthetic-memory-only-doc-list-token';
    await admin.query("INSERT INTO connector_grants(client,token_hash,scopes) VALUES ('memory-only-test',digest($1,'sha256'),$2)",
      [deniedToken, [`memory:read:${scope}`]]);
    const denied = await app.inject({ method: 'GET', url: `/v1/documents?scope=${scope}`, headers: { authorization: `Bearer ${deniedToken}` } });
    expect(denied.statusCode).toBe(403);
    const forbiddenFilter = await app.inject({ method: 'GET', url: '/v1/documents?scope=ungranted_scope', headers: { authorization: `Bearer ${token}` } });
    expect(forbiddenFilter.statusCode).toBe(403);
    await admin.query('DELETE FROM documents WHERE scope=$1', [scope]);
  });

  it('inventories grants safely, rotates with bounded overlap, records use and immediately rejects expired or revoked tokens', async () => {
    const scope = 'grant_admin_scope';
    const oldToken = 'synthetic-old-grant-token';
    await admin.query("INSERT INTO connector_grants(client,token_hash,scopes) VALUES('grant-admin-fixture',digest($1,'sha256'),$2)",
      [oldToken, [`memory:read:${scope}`, `document:read:${scope}`]]);
    const oldId = (await admin.query("SELECT id FROM connector_grants WHERE client='grant-admin-fixture' AND token_hash=digest($1,'sha256')", [oldToken])).rows[0].id as string;
    const env = { ...process.env, SAPIENS_ADMIN_DATABASE_URL: databaseUrl! };
    const listing = execFileSync(process.execPath, ['dist/connectors-admin.js', 'list'], { env, encoding: 'utf8' });
    expect(listing).toContain('grant-admin-fixture');
    expect(listing).toContain(`document:read:${scope}`);
    expect(listing).not.toContain(oldToken);
    const rotated = execFileSync(process.execPath, ['dist/connectors-admin.js', 'rotate', oldId, '--overlap-seconds', '30'], { env, encoding: 'utf8' });
    const newId = rotated.match(/Rotated grant ([0-9a-f-]+) -> ([0-9a-f-]+)/i)?.[2];
    const newToken = rotated.match(/New token \(showing once\): ([A-Za-z0-9_-]+)/)?.[1];
    expect(newId).toBeTruthy();
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);
    expect((await repository.authenticate(oldToken))?.client).toBe('grant-admin-fixture');
    expect((await repository.authenticate(newToken!))?.scopes).toEqual([`memory:read:${scope}`, `document:read:${scope}`]);
    expect((await admin.query('SELECT last_used_at FROM connector_grants WHERE id=$1', [newId])).rows[0].last_used_at).toBeTruthy();
    expect((await admin.query("SELECT count(*) FROM memory_audit WHERE action='connector_rotated' AND target_id=$1", [oldId])).rows[0].count).toBe('1');
    execFileSync(process.execPath, ['dist/connectors-admin.js', 'revoke', oldId], { env, encoding: 'utf8' });
    expect(await repository.authenticate(oldToken)).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/v1/documents', headers: { authorization: `Bearer ${oldToken}` } })).statusCode).toBe(401);
    execFileSync(process.execPath, ['dist/connectors-admin.js', 'revoke', newId!], { env, encoding: 'utf8' });
    expect(await repository.authenticate(newToken!)).toBeNull();

    const expiredToken = 'synthetic-expired-grant-token';
    await admin.query("INSERT INTO connector_grants(client,token_hash,scopes,expires_at) VALUES('expired-fixture',digest($1,'sha256'),$2,now()-interval '1 second')",
      [expiredToken, [`document:read:${scope}`]]);
    expect(await repository.authenticate(expiredToken)).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/v1/documents', headers: { authorization: `Bearer ${expiredToken}` } })).statusCode).toBe(401);

    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const created = execFileSync(process.execPath, ['dist/grant-connector.js', 'expiry-fixture', `document:read:${scope}`, `--expires-at=${expiresAt}`], { env, encoding: 'utf8' });
    const createdToken = created.match(/Token \(showing once\): ([A-Za-z0-9_-]+)/)?.[1];
    expect(createdToken).toBeTruthy();
    const createdRow = (await admin.query('SELECT id,scopes,expires_at FROM connector_grants WHERE token_hash=digest($1,\'sha256\')', [createdToken])).rows[0];
    expect(createdRow.scopes).toEqual([`document:read:${scope}`]);
    expect(Math.abs(new Date(createdRow.expires_at).valueOf() - Date.parse(expiresAt))).toBeLessThan(1000);
    expect((await repository.authenticate(createdToken!))?.client).toBe('expiry-fixture');
    execFileSync(process.execPath, ['dist/connectors-admin.js', 'revoke', createdRow.id], { env, encoding: 'utf8' });
  });
  let admin: Pool;
  let repository: PostgresMemoryRepository;
  let root: string;
  let store: FileBlobStore;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    const connectionString = requireTestDatabase(databaseUrl);
    const env = { ...process.env, DATABASE_URL: connectionString, NODE_ENV: 'test' };
    execFileSync(process.execPath, ['dist/migrate.js'], { env });
    // Migration ledger/idempotence is exercised through the actual entrypoint.
    const second = execFileSync(process.execPath, ['dist/migrate.js'], { env, encoding: 'utf8' });
    expect(second).toBe('');
    admin = new Pool({ connectionString, max: 2 });
    repository = new PostgresMemoryRepository(connectionString);
    root = await mkdtemp(join(tmpdir(), 'sapiens-pg-acceptance-'));
    store = new FileBlobStore(root);
    const grants = scopes.flatMap((scope) => ['read', 'write', 'approve', 'delete', 'export'].map((capability) => `memory:${capability}:${scope}`));
    grants.push(...scopes.flatMap((scope) => [`document:read:${scope}`, `document:manage:${scope}`]));
    await admin.query("INSERT INTO connector_grants (client,token_hash,scopes) VALUES ('integration',digest($1,'sha256'),$2)", [token, grants]);
    app = buildApp({ repository, blobStore: store });
  });

  afterAll(async () => {
    await app?.close();
    await repository?.close();
    await admin?.end();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('runs every migration once and verifies actual PostgreSQL/vector versions', async () => {
    const names = (await readdir(resolve('migrations'))).filter((name) => /^\d+_[a-z0-9_-]+\.sql$/.test(name)).sort();
    expect((await admin.query('SELECT name FROM schema_migrations ORDER BY name')).rows.map((row) => row.name)).toEqual(names);
    expect((await admin.query('SHOW server_version')).rows[0].server_version).toMatch(/^17\./);
    expect((await admin.query("SELECT extversion FROM pg_extension WHERE extname='vector'")).rows).toHaveLength(1);
    expect((await admin.query("SELECT extversion FROM pg_extension WHERE extname='pg_trgm'")).rows).toHaveLength(1);
    expect((await admin.query("SELECT indexname FROM pg_indexes WHERE indexname IN ('memory_items_content_trgm_idx','document_chunks_text_trgm_idx') ORDER BY indexname")).rows.map((row) => row.indexname))
      .toEqual(['document_chunks_text_trgm_idx','memory_items_content_trgm_idx']);
    expect((await admin.query("SELECT '[1,0,0]'::vector <=> '[1,0,0]'::vector AS distance")).rows[0].distance).toBe(0);
  });

  it('keeps real PostgreSQL connections bounded and grants a quiet client inference capacity during noisy saturation', async () => {
    const scope = 'f32_isolated_saturation';
    const noisyToken = 'synthetic-f32-noisy-client-token';
    const quietToken = 'synthetic-f32-quiet-client-token';
    const grants = [`memory:infer:${scope}`, `memory:write:${scope}`];
    await admin.query('INSERT INTO connector_grants(client,token_hash,scopes) VALUES($1,digest($2,\'sha256\'),$3),($4,digest($5,\'sha256\'),$3)',
      ['f32-noisy', noisyToken, grants, 'f32-quiet', quietToken]);

    let active = 0;
    let peakActive = 0;
    const releases: Array<() => void> = [];
    const saturationApp = buildApp({ repository, inference: { extract: async () => {
      active++;
      peakActive = Math.max(peakActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
      return [];
    } }, inferenceMaxConcurrent: 2, inferenceMaxPending: 4, inferenceMaxPerClient: 1, inferencePendingPerClient: 2,
    rateLimitMax: 100, ipRateLimitMax: 200 });
    const payload = { selectionConfirmed: true, text: 'Synthetic preference for deterministic service saturation.', scope, source: { type: 'user_input' } };
    const noisyResponses: number[] = [];
    const noisyRequests = Array.from({ length: 10 }, () => saturationApp.inject({ method: 'POST', url: '/v1/memories/extract',
      headers: { authorization: `Bearer ${noisyToken}` }, payload }).then((response) => { noisyResponses.push(response.statusCode); return response; }));
    const waitUntil = async (check: () => boolean) => {
      for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    };
    try {
      await waitUntil(() => active === 1 && noisyResponses.length >= 7);
      expect(noisyResponses.filter((status) => status === 503)).toHaveLength(7);
      const quietRequest = saturationApp.inject({ method: 'POST', url: '/v1/memories/extract',
        headers: { authorization: `Bearer ${quietToken}` }, payload });
      await waitUntil(() => active === 2);

      const connectionSamples: number[] = [];
      const probeRequests = Array.from({ length: 40 }, () => saturationApp.inject({ method: 'GET', url: '/v1/me',
        headers: { authorization: `Bearer ${noisyToken}` } }));
      for (let i = 0; i < 12; i++) {
        const count = await admin.query<{ count: number }>("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND application_name='sapiens'");
        connectionSamples.push(count.rows[0]!.count);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(Math.max(...connectionSamples)).toBeLessThanOrEqual(8);
      expect(peakActive).toBe(2);

      let allDone = false;
      const allRequests = Promise.all([Promise.all(noisyRequests), quietRequest, Promise.all(probeRequests)])
        .then((results) => { allDone = true; return results; });
      for (let i = 0; i < 100 && !allDone; i++) {
        for (const release of releases.splice(0)) release();
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const [noisyResults, quietResult, probeResults] = await allRequests;
      expect(quietResult.statusCode).toBe(201);
      expect(probeResults.every((response) => response.statusCode === 200)).toBe(true);
      expect(noisyResults.filter((response) => response.statusCode === 503)).toHaveLength(7);
      expect(peakActive).toBeLessThanOrEqual(2);
    } finally {
      for (const release of releases.splice(0)) release();
      await saturationApp.close();
      await admin.query('DELETE FROM connector_grants WHERE token_hash IN (digest($1,\'sha256\'),digest($2,\'sha256\'))', [noisyToken, quietToken]);
    }
  });

  it('resolves an isolated Homo book pack with exact evidence, byte limits and consumer lifecycle', async () => {
    const ownerToken = 'synthetic-f28-book-owner-token';
    const consumerToken = 'synthetic-f28-book-a-consumer-token';
    const memoryA = 'homo-book-a-memory'; const docsA = 'homo-book-a-docs';
    const memoryB = 'homo-book-b-memory'; const docsB = 'homo-book-b-docs';
    const lifecycleScope = 'homo-book-a-lifecycle';
    const ownerScopes = [memoryA,memoryB,lifecycleScope].flatMap((scope) => [`memory:approve:${scope}`,`memory:read:${scope}`,`memory:write:${scope}`,`memory:delete:${scope}`,`memory:edit-confirmed:${scope}`])
      .concat([docsA,docsB].flatMap((scope) => [`document:read:${scope}`,`document:write:${scope}`,`document:manage:${scope}`]));
    const consumerScopes = [`memory:read:${memoryA}`,`memory:write:${lifecycleScope}`,`memory:delete:${lifecycleScope}`,`document:read:${docsA}`];
    await admin.query('INSERT INTO connector_grants(client,token_hash,scopes) VALUES($1,digest($2,\'sha256\'),$3),($4,digest($5,\'sha256\'),$6)',
      ['f28-book-owner',ownerToken,ownerScopes,'f28-book-a-consumer',consumerToken,consumerScopes]);
    const ownerHeaders = { authorization: `Bearer ${ownerToken}` }; const consumerHeaders = { authorization: `Bearer ${consumerToken}` };
    for (const [scope, content] of [[docsA,'Homo Book A chapter evidence: the river archive opens at dawn.'],[docsB,'Homo Book B private evidence: the hidden observatory is west.']] as const) {
      expect((await app.inject({ method: 'POST', url: '/v1/documents', headers: ownerHeaders,
        payload: { title: `Synthetic ${scope}`, content, scope } })).statusCode).toBe(201);
    }
    await processNextJob({ repository, blobStore: store }); await processNextJob({ repository, blobStore: store });
    const selected = await repository.propose({ ...baseProposal(memoryA), content: 'Homo Book A protagonist is called Mira.', topic: 'character', source: { type: 'document', client: 'homo-fixture', reference: 'homo:book-a:chapter-1' } });
    await repository.transition(selected.id, 'confirmed', 'f28-book-owner', [memoryA], { expectedRevision: 1 });
    const foreign = await repository.propose({ ...baseProposal(memoryB), content: 'Homo Book B protagonist is called Nera.', topic: 'character', source: { type: 'document', client: 'homo-fixture', reference: 'homo:book-b:chapter-1' } });
    await repository.transition(foreign.id, 'confirmed', 'f28-book-owner', [memoryB], { expectedRevision: 1 });
    const writePack = (externalId: string, memoryScope: string, documentScope: string) => app.inject({ method: 'PUT', url: '/v1/knowledge-packs', headers: ownerHeaders,
      payload: { kind: 'book', externalId, label: externalId, memoryScopes: [memoryScope], documentScopes: [documentScope],
        maxContextBytes: 1400, memoryLimit: 10, documentLimit: 5, fallback: 'recent' } });
    const packAResponse = await writePack('homo:book-a',memoryA,docsA); const packBResponse = await writePack('homo:book-b',memoryB,docsB);
    expect(packAResponse.statusCode).toBe(200); expect(packAResponse.json().version).toBe(1); expect(packBResponse.statusCode).toBe(200);
    const resolved = await app.inject({ method: 'POST', url: `/v1/knowledge-packs/${packAResponse.json().id}/resolve`, headers: consumerHeaders,
      payload: { query: 'river', purpose: 'chapter-writing' } });
    expect(resolved.statusCode).toBe(200);
    const result = resolved.json();
    expect(result.scopes).toEqual({ memories: [memoryA], documents: [docsA] });
    expect(result.items).toMatchObject([{ id: selected.id, revision: 2, evidenceVersion: 'revision:2', selectionReason: 'recent_fallback' }]);
    expect(result.documents).toHaveLength(1);
    const citation = result.documents[0];
    expect(citation).toMatchObject({ scope: docsA, generation: 1, contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/), locator: expect.any(Object) });
    expect(result.citationIds).toContain(citation.chunkId); expect(result.sourceIds).toContain(selected.id);
    expect(Buffer.byteLength(result.contextText)).toBe(result.budget.usedBytes);
    expect(result.budget.usedBytes).toBeLessThanOrEqual(result.budget.maxContextBytes);
    expect(result.contextText).not.toContain('Nera'); expect(result.contextText).not.toContain('observatory');
    expect((await app.inject({ method: 'POST', url: `/v1/knowledge-packs/${packBResponse.json().id}/resolve`, headers: consumerHeaders,
      payload: { query: 'Nera', purpose: 'chapter-writing' } })).statusCode).toBe(403);
    const exactVersion = await app.inject({ method: 'GET', url: `/v1/documents/${citation.documentId}/versions/${citation.generation}`, headers: consumerHeaders });
    expect(exactVersion.statusCode).toBe(200);
    expect(exactVersion.json()).toMatchObject({ generation: citation.generation, contentSha256: citation.contentSha256 });
    const created = await app.inject({ method: 'POST', url: '/v1/memories', headers: consumerHeaders, payload: {
      content: 'A synthetic chapter drafting reminder.', kind: 'procedure', horizon: 'medium', topic: 'chapter-workflow', scope: lifecycleScope,
      source: { type: 'user_input', reference: 'homo:book-a:session-1' } } });
    expect(created.statusCode).toBe(201);
    const corrected = await app.inject({ method: 'PATCH', url: `/v1/memories/${created.json().id}`, headers: { ...consumerHeaders, 'if-match': '"revision-1"' },
      payload: { content: 'A corrected synthetic chapter drafting reminder.' } });
    expect(corrected.statusCode).toBe(200); expect(corrected.json().revision).toBe(2);
    const forgotten = await app.inject({ method: 'DELETE', url: `/v1/memories/${created.json().id}`, headers: consumerHeaders });
    expect(forgotten.statusCode).toBe(200); expect(forgotten.json().targetKind).toBe('memory');
    expect(await repository.get(created.json().id, [lifecycleScope])).toBeNull();
    await repository.forget(selected.id,'f28-book-owner',[memoryA]); await repository.forget(foreign.id,'f28-book-owner',[memoryB]);
    await app.inject({ method: 'DELETE', url: `/v1/documents/${citation.documentId}`, headers: ownerHeaders });
  });

  it('exports a hashed owner package, previews without writes and resumes an interrupted logical import', async () => {
    const ownerToken = 'synthetic-f29-portability-owner-token';
    const sourceMemoryScope = 'portable-source-memory'; const targetMemoryScope = 'portable-target-memory';
    const sourceDocumentScope = 'portable-source-docs'; const targetDocumentScope = 'portable-target-docs';
    const grants = [sourceMemoryScope,targetMemoryScope].flatMap((scope) => [`memory:read:${scope}`,`memory:write:${scope}`,`memory:export:${scope}`,`memory:approve:${scope}`])
      .concat([sourceDocumentScope,targetDocumentScope].flatMap((scope) => [`document:read:${scope}`,`document:write:${scope}`,`document:manage:${scope}`,`document:delete:${scope}`]));
    await admin.query('INSERT INTO connector_grants(client,token_hash,scopes) VALUES($1,digest($2,\'sha256\'),$3)', ['f29-portability-owner',ownerToken,grants]);
    const scopePolicy = { short: { validityDays: null, reviewDays: null }, medium: { validityDays: 180, reviewDays: 90 }, long: { validityDays: null, reviewDays: null } };
    await repository.setHorizonPolicy!(sourceMemoryScope, scopePolicy, 'f29-portability-owner');
    const originalText = 'Portable synthetic source original with provenance label café and river map.';
    const original = await app.inject({ method: 'POST', url: '/v1/documents', headers: { authorization: `Bearer ${ownerToken}` },
      payload: { title: 'Portable source original', content: originalText, scope: sourceDocumentScope } });
    expect(original.statusCode).toBe(201);
    await processNextJob({ repository, blobStore: store });
    const sourceMemory = await repository.propose({ ...baseProposal(sourceMemoryScope), content: 'Portable source memory remains exactly scoped.', topic: 'portability',
      source: { type: 'document', client: 'f29-source-client', reference: 'source-book:chapter-8', capturedAt: '2026-11-24T12:00:00Z' } });
    await repository.addEvidenceSource!(sourceMemory.id, [sourceMemoryScope], { type: 'decision', sourceIdentity: 'homo:book-a:decision:8',
      sourceVersion: 'chapter-v4', locator: { chapter: 8, paragraph: 3 }, excerpt: 'A selected synthetic source excerpt.' }, 'f29-portability-owner');
    await repository.transition(sourceMemory.id, 'confirmed', 'f29-portability-owner', [sourceMemoryScope], { expectedRevision: 1 });
    const temp = await mkdtemp(join(root, 'portable-f29-'));
    const packagePath = join(temp, 'owner-package.json'); const mappingPath = join(temp, 'scope-map.json'); const manifestPath = join(temp, 'import-manifest.json');
    await writeFile(mappingPath, JSON.stringify({ memoryScopes: { [sourceMemoryScope]: targetMemoryScope }, documentScopes: { [sourceDocumentScope]: targetDocumentScope } }), { mode: 0o600 });
    const apiFetch: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input)); const headers = Object.fromEntries(new Headers(init.headers).entries());
      const response = await app.inject({ method: (init.method ?? 'GET') as 'GET'|'POST'|'PUT'|'PATCH'|'DELETE',
        url: `${url.pathname}${url.search}`, headers, ...(init.body === undefined ? {} : { payload: typeof init.body === 'string' ? init.body : Buffer.from(init.body as Uint8Array) }) });
      return new Response(response.statusCode === 204 ? null : response.rawPayload, { status: response.statusCode, headers: response.headers as Record<string,string> });
    };
    const env = { SAPIENS_URL: 'http://sapiens.integration.invalid', SAPIENS_TOKEN: ownerToken };
    const run = (args: string[], fetcher: typeof fetch = apiFetch) => runPortableCli(args, env, { stdout: () => {}, stderr: () => {} }, fetcher);
    expect(await run(['export','--memory-scopes',sourceMemoryScope,'--document-scopes',sourceDocumentScope,'--include-originals','true',
      '--include-policies','true','--output',packagePath])).toBe(0);
    const pkg = validatePortablePackage(JSON.parse(await readFile(packagePath, 'utf8')));
    expect(pkg.memories).toMatchObject([{ record: { id: sourceMemory.id, source: { reference: 'source-book:chapter-8' },
      evidenceSources: [{ sourceIdentity: 'homo:book-a:decision:8' }] }, versions: expect.any(Array) }]);
    expect(pkg.documents).toMatchObject([{ document: { contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/) }, original: { byteLength: Buffer.byteLength(originalText) } }]);
    expect(pkg.policies).toMatchObject([{ scope: sourceMemoryScope, policies: scopePolicy }]);
    expect(await readFile(packagePath, 'utf8')).not.toContain(ownerToken);
    const planArgs = ['--file',packagePath,'--mapping',mappingPath];
    expect(await run(['preview',...planArgs])).toBe(0);
    expect(await repository.export([targetMemoryScope])).toHaveLength(0);
    expect((await repository.listDocuments([targetDocumentScope],100)).items).toHaveLength(0);
    let failUpload = true;
    const interruptingFetch: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      if (failUpload && url.pathname === '/v1/documents/upload') { failUpload = false; return new Response(JSON.stringify({ error: 'synthetic_interruption' }), { status: 503 }); }
      return apiFetch(input, init);
    };
    const applyArgs = ['import',...planArgs,'--manifest',manifestPath,'--apply','true'];
    expect(await run(applyArgs, interruptingFetch)).toBe(1);
    const partialManifest = JSON.parse(await readFile(manifestPath,'utf8'));
    expect(partialManifest.memories[sourceMemory.id].status).toBe('confirmed');
    expect(await repository.export([targetMemoryScope])).toHaveLength(1);
    expect(await run(applyArgs)).toBe(0);
    const importedMemories = await repository.export([targetMemoryScope]);
    expect(importedMemories).toHaveLength(1);
    expect(importedMemories[0]).toMatchObject({ status: 'confirmed', content: sourceMemory.content,
      source: { type: 'document', reference: 'source-book:chapter-8', client: 'f29-portability-owner' },
      evidenceSources: [{ sourceIdentity: expect.stringContaining('sapiens-portable:'), sourceVersion: 'f29-source-client' },
        { sourceIdentity: 'homo:book-a:decision:8', sourceVersion: 'chapter-v4' }] });
    const importedDocuments = await repository.listDocuments([targetDocumentScope],100);
    expect(importedDocuments.items).toHaveLength(1);
    expect(importedDocuments.items[0]).toMatchObject({ contentSha256: pkg.documents[0]!.document.contentSha256, originalByteLength: Buffer.byteLength(originalText) });
    expect(await repository.getHorizonPolicy!(targetMemoryScope)).toEqual(scopePolicy);
    const finishedManifest = JSON.parse(await readFile(manifestPath,'utf8'));
    expect(finishedManifest).toMatchObject({ format: 'sapiens-import-manifest-v1', packageSha256: pkg.integrity.digest,
      memories: { [sourceMemory.id]: { targetId: importedMemories[0]!.id, status: 'confirmed' } }, documents: { [pkg.documents[0]!.document.id]: { status: 'restored' } },
      policies: { [sourceMemoryScope]: { status: 'applied' } } });
    await repository.deleteDocument!(importedDocuments.items[0]!.id, 'f29-portability-owner', [targetDocumentScope]);
    while (await processNextJob({ repository, blobStore: store })) { /* drain only the synthetic fixture jobs */ }
    await rm(temp, { recursive: true, force: true });
  });

  it('loads an env file into preflight, reports applied schema and redacts database credentials', async () => {
    const envFile = join(root, '.env.preflight');
    await writeFile(envFile, `DATABASE_URL=${databaseUrl}\nINFERENCE_BASE_URL=\nSAPIENS_BLOB_DIR=${join(root, 'blobs')}\n`);
    const output = execFileSync(process.execPath, ['--env-file', envFile, 'dist/preflight.js'], {
      encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'test' },
    });
    const result = JSON.parse(output);
    expect(result).toMatchObject({ configValid: true, schema: { ready: true, requiredVersion: '023_canonical-facts.sql', missing: [] },
      optionalDependencies: { inference: { configured: false, ready: null }, embedding: { configured: false, ready: null } } });
    expect(output).toContain('credentials');
    expect(output).not.toContain('sapiens_test@');

    const port = await new Promise<number>((resolvePort, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address();
        if (!address || typeof address === 'string') return reject(new Error('ephemeral_port_unavailable'));
        const value = address.port;
        probe.close((error) => error ? reject(error) : resolvePort(value));
      });
    });
    const runtimeEnv = join(root, '.env.runtime');
    await writeFile(runtimeEnv, `DATABASE_URL=${databaseUrl}\nSAPIENS_HOST=127.0.0.1\nSAPIENS_PORT=${port}\nSAPIENS_BLOB_DIR=${join(root, 'blobs')}\nINFERENCE_BASE_URL=\n`);
    const server = spawn(process.execPath, ['--env-file', runtimeEnv, 'dist/server.js'], { env: { NODE_ENV: 'test', PATH: process.env.PATH } });
    let ready = false;
    try {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (server.exitCode !== null) break;
        try { ready = (await fetch(`http://127.0.0.1:${port}/ready`)).ok; } catch { /* wait for startup */ }
        if (ready) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      expect(ready).toBe(true);
    } finally {
      if (server.exitCode === null) {
        const exited = once(server, 'exit');
        server.kill('SIGTERM');
        await exited;
      }
    }
  });

  it('does not claim PostgreSQL jobs while the required migration version is absent', async () => {
    const scope = 'schema_gate_scope';
    const queued = await repository.enqueueEmbeddingBackfill!([scope]);
    await admin.query("DELETE FROM schema_migrations WHERE name='020_knowledge-packs.sql'");
    try {
      expect(await repository.getSchemaStatus!()).toMatchObject({ ready: false, requiredVersion: '023_canonical-facts.sql' });
      expect(await processNextJob({ repository, blobStore: store })).toBe(false);
      expect((await admin.query('SELECT status FROM jobs WHERE id=$1', [queued.id])).rows[0]?.status).toBe('pending');
    } finally {
      await admin.query('DELETE FROM jobs WHERE id=$1', [queued.id]);
      await admin.query("INSERT INTO schema_migrations(name) VALUES('020_knowledge-packs.sql') ON CONFLICT DO NOTHING");
    }
  });

  it('upgrades a populated pre-lease database without losing memory or stranding old claims', async () => {
    const name = `sapiens_test_${randomBytes(6).toString('hex')}`;
    const target = new URL(databaseUrl!); target.pathname = `/${name}`;
    requireTestDatabase(target.href);
    await admin.query(`CREATE DATABASE "${name}"`);
    const old = new Pool({ connectionString: target.href, max: 1 });
    try {
      await old.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
      const files = (await readdir('migrations')).filter((file) => /^00[123]_/.test(file)).sort();
      for (const file of files) {
        await old.query(await readFile(join('migrations', file), 'utf8'));
        await old.query('INSERT INTO schema_migrations(name) VALUES($1)', [file]);
      }
      const memory = (await old.query("INSERT INTO memory_items(content,kind,horizon,topic,confidence) VALUES('Synthetic legacy memory','fact','long','upgrade',1) RETURNING id")).rows[0];
      await old.query("INSERT INTO memory_sources(memory_id,source_type,client) VALUES($1,'user_input','integration')", [memory.id]);
      await old.query("INSERT INTO memory_versions(memory_id,content,changed_by) VALUES($1,'Earlier legacy content','legacy')", [memory.id]);
      const job = (await old.query("INSERT INTO jobs(kind,payload,status,attempts,locked_at) VALUES('memory_expire','{\"scopes\":[]}'::jsonb,'running',1,now()) RETURNING id")).rows[0];
      execFileSync(process.execPath, ['dist/migrate.js'], { env: { ...process.env, DATABASE_URL: target.href } });
      expect((await old.query('SELECT content FROM memory_items WHERE id=$1', [memory.id])).rows[0].content).toBe('Synthetic legacy memory');
      const history = (await old.query('SELECT revision,snapshot,content FROM memory_versions WHERE memory_id=$1 ORDER BY id', [memory.id])).rows;
      expect(history).toHaveLength(2);
      expect(history[0]).toEqual({ revision: null, snapshot: null, content: 'Earlier legacy content' });
      expect(history[1].revision).toBe(1);
      expect(history[1].snapshot.content).toBe('Synthetic legacy memory');
      expect((await old.query('SELECT status,lease_token FROM jobs WHERE id=$1', [job.id])).rows[0]).toEqual({ status: 'pending', lease_token: null });
    } finally {
      await old.end();
      await admin.query(`DROP DATABASE "${name}"`);
    }
  });

  it('rolls back invalid proposals without orphan rows, sources or audit', async () => {
    const before = await admin.query('SELECT (SELECT count(*)::int FROM memory_items) AS items,(SELECT count(*)::int FROM memory_sources) AS sources,(SELECT count(*)::int FROM memory_audit) AS audit');
    await expect(repository.propose({ ...baseProposal(), confidence: 2 })).rejects.toThrow();
    const after = await admin.query('SELECT (SELECT count(*)::int FROM memory_items) AS items,(SELECT count(*)::int FROM memory_sources) AS sources,(SELECT count(*)::int FROM memory_audit) AS audit');
    expect(after.rows).toEqual(before.rows);
  });

  it('records complete metadata and provenance snapshots for successive memory revisions', async () => {
    const initial = await repository.propose({ ...baseProposal('revision_test'), horizon: 'short', topic: 'revision baseline', confidence: 0.5 });
    expect(initial.revision).toBe(1);
    const corrected = await repository.correct(initial.id, { content: 'Synthetic corrected revision', horizon: 'long', topic: 'revision changed', confidence: 0.9, validUntil: '2099-01-01T00:00:00.000Z' }, 'editor', ['revision_test']);
    expect(corrected?.revision).toBe(2);
    const confirmed = await repository.transition(initial.id, 'confirmed', 'reviewer', ['revision_test']);
    expect(confirmed?.revision).toBe(3);
    const history = (await repository.versions(initial.id, ['revision_test']))!;
    expect(history.map((row) => row.revision)).toEqual([3, 2, 1]);
    expect(history[1]?.snapshot).toMatchObject({ revision: 2, content: 'Synthetic corrected revision', horizon: 'long', topic: 'revision changed', confidence: 0.9, status: 'proposed' });
    expect(Date.parse(history[1]!.snapshot!.validUntil as string)).toBe(Date.parse('2099-01-01T00:00:00.000Z'));
    expect(history[2]?.snapshot).toMatchObject({ revision: 1, horizon: 'short', topic: 'revision baseline', confidence: 0.5 });
    expect(history[2]?.snapshot?.sources).toMatchObject([{ client: 'integration' }]);
    expect(history[0]?.changedBy).toBe('reviewer');
  });

  it('conflicts concurrent HTTP corrections and refuses stale approvals while enforcing owner edit grants', async () => {
    const scope = 'revision_concurrency';
    const credentials = 'synthetic-revision-client';
    const owner = 'synthetic-revision-owner';
    const grants = ['read', 'write', 'approve'].map((action) => `memory:${action}:${scope}`);
    await admin.query("INSERT INTO connector_grants(client,token_hash,scopes) VALUES ('revision-client',digest($1,'sha256'),$2),('revision-owner',digest($3,'sha256'),$4)", [credentials, grants, owner, [...grants, `memory:edit-confirmed:${scope}`]]);
    const initial = await repository.propose(baseProposal(scope));
    for (const suffix of ['', '/confirm', '/reject']) {
      const missing = await app.inject({ method: suffix ? 'POST' : 'PATCH', url: `/v1/memories/${initial.id}${suffix}`, headers: { authorization: `Bearer ${credentials}` }, ...(suffix ? {} : { payload: { topic: 'Missing revision' } }) });
      expect(missing.statusCode).toBe(428);
      expect(missing.json()).toEqual({ error: 'revision_precondition_required' });
    }
    const headers = { authorization: `Bearer ${credentials}`, 'if-match': '"revision-1"' };
    const edits = await Promise.all(['Synthetic concurrent edit A', 'Synthetic concurrent edit B'].map((content) => app.inject({ method: 'PATCH', url: `/v1/memories/${initial.id}`, headers, payload: { content } })));
    expect(edits.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(edits.find((response) => response.statusCode === 409)?.json()).toEqual({ error: 'memory_revision_conflict' });
    const confirm = (revision: number) => app.inject({ method: 'POST', url: `/v1/memories/${initial.id}/confirm`, headers: { ...headers, 'if-match': `"revision-${revision}"` } });
    expect((await confirm(1)).statusCode).toBe(409);
    const activated = await confirm(2);
    expect(activated.statusCode).toBe(200);
    expect(activated.json()).toMatchObject({ revision: 3, status: 'confirmed' });
    const audit = (await admin.query("SELECT metadata,actor_client FROM memory_audit WHERE memory_id=$1 AND action='confirm'", [initial.id])).rows;
    expect(audit).toEqual([{ actor_client: 'revision-client', metadata: { reviewedRevision: 2, resultingRevision: 3 } }]);
    const ordinaryEdit = await app.inject({ method: 'PATCH', url: `/v1/memories/${initial.id}`, headers: { ...headers, 'if-match': '"revision-3"' }, payload: { topic: 'Requires renewed review' } });
    expect(ordinaryEdit.statusCode).toBe(403);
    expect(ordinaryEdit.json()).toEqual({ error: 'confirmed_edit_forbidden' });
    const ownerHeaders = { ...headers, 'if-match': '"revision-3"', 'x-sapiens-edit-mode': 'owner' };
    expect((await app.inject({ method: 'PATCH', url: `/v1/memories/${initial.id}`, headers: ownerHeaders, payload: { topic: 'Not authorized' } })).statusCode).toBe(403);
    const ownerEdit = await app.inject({ method: 'PATCH', url: `/v1/memories/${initial.id}`, headers: { ...ownerHeaders, authorization: `Bearer ${owner}` }, payload: { topic: 'Explicit owner correction' } });
    expect(ownerEdit.json()).toMatchObject({ revision: 4, status: 'confirmed' });
    expect((await repository.versions(initial.id, [scope]))).toHaveLength(4);
    const malformed = await app.inject({ method: 'PATCH', url: `/v1/memories/${initial.id}`, headers: { ...headers, 'if-match': '*' }, payload: { topic: 'Malformed precondition' } });
    expect(malformed.statusCode).toBe(400);
    const invisible = await app.inject({ method: 'PATCH', url: `/v1/memories/${initial.id}`, headers: { authorization: `Bearer ${token}`, 'if-match': '"revision-1"' }, payload: { topic: 'Invisible revision' } });
    expect(invisible.statusCode).toBe(404);
  });

  it('uses scope/status/time constraints in real query and fallback recall', async () => {
    const confirmed = await repository.propose(baseProposal());
    await repository.transition(confirmed.id, 'confirmed', 'integration', ['personal']);
    for (const input of [
      { ...baseProposal(), content: 'Synthetic future preference.', validFrom: '2099-01-01T00:00:00Z' },
      { ...baseProposal(), content: 'Synthetic expired preference.', validFrom: '2000-01-01T00:00:00Z', validUntil: '2001-01-01T00:00:00Z' },
      { ...baseProposal('project:a'), content: 'Synthetic other scope preference.' },
    ]) {
      const proposal = await repository.propose(input);
      await repository.transition(proposal.id, 'confirmed', 'integration', [input.scope]);
    }
    await repository.propose({ ...baseProposal(), content: 'Synthetic proposed preference.' });
    const rejected = await repository.propose({ ...baseProposal(), content: 'Synthetic rejected preference.' });
    await repository.transition(rejected.id, 'rejected', 'integration', ['personal']);
    const headers = { authorization: `Bearer ${token}` };
    for (const payload of [
      { query: 'zzzznohitzzzz', scope: 'personal', fallback: 'recent' },
      { query: '*', scope: 'personal', mode: 'recent' },
      { query: 'preference', scope: 'personal' },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/v1/memories/search', headers, payload });
      expect(response.statusCode).toBe(200);
      expect(response.json().items.map((row: { id: string }) => row.id)).toEqual([confirmed.id]);
    }
    const context = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: { query: 'zzzznohitzzzz', scope: 'personal', purpose: 'test', fallback: 'recent' } });
    expect(context.json()).toMatchObject({ fallbackUsed: true, recallMode: 'recent', sourceIds: [confirmed.id] });
    expect((await app.inject({ method: 'POST', url: '/v1/context', headers, payload: { query: 'preference', scope: 'forbidden', purpose: 'test', fallback: 'recent' } })).statusCode).toBe(403);
  });

  it('validates stored temporal windows, previews horizon policy and schedules idempotent expiration', async () => {
    const scope = 'horizon_policy_f08';
    const policyToken = 'synthetic-f08-policy-token';
    await admin.query("INSERT INTO connector_grants(client,token_hash,scopes) VALUES('integration-f08',digest($1,'sha256'),$2)", [policyToken, [`memory:approve:${scope}`, `memory:write:${scope}`]]);
    const existing = await repository.propose({ ...baseProposal(scope), horizon: 'long' });
    const headers = { authorization: `Bearer ${policyToken}` };
    const preview = await app.inject({ method: 'GET', url: `/v1/memory-policies/${scope}/preview`, headers });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ existingRecordsChanged: 0, mode: 'new_records_only', existingCandidates: [{ horizon: 'long', candidates: 1 }] });
    const policy = {
      short: { validityDays: 1, reviewDays: 30 },
      medium: { validityDays: null, reviewDays: 30 },
      long: { validityDays: null, reviewDays: null },
    };
    expect((await app.inject({ method: 'PUT', url: `/v1/memory-policies/${scope}`, headers, payload: policy })).statusCode).toBe(200);
    const afterPolicy = await repository.get(existing.id, [scope]);
    expect(afterPolicy?.reviewDueAt).toBeUndefined();

    const created = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload: {
      content: 'Synthetic short horizon policy memory.', kind: 'fact', horizon: 'short', topic: 'policy', scope,
      confidence: 0.8, source: { type: 'user_input', reference: 'policy-test' },
    } });
    expect(created.statusCode).toBe(201);
    expect(Date.parse(created.json().validUntil)).toBeGreaterThan(Date.now());
    expect(Date.parse(created.json().reviewDueAt)).toBeGreaterThan(Date.parse(created.json().validUntil));

    const invalidCreate = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload: {
      content: 'Synthetic invalid past expiration.', kind: 'fact', horizon: 'long', topic: 'past', scope,
      confidence: 0.8, validUntil: '2001-01-01T00:00:00.000Z', source: { type: 'user_input' },
    } });
    expect(invalidCreate.statusCode).toBe(400);

    const due = await repository.propose({ ...baseProposal(scope), content: 'Synthetic due memory for expiration.', validFrom: '2000-01-01T00:00:00.000Z' });
    await admin.query("UPDATE memory_items SET valid_until=now()-interval '1 second' WHERE id=$1", [due.id]);
    expect(await repository.listScopesWithDueMemories()).toContain(scope);
    expect(await repository.search('Synthetic due memory', 5, [scope])).toEqual([]);
    expect(await repository.expireDue('worker', [scope])).toBeGreaterThanOrEqual(1);
    expect(await repository.expireDue('worker', [scope])).toBe(0);

    const future = await repository.propose({ ...baseProposal(scope), content: 'Synthetic future correction fence.', validFrom: '2099-01-01T00:00:00.000Z' });
    const correction = await app.inject({ method: 'PATCH', url: `/v1/memories/${future.id}`, headers: { ...headers, 'if-match': '"revision-1"' }, payload: { validUntil: '2098-01-01T00:00:00.000Z' } });
    expect(correction.statusCode).toBe(400);
  });

  it('runs actual profile/vector SQL without crossing scopes or validity', async () => {
    const active = (await repository.recent(5, ['personal']))[0]!;
    const profile = await repository.ensureEmbeddingProfile('synthetic', 'test-3d', 3);
    await repository.setMemoryEmbedding(active.id, profile, [1, 0, 0], {
      revision: active.revision,
      inputSha256: createHash('sha256').update(`${active.topic}: ${active.content}`).digest('hex'),
      modelFingerprint: createHash('sha256').update('synthetic:test-3d').digest('hex'),
    });
    const hits = await repository.search('zzzznohitzzzz', 5, ['personal'], { profileId: profile, vector: [1, 0, 0] });
    expect(hits.map((row) => row.id)).toEqual([active.id]);
    expect(await repository.search('zzzznohitzzzz', 5, ['project_a'], { profileId: profile, vector: [1, 0, 0] })).toEqual([]);
  });

  it('evaluates labeled synthetic hybrid retrieval with a negative abstention threshold and scope isolation', async () => {
    const scope = 'retrieval_eval_f09';
    const profile = await repository.ensureEmbeddingProfile('synthetic', 'retrieval-eval-2d', 2);
    const fingerprint = createHash('sha256').update('synthetic:retrieval-eval-2d').digest('hex');
    const relevant = await repository.propose({ ...baseProposal(scope), content: 'Synthetic preference for concise Italian responses.', topic: 'italian-style' });
    const irrelevant = await repository.propose({ ...baseProposal(scope), content: 'Synthetic preference about alpine gardening.', topic: 'gardening' });
    const forbidden = await repository.propose({ ...baseProposal('retrieval_eval_forbidden_f09'), content: 'Synthetic confidential note about concise responses.', topic: 'private-style' });
    for (const item of [relevant, irrelevant, forbidden]) await repository.transition(item.id, 'confirmed', 'integration', [item.scope]);
    const fence = (item: typeof relevant) => ({ revision: item.revision + 1, inputSha256: createHash('sha256').update(`${item.topic}: ${item.content}`).digest('hex'), modelFingerprint: fingerprint });
    expect(await repository.setMemoryEmbedding(relevant.id, profile, [0.8, 0.6], fence(relevant))).toBe(true);
    expect(await repository.setMemoryEmbedding(irrelevant.id, profile, [0.6, 0.8], fence(irrelevant))).toBe(true);
    expect(await repository.setMemoryEmbedding(forbidden.id, profile, [1, 0], fence(forbidden))).toBe(true);
    const query = { profileId: profile, vector: [1, 0], modelFingerprint: fingerprint, minSimilarity: 0.7 };
    const paraphraseHits = await repository.search('brevity in romance tongue', 10, [scope], query);
    expect(paraphraseHits.map((item) => item.id)).toEqual([relevant.id]);
    expect(await repository.search('brevity in romance tongue', 10, [scope])).toEqual([]);
    const negativeHits = await repository.search('unrelated synthetic negative query', 10, [scope], { ...query, vector: [-0.8, 0.6] });
    expect(negativeHits).toEqual([]);
    expect(paraphraseHits.some((item) => item.id === forbidden.id)).toBe(false);
  });

  it('invalidates stale memory vectors, rejects delayed embeddings and publishes current fence only', async () => {
    const item = await repository.propose(baseProposal('project:a'));
    const profile = await repository.ensureEmbeddingProfile('synthetic', 'freshness-3d', 3);
    const inputHash = createHash('sha256').update(`${item.topic}: ${item.content}`).digest('hex');
    const fingerprint = createHash('sha256').update('synthetic:freshness-3d').digest('hex');
    expect(await repository.setMemoryEmbedding(item.id, profile, [1, 0, 0], { revision: 1, inputSha256: inputHash, modelFingerprint: fingerprint })).toBe(true);
    expect(await repository.correct(item.id, { content: 'Synthetic new memory revision' }, 'integration', ['project:a'], { expectedRevision: 1 })).toMatchObject({ revision: 2 });
    expect(await repository.search('unrelated semantic query', 5, ['project:a'], { profileId: profile, vector: [1, 0, 0] })).toEqual([]);
    expect(await repository.setMemoryEmbedding(item.id, profile, [0, 1, 0], { revision: 1, inputSha256: inputHash, modelFingerprint: fingerprint })).toBe(false);
    const current = await repository.get(item.id, ['project:a']);
    const freshHash = createHash('sha256').update(`${current!.topic}: ${current!.content}`).digest('hex');
    expect(await repository.setMemoryEmbedding(item.id, profile, [0, 1, 0], { revision: 2, inputSha256: freshHash, modelFingerprint: fingerprint })).toBe(true);
  });

  it('enqueues and executes scoped embedding backfill for memories and existing chunks', async () => {
    const scope = 'embedding_backfill_scope';
    const memory = await repository.propose(baseProposal(scope));
    const content = 'Synthetic already indexed chunk for embedding repair.';
    const contentHash = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey(scope, contentHash);
    await store.put(blobKey, content);
    const document = await repository.registerDocument({ title: 'Backfill fixture', mimeType: 'text/plain', contentSha256: contentHash, blobKey, scope, actorClient: 'integration' });
    await repository.replaceDocumentChunks(document.id, [{ ordinal: 0, textContent: content, sha256: contentHash, locator: { start: 0, end: content.length } }], 'indexed', { generation: document.generation! });
    const item = (await repository.listChunksMissingEmbedding('00000000-0000-4000-8000-000000000000', [scope], 10, 'new-model-digest'))[0]!;
    expect(item.textContent).toBe(content);
    const queued = await repository.enqueueEmbeddingBackfill!([scope]);
    expect(queued).toMatchObject({ kind: 'embedding_backfill', status: 'pending', payload: { scopes: [scope] } });
    let calls = 0;
    const provider = { provider: 'synthetic', model: 'backfill-3d', embed: async (input: string) => { calls++; return input === 'sapiens' ? [0, 0, 1] : [1, 0, 0]; } };
    expect(await processNextJob({ repository, blobStore: store, embedding: provider })).toBe(true);
    expect(calls).toBe(3);
    expect((await admin.query('SELECT embedding_status,embedding_revision,embedding_input_sha256 FROM memory_items WHERE id=$1', [memory.id])).rows[0]).toMatchObject({ embedding_status: 'ready', embedding_revision: 1, embedding_input_sha256: createHash('sha256').update(`${memory.topic}: ${memory.content}`).digest('hex') });
    expect((await admin.query('SELECT embedding_status,embedding_generation,embedding_input_sha256 FROM document_chunks WHERE document_id=$1', [document.id])).rows[0]).toMatchObject({ embedding_status: 'ready', embedding_generation: document.generation, embedding_input_sha256: contentHash });
    expect(await repository.searchDocuments('unrelated lexical query', 5, [scope], { profileId: (await repository.ensureEmbeddingProfile('synthetic','backfill-3d',3)), vector: [1,0,0] })).toHaveLength(1);
    expect((await admin.query('SELECT status FROM jobs WHERE id=$1',[queued.id])).rows[0].status).toBe('complete');
    const refreshed = await repository.enqueueEmbeddingBackfill!([scope]);
    expect(refreshed).toMatchObject({ id: queued.id, status: 'pending', attempts: 0 });
    expect(await processNextJob({ repository, blobStore: store, embedding: provider })).toBe(true);
  });

  it('uses the reindex API grant scopes to enqueue a scoped background job', async () => {
    const provider = { provider: 'synthetic', model: 'reindex-3d', embed: async () => [1, 0, 0] };
    const embeddingApp = buildApp({ repository, blobStore: store, embedding: provider });
    try {
      const response = await embeddingApp.inject({ method: 'POST', url: '/v1/maintenance/reindex', headers: { authorization: `Bearer ${token}` } });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ kind: 'embedding_backfill', status: 'pending' });
      const job = await admin.query('SELECT payload FROM jobs WHERE id=$1',[response.json().jobId]);
      expect(job.rows[0].payload.scopes).toEqual(expect.arrayContaining(scopes));
      const denied = await embeddingApp.inject({ method: 'POST', url: '/v1/maintenance/reindex', headers: { authorization: 'Bearer no-reindex-grant' } });
      expect(denied.statusCode).toBe(401);
      expect(await processNextJob({ repository, blobStore: store, embedding: provider })).toBe(true);
    } finally {
      await embeddingApp.close();
    }
  });

  it('resumes a failed embedding backfill and drains more than one memory batch', async () => {
    const scope = 'embedding_backfill_resume';
    const inserted = await admin.query(`INSERT INTO memory_items(content,kind,horizon,topic,confidence,scope,status,valid_from)
      SELECT 'Synthetic batched embedding memory ' || n,'fact','long','batch-' || n,0.8,$1,'confirmed','2020-01-01T00:00:00Z'
      FROM generate_series(1,101) n RETURNING id`, [scope]);
    const ids = inserted.rows.map((row) => row.id as string);
    await admin.query(`INSERT INTO memory_sources(memory_id,source_type,client) SELECT id,'user_input','integration' FROM memory_items WHERE id=ANY($1::uuid[])`, [ids]);
    const queued = await repository.enqueueEmbeddingBackfill!([scope]);
    let calls = 0;
    const firstProvider = { provider: 'synthetic', model: 'resume-3d', embed: async (_input: string) => { calls++; if (calls === 3) throw new Error('provider_offline'); return [1,0,0]; } };
    // Transient embed failures are skipped (recorded, never fatal) and the batch loop
    // re-lists missing items, so the failing item is retried within the same run: the
    // job drains both memory batches (101 items) and completes.
    await processNextJob({ repository, blobStore: store, embedding: firstProvider });
    expect((await admin.query('SELECT status FROM jobs WHERE id=$1',[queued.id])).rows[0].status).toBe('complete');
    expect(Number((await admin.query("SELECT count(*) FROM memory_items WHERE scope=$1 AND embedding_status='ready'",[scope])).rows[0].count)).toBe(101);
    const resumed = await repository.enqueueEmbeddingBackfill!([scope]);
    expect(resumed).toMatchObject({ id: queued.id, status: 'pending', attempts: 0 });
    const retryProvider = { provider: 'synthetic', model: 'resume-3d', embed: async () => [0,1,0] };
    await processNextJob({ repository, blobStore: store, embedding: retryProvider });
    expect((await admin.query('SELECT status FROM jobs WHERE id=$1',[queued.id])).rows[0].status).toBe('complete');
    expect(Number((await admin.query("SELECT count(*) FROM memory_items WHERE scope=$1 AND embedding_status='ready'",[scope])).rows[0].count)).toBe(101);
  });

  it('persists the canonical Consumer UI HTTP payload as a proposed memory with token-derived provenance', async () => {
    const headers = { authorization: `Bearer ${token}` };
    const response = await app.inject({ method: 'POST', url: '/v1/memories', headers, payload: {
      content: 'Synthetic UI preference.', kind: 'preference', horizon: 'long', topic: 'ui-contract', scope: 'personal',
      confidence: 0.95, source: { type: 'user_input', reference: 'consumer-ui' },
    } });
    expect(response.statusCode).toBe(201);
    const created = response.json();
    expect(created.status).toBe('proposed');
    expect(created.source).toEqual({ type: 'user_input', reference: 'consumer-ui', client: 'integration' });
    expect((await repository.recent(50, ['personal'])).some((row) => row.id === created.id)).toBe(false);
    expect((await app.inject({ method: 'PATCH', url: `/v1/memories/${created.id}`, headers, payload: { kind: 'fact' } })).statusCode).toBe(400);
    expect((await repository.get(created.id, ['personal']))!.kind).toBe('preference');
    await repository.forget(created.id, 'integration', ['personal']);
  });

  it('ingests scoped originals through API and real queue, then deletes without damaging another scope', async () => {
    const content = 'Synthetic original with searchable architecture evidence.';
    const headers = { authorization: `Bearer ${token}` };
    const docs = [];
    for (const scope of ['documents:a', 'documents_a']) {
      const response = await app.inject({ method: 'POST', url: '/v1/documents', headers, payload: { title: 'Synthetic original', content, scope } });
      expect(response.statusCode).toBe(201);
      const responseDocument = response.json().document;
      expect(responseDocument).not.toHaveProperty('blobKey');
      const doc = { ...responseDocument, blobKey: documentBlobKey(scope, responseDocument.contentSha256) };
      docs.push(doc);
    }
    expect(docs[0].blobKey).not.toBe(docs[1].blobKey);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    const found = await repository.searchDocuments('architecture', 10, ['documents:a']);
    expect(found).toHaveLength(1);
    expect(found[0]!.documentId).toBe(docs[0].id);
    expect(found[0]).toMatchObject({ generation: docs[0].generation, contentSha256: docs[0].contentSha256 });
    const context = await app.inject({ method: 'POST', url: '/v1/context', headers, payload: {
      query: 'architecture', scope: 'documents:a', purpose: 'document-answer', includeDocuments: true, tokenBudget: 1200,
    } });
    expect(context.statusCode).toBe(200);
    expect(context.json().documents).toMatchObject([{ documentId: docs[0].id, generation: docs[0].generation, contentSha256: docs[0].contentSha256 }]);
    expect(context.json().contextText).toContain(content);
    expect(context.json().budget.usedTokens).toBeLessThanOrEqual(1200);
    expect(context.json().omittedCounts.documents).toBe(0);
    const forgotten = await app.inject({ method: 'DELETE', url: `/v1/documents/${docs[0].id}`, headers });
    expect(forgotten.statusCode).toBe(200);
    expect(forgotten.json()).toMatchObject({ targetKind: 'document', currentStore: 'pending', original: 'pending', backup: 'retained_until_expiry' });
    const cleanupJob = (await admin.query('SELECT cleanup_job_id FROM deletion_operations WHERE id=$1', [forgotten.json().id])).rows[0].cleanup_job_id;
    expect((await admin.query('SELECT status FROM jobs WHERE id=$1', [cleanupJob])).rows[0].status).toBe('pending');
    const repeatedDelete = await app.inject({ method: 'DELETE', url: `/v1/documents/${docs[0].id}`, headers });
    expect(repeatedDelete.statusCode).toBe(200);
    expect(repeatedDelete.json()).toMatchObject({ id: forgotten.json().id, alreadyDeleted: true });
    const events = await app.inject({ method: 'GET', url: '/v1/deletions/events?limit=100', headers });
    expect(events.statusCode).toBe(200);
    expect(events.json().items).toContainEqual(expect.objectContaining({ id: forgotten.json().id, targetId: docs[0].id }));
    expect(await repository.getDeletionReceipt!(forgotten.json().id, ['documents_a'])).toBeNull();
    const nextPage = await app.inject({ method: 'GET', url: `/v1/deletions/events?after=${encodeURIComponent(events.json().nextCursor)}&limit=10`, headers });
    expect(nextPage.statusCode).toBe(200);
    expect(nextPage.json().items).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/v1/deletions/events?after=not-a-cursor', headers })).statusCode).toBe(400);
    expect(await store.get(docs[0].blobKey)).toBe(content);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(docs[0].blobKey)).toBeNull();
    expect(await store.get(docs[1].blobKey)).toBe(content);
    const receipt = await app.inject({ method: 'GET', url: `/v1/deletions/${forgotten.json().id}`, headers });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json()).toMatchObject({ currentStore: 'complete', original: 'removed', backup: 'retained_until_expiry' });
  });

  it('retains a shared legacy original until the last reference is forgotten and previews migration read-only', async () => {
    const content = 'Synthetic legacy shared original.';
    const hash = createHash('sha256').update(content).digest('hex');
    const docs = [];
    for (const scope of ['project:a', 'project_a']) {
      docs.push(await repository.registerDocument({ title: 'Legacy synthetic', mimeType: 'text/plain', contentSha256: hash, blobKey: `${scope}/${hash}`, scope, actorClient: 'integration' }));
    }
    await mkdir(join(root, 'project_a'), { recursive: true });
    await writeFile(join(root, 'project_a', hash), content);
    const preview = await inventoryBlobs(docs, store);
    expect(preview.collisions).toHaveLength(1);
    expect(preview.blockers).toEqual([]);
    expect((await repository.getDocument(docs[0]!.id, ['project:a']))!.blobKey).toBe(docs[0]!.blobKey);
    const before = (await admin.query('SELECT id,blob_key FROM documents ORDER BY id')).rows;
    const output = join(root, 'private-inventory.json');
    execFileSync(process.execPath, ['dist/blob-inventory.js', '--output', output], {
      env: { ...process.env, DATABASE_URL: databaseUrl!, SAPIENS_BLOB_DIR: root },
    });
    const manifest = JSON.parse(await readFile(output, 'utf8'));
    expect(manifest.dryRun).toBe(true);
    expect(manifest.collisions).toHaveLength(1);
    expect(manifest.blockers).toEqual([]);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    expect((await admin.query('SELECT id,blob_key FROM documents ORDER BY id')).rows).toEqual(before);
    expect(await readFile(join(root, 'project_a', hash), 'utf8')).toBe(content);
    const canonical = documentBlobKey('project:a', hash);
    const duplicate = await repository.registerDocumentWithJob({
      title: 'Legacy re-upload', mimeType: 'text/plain', contentSha256: hash, blobKey: canonical,
      scope: 'project:a', actorClient: 'integration',
    }, () => store.put(canonical, content));
    expect(duplicate.document.blobKey).toBe(docs[0]!.blobKey);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(canonical)).toBeNull();
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(docs[0]!.blobKey)).toBe(content);
    const headers = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'DELETE', url: `/v1/documents/${docs[0]!.id}`, headers })).statusCode).toBe(200);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(docs[1]!.blobKey)).toBe(content);
    expect(await readFile(join(root, physicalBlobKey(docs[1]!.blobKey)), 'utf8')).toBe(content);
    const audit = await admin.query("SELECT metadata FROM memory_audit WHERE target_id=$1 AND action='forget_document'", [docs[0]!.id]);
    expect(audit.rows[0].metadata.shared_blob_retained).toBe(true);
    expect((await app.inject({ method: 'DELETE', url: `/v1/documents/${docs[1]!.id}`, headers })).statusCode).toBe(200);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(docs[1]!.blobKey)).toBeNull();
  });

  it('keeps source/history/export consistent and preserves content-free forget audit', async () => {
    const proposal = await repository.propose({ ...baseProposal('project_a'), content: 'Synthetic versioned statement.' });
    await repository.transition(proposal.id, 'confirmed', 'integration', ['project_a']);
    await repository.correct(proposal.id, { content: 'Synthetic corrected statement.' }, 'integration', ['project_a'], { ownerDirect: true });
    expect(await repository.versions(proposal.id, ['personal'])).toBeNull();
    expect(await repository.versions(proposal.id, ['project_a'])).toHaveLength(3);
    expect((await repository.export(['project_a'])).find((row) => row.id === proposal.id)?.content).toBe('Synthetic corrected statement.');
    expect(await repository.forget(proposal.id, 'integration', ['personal'])).toBeNull();
    expect(await repository.forget(proposal.id, 'integration', ['project_a'])).toMatchObject({ targetKind: 'memory', targetId: proposal.id, currentStore: 'complete' });
    expect(await repository.forget(proposal.id, 'integration', ['project_a'])).toMatchObject({ targetKind: 'memory', targetId: proposal.id, alreadyDeleted: true });
    expect((await admin.query('SELECT * FROM memory_sources WHERE memory_id=$1', [proposal.id])).rows).toEqual([]);
    expect((await admin.query('SELECT * FROM memory_versions WHERE memory_id=$1', [proposal.id])).rows).toEqual([]);
    const audit = (await admin.query("SELECT target_id,memory_id,metadata FROM memory_audit WHERE target_id=$1 AND action='forget'", [proposal.id])).rows[0];
    expect(audit.target_id).toBe(proposal.id);
    expect(audit.memory_id).toBeNull();
    expect(JSON.stringify(audit.metadata)).not.toContain('Synthetic');
  });

  it('does not let an embedding that finishes after memory forget recreate the row', async () => {
    const scope = 'forget_embedding_race';
    const memory = await repository.propose(baseProposal(scope));
    const profileId = await repository.ensureEmbeddingProfile!('synthetic', 'forget-race-3d', 3);
    const inputSha256 = createHash('sha256').update(`${memory.topic}: ${memory.content}`).digest('hex');
    const receipt = await repository.forget(memory.id, 'integration', [scope]);
    expect(receipt).toMatchObject({ targetKind: 'memory', targetId: memory.id, currentStore: 'complete' });
    expect(await repository.setMemoryEmbedding!(memory.id, profileId, [1, 0, 0], {
      revision: memory.revision ?? 1, inputSha256, modelFingerprint: 'synthetic-forget-race',
    })).toBe(false);
    expect(await repository.get(memory.id, [scope])).toBeNull();
  });

  it('feeds scoped memory/document changes with replay, retention resync, and immediate revocation', async () => {
    const scope = 'change_feed_scope_a';
    const otherScope = 'change_feed_scope_b';
    const expiringScope = 'change_feed_expiring';
    const feedToken = 'synthetic-change-feed-token';
    await admin.query('INSERT INTO connector_grants(client,token_hash,scopes) VALUES($1,digest($2,\'sha256\'),$3)',
      ['change-feed-client', feedToken, [`memory:read:${scope}`, `memory:read:${otherScope}`, `memory:read:${expiringScope}`, `document:read:${scope}`, `document:delete:${scope}`]]);
    const feedHeaders = { authorization: `Bearer ${feedToken}` };
    const firstMemory = await repository.propose(baseProposal(scope));
    const secondMemory = await repository.propose({ ...baseProposal(scope), content: 'Another feed fixture memory.' });
    await repository.propose(baseProposal(otherScope));
    const bootstrap = await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=memory`, headers: feedHeaders });
    expect(bootstrap.statusCode).toBe(409);
    expect(bootstrap.json()).toMatchObject({ error: 'change_resync_required', scope, kind: 'memory' });
    const memoryCursor = bootstrap.json().snapshotCursor as string;
    const docBootstrap = await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=document`, headers: feedHeaders });
    expect(docBootstrap.statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=document&after=${encodeURIComponent(memoryCursor)}`, headers: feedHeaders })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=document`, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);

    await repository.correct(firstMemory.id, { content: 'Corrected change-feed preference.' }, 'change-feed-client', [scope], { expectedRevision: 1 });
    await repository.forget(secondMemory.id, 'change-feed-client', [scope]);
    const memoryPage1 = await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=memory&after=${encodeURIComponent(memoryCursor)}&limit=1`, headers: feedHeaders });
    expect(memoryPage1.statusCode).toBe(200);
    expect(memoryPage1.json()).toMatchObject({ resyncRequired: false, items: [{ targetId: firstMemory.id, action: 'upsert', revision: 2 }] });
    expect(JSON.stringify(memoryPage1.json())).not.toContain('Corrected change-feed preference.');
    const replay = await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=memory&after=${encodeURIComponent(memoryCursor)}&limit=1`, headers: feedHeaders });
    expect(replay.json().items).toEqual(memoryPage1.json().items);
    const memoryPage2 = await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=memory&after=${encodeURIComponent(memoryPage1.json().nextCursor)}`, headers: feedHeaders });
    expect(memoryPage2.json().items).toMatchObject([{ targetId: secondMemory.id, action: 'delete', revision: 1 }]);
    expect(memoryPage2.json().items.some((item: { targetId: string }) => item.targetId === firstMemory.id && item.scope === otherScope)).toBe(false);

    const content = 'Synthetic document feed original.';
    const sha = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey(scope, sha);
    const registered = await repository.registerDocumentWithJob({ title: 'Feed fixture', mimeType: 'text/plain', contentSha256: sha,
      blobKey, scope, actorClient: 'change-feed-client' }, () => store.put(blobKey, content));
    const removed = await repository.deleteDocument(registered.document.id, 'change-feed-client', [scope]);
    expect(removed?.receipt).toMatchObject({ targetKind: 'document', targetId: registered.document.id });
    const docPage = await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=document&after=${encodeURIComponent(docBootstrap.json().snapshotCursor)}`, headers: feedHeaders });
    expect(docPage.json().items).toMatchObject([{ targetId: registered.document.id, action: 'upsert' }, { targetId: registered.document.id, action: 'delete' }]);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(blobKey)).toBeNull();

    const expiring = await repository.propose(baseProposal(expiringScope));
    const expiringBootstrap = await app.inject({ method: 'GET', url: `/v1/changes?scope=${expiringScope}&kind=memory`, headers: feedHeaders });
    const oldCursor = expiringBootstrap.json().snapshotCursor as string;
    await repository.correct(expiring.id, { topic: 'expiring-cursor-change' }, 'change-feed-client', [expiringScope], { expectedRevision: 1 });
    await admin.query("UPDATE scope_change_events SET created_at=now()-interval '2 days' WHERE scope=$1 AND target_kind='memory'", [expiringScope]);
    expect(await repository.pruneExpiredScopeChanges!(1)).toBeGreaterThan(0);
    const retentionApp = buildApp({ repository, blobStore: store, changeFeedRetentionDays: 1 });
    try {
      const expired = await retentionApp.inject({ method: 'GET', url: `/v1/changes?scope=${expiringScope}&kind=memory&after=${encodeURIComponent(oldCursor)}`, headers: feedHeaders });
      expect(expired.statusCode).toBe(410);
      expect(expired.json()).toMatchObject({ error: 'change_cursor_expired', scope: expiringScope, kind: 'memory' });
      const snapshotCursor = expired.json().snapshotCursor as string;
      const postSnapshot = await repository.propose({ ...baseProposal(expiringScope), content: 'Post-resync feed event.' });
      const resumed = await retentionApp.inject({ method: 'GET', url: `/v1/changes?scope=${expiringScope}&kind=memory&after=${encodeURIComponent(snapshotCursor)}`, headers: feedHeaders });
      expect(resumed.json().items).toMatchObject([{ targetId: postSnapshot.id, action: 'upsert' }]);
    } finally { await retentionApp.close(); }

    await admin.query("UPDATE connector_grants SET revoked_at=now() WHERE token_hash=digest($1,'sha256')", [feedToken]);
    expect((await app.inject({ method: 'GET', url: `/v1/changes?scope=${scope}&kind=memory&after=${encodeURIComponent(memoryCursor)}`, headers: feedHeaders })).statusCode).toBe(401);
  });

  it('previews only explicitly selected text and enforces content-free owner suppression on future capture', async () => {
    const scope = 'capture_suppression_scope';
    const secretToken = 'synthetic-capture-suppression-token';
    const hmacKey = 'synthetic-only-f27-suppression-key-32bytes';
    const selectedText = 'The selected excerpt contains a temporary synthetic preference.';
    const suppressedContent = 'The selected synthetic preference should not be retained.';
    const suppressionRepository = new PostgresMemoryRepository(databaseUrl!, hmacKey);
    const extract = async () => [{ content: suppressedContent, kind: 'preference' as const, horizon: 'long' as const,
      topic: 'capture-suppression-topic', confidence: 0.9 }];
    const suppressionApp = buildApp({ repository: suppressionRepository, blobStore: store, inference: { extract } });
    const headers = { authorization: `Bearer ${secretToken}` };
    await admin.query('INSERT INTO connector_grants(client,token_hash,scopes) VALUES($1,digest($2,\'sha256\'),$3)',
      ['capture-suppression-client', secretToken, [`memory:approve:${scope}`,`memory:write:${scope}`,`memory:infer:${scope}`]]);
    try {
      const omittedSelection = await suppressionApp.inject({ method: 'POST', url: '/v1/memories/capture-preview', headers,
        payload: { selectedText, scope, source: { type: 'user_input' } } });
      expect(omittedSelection.statusCode).toBe(400);
      const preview = await suppressionApp.inject({ method: 'POST', url: '/v1/memories/capture-preview', headers,
        payload: { selectionConfirmed: true, selectedText, scope, source: { type: 'user_input' } } });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ status: 'preview_only', items: [{ content: suppressedContent, scope }] });
      expect(preview.payload).not.toContain(selectedText);
      expect((await admin.query('SELECT count(*)::int AS count FROM memory_items WHERE scope=$1', [scope])).rows[0].count).toBe(0);
      expect((await admin.query('SELECT count(*)::int AS count FROM sapiens_suppression_key_state')).rows[0].count).toBe(0);

      const rule = await suppressionApp.inject({ method: 'POST', url: '/v1/memory-suppressions', headers,
        payload: { scope, kind: 'content', value: suppressedContent } });
      expect(rule.statusCode).toBe(201);
      expect(rule.payload).not.toContain(suppressedContent);
      const storedRule = (await admin.query('SELECT rule_kind,target_hmac FROM memory_suppression_rules WHERE scope=$1', [scope])).rows[0];
      expect(storedRule.rule_kind).toBe('content');
      expect(storedRule.target_hmac).not.toBe(suppressedContent);
      expect(JSON.stringify(await suppressionRepository.listMemorySuppressions(scope))).not.toContain(suppressedContent);

      const blocked = await suppressionApp.inject({ method: 'POST', url: '/v1/memories', headers, payload: {
        content: suppressedContent.toUpperCase(), kind: 'preference', horizon: 'long', topic: 'capture-suppression-topic', scope, source: { type: 'user_input' },
      } });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toMatchObject({ error: 'proposal_suppressed', reason: 'owner_policy', ruleKind: 'content' });
      expect(blocked.payload).not.toContain(suppressedContent);

      await suppressionApp.inject({ method: 'POST', url: '/v1/memory-suppressions', headers,
        payload: { scope, kind: 'topic', value: 'restricted-category-fixture' } });
      await suppressionApp.inject({ method: 'POST', url: '/v1/memory-suppressions', headers,
        payload: { scope, kind: 'source', value: 'private-source-fixture' } });
      const noKeyRepository = new PostgresMemoryRepository(databaseUrl!);
      const rotatedKeyRepository = new PostgresMemoryRepository(databaseUrl!, `${hmacKey}-rotated`);
      try {
        await expect(noKeyRepository.checkMemorySuppression!({ ...baseProposal(scope), content: suppressedContent }))
          .rejects.toThrow('suppression_key_unavailable');
        await expect(rotatedKeyRepository.checkMemorySuppression!({ ...baseProposal(scope), content: suppressedContent }))
          .rejects.toThrow('suppression_key_mismatch');
      } finally { await noKeyRepository.close(); await rotatedKeyRepository.close(); }
      await expect(suppressionRepository.propose({ ...baseProposal(scope), content: 'A distinct synthetic category claim.', topic: 'restricted-category-fixture' }))
        .rejects.toBeInstanceOf(MemoryProposalSuppressed);
      await expect(suppressionRepository.propose({ ...baseProposal(scope), content: 'A distinct source-bound claim.', topic: 'unrestricted-topic',
        source: { type: 'import', client: 'capture-suppression-client', reference: 'private-source-fixture' } }))
        .rejects.toBeInstanceOf(MemoryProposalSuppressed);
      const otherScopeProposal = await suppressionRepository.propose({ ...baseProposal(`${scope}:other`), content: suppressedContent, topic: 'unrestricted-topic' });
      await suppressionRepository.forget(otherScopeProposal.id, 'integration', [`${scope}:other`]);

      const extraction = await suppressionApp.inject({ method: 'POST', url: '/v1/memories/extract', headers, payload: {
        selectionConfirmed: true, text: selectedText, scope, source: { type: 'user_input' },
      } });
      expect(extraction.statusCode).toBe(201);
      expect(extraction.json()).toMatchObject({ items: [], suppressedCandidates: 1, suppressionNotice: 'owner_policy' });
      expect(extraction.payload).not.toContain(suppressedContent);

      const listed = await suppressionApp.inject({ method: 'GET', url: `/v1/memory-suppressions?scope=${scope}`, headers });
      expect(listed.statusCode).toBe(200);
      expect(listed.payload).not.toContain(suppressedContent);
      const id = rule.json().id as string;
      expect((await suppressionApp.inject({ method: 'DELETE', url: `/v1/memory-suppressions/${id}?scope=${scope}`, headers })).json()).toMatchObject({ active: false });
      const allowed = await suppressionRepository.propose({ ...baseProposal(scope), content: suppressedContent, topic: 'unrestricted-topic' });
      expect(allowed.status).toBe('proposed');
      await suppressionRepository.forget(allowed.id, 'capture-suppression-client', [scope]);
    } finally {
      await suppressionApp.close();
      await suppressionRepository.close();
    }
  });

  it('recovers publication when the process dies before link or before metadata/job commit', async () => {
    for (const stage of ['incoming', 'published']) {
      const content = `Synthetic crash-publication original: ${stage}.`;
      const contentSha256 = createHash('sha256').update(content).digest('hex');
      const blobKey = documentBlobKey('documents:a', contentSha256);
      const input = { title: 'Crash fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' };
      const code = `import {PostgresMemoryRepository} from './dist/memory/postgres.js';
        import {FileBlobStore} from './dist/documents/blob-store.js';
        import {mkdir,writeFile} from 'node:fs/promises';import {dirname,join} from 'node:path';
        const repository=new PostgresMemoryRepository(process.env.SAPIENS_TEST_DATABASE_URL);
        const store=new FileBlobStore(process.env.SAPIENS_BLOB_DIR);
        const input=JSON.parse(process.argv[1]);
        await repository.registerDocumentWithJob(input,async()=>{
          if(process.argv[3]==='incoming'){
            const target=join(process.env.SAPIENS_BLOB_DIR,input.blobKey);
            await mkdir(dirname(target),{recursive:true});
            await writeFile(target+'.11111111-1111-4111-8111-111111111111.incoming',process.argv[2]);
          }else await store.put(input.blobKey,process.argv[2]);
          process.exit(23);
        });`;
      let status = 0;
      try { execFileSync(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(input), content, stage], { env: { ...process.env, SAPIENS_BLOB_DIR: root } }); }
      catch (error) { status = (error as { status: number }).status; }
      expect(status).toBe(23);
      expect(await store.get(blobKey)).toBe(stage === 'published' ? content : null);
      expect((await admin.query('SELECT id FROM documents WHERE content_sha256=$1', [contentSha256])).rows).toEqual([]);
      expect(await processNextJob({ repository, blobStore: store })).toBe(true);
      expect(await store.get(blobKey)).toBeNull();
      expect((await readdir(join(root, 'v2', blobKey.split('/')[1]!))).some((name) => name.startsWith(contentSha256))).toBe(false);
    }
  });

  it('commits registration and one deduplicated ingest job under concurrent duplicate uploads', async () => {
    const content = 'Synthetic concurrent duplicate original.';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    const input = { title: 'Duplicate fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' };
    const registered = await Promise.all(Array.from({ length: 6 }, () => repository.registerDocumentWithJob(input, () => store.put(blobKey, content))));
    expect(new Set(registered.map((row) => row.document.id)).size).toBe(1);
    expect(new Set(registered.map((row) => row.jobId)).size).toBe(1);
    const jobs = await admin.query("SELECT id FROM jobs WHERE kind='document_ingest' AND payload->>'documentId'=$1", [registered[0]!.document.id]);
    expect(jobs.rows).toHaveLength(1);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    await repository.deleteDocument(registered[0]!.document.id, 'integration', ['documents:a']);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(blobKey)).toBeNull();
  });

  it('claims distinct jobs concurrently and fences reclaimed, expired and exhausted leases', async () => {
    const jobs = await Promise.all([repository.enqueueJob('memory_expire', { scopes: [] }), repository.enqueueJob('memory_expire', { scopes: [] })]);
    const claimed = await Promise.all([repository.claimNextJob(), repository.claimNextJob()]);
    expect(new Set(claimed.map((job) => job!.id)).size).toBe(2);
    expect(new Set(claimed.map((job) => job!.id))).toEqual(new Set(jobs.map((job) => job.id)));
    for (const job of claimed) await repository.completeJob(job!.id, job!.leaseToken);

    const pending = await repository.enqueueJob('memory_expire', { scopes: [] });
    const first = (await repository.claimNextJob())!;
    expect(first.id).toBe(pending.id);
    await admin.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [first.id]);
    const resumed = (await repository.claimNextJob())!;
    expect(resumed.id).toBe(first.id);
    expect(resumed.attempts).toBe(2);
    expect(resumed.leaseToken).not.toBe(first.leaseToken);
    await expect(repository.completeJob(first.id, first.leaseToken)).rejects.toThrow('job_lease_lost');
    await repository.failJob(first.id, 'job_failed', 1, first.leaseToken);
    expect(await repository.renewJobLease(first.id, first.leaseToken!)).toBe(false);
    expect(await repository.renewJobLease(resumed.id, resumed.leaseToken!)).toBe(true);
    await repository.completeJob(resumed.id, resumed.leaseToken);

    const exhausted = await repository.enqueueJob('memory_expire', { scopes: [] });
    await admin.query("UPDATE jobs SET status='running',attempts=5,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [exhausted.id]);
    expect(await repository.claimNextJob()).toBeNull();
    expect((await admin.query('SELECT status,last_error_code FROM jobs WHERE id=$1', [exhausted.id])).rows[0]).toEqual({ status: 'failed', last_error_code: 'lease_exhausted' });
  });

  it('refuses stale-generation chunk publication and cancels the lease when forgotten', async () => {
    const content = 'Synthetic generation-fenced original.';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    const result = await repository.registerDocumentWithJob({ title: 'Generation fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' }, () => store.put(blobKey, content));
    const job = (await repository.claimNextJob())!;
    expect(job.id).toBe(result.jobId);
    const chunks = chunkDocumentText(content);
    await repository.replaceDocumentChunks(result.document.id, chunks, 'indexed', { generation: 1, job: { jobId: job.id, leaseToken: job.leaseToken! } });
    await admin.query('UPDATE documents SET generation=2 WHERE id=$1', [result.document.id]);
    await expect(repository.replaceDocumentChunks(result.document.id, [], 'indexed', { generation: 1, job: { jobId: job.id, leaseToken: job.leaseToken! } })).rejects.toThrow('stale_document_generation');
    expect((await admin.query('SELECT id FROM document_chunks WHERE document_id=$1', [result.document.id])).rows).toHaveLength(chunks.length);
    await repository.deleteDocument(result.document.id, 'integration', ['documents:a']);
    await expect(repository.completeJob(job.id, job.leaseToken)).rejects.toThrow('job_lease_lost');
    await expect(repository.replaceDocumentChunks(result.document.id, chunks, 'indexed', { generation: 2 })).rejects.toThrow('stale_document_generation');
    expect((await admin.query('SELECT id FROM document_chunks WHERE document_id=$1', [result.document.id])).rows).toEqual([]);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(blobKey)).toBeNull();
  });

  it('cannot resurrect a document deleted while an embedding is in flight', async () => {
    const content = 'Synthetic in-flight deletion original.';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    const result = await repository.registerDocumentWithJob({ title: 'Delete race fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' }, () => store.put(blobKey, content));
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const active = new Promise<void>((resolve) => { started = resolve; });
    const processing = processNextJob({ repository, blobStore: store, embedding: {
      provider: 'synthetic', model: 'test-3d', embed: async () => { started(); await gate; return [1, 0, 0]; },
    } });
    await active;
    await repository.deleteDocument(result.document.id, 'integration', ['documents:a']);
    release();
    expect(await processing).toBe(true);
    expect(await repository.getDocument(result.document.id, ['documents:a'])).toBeNull();
    expect((await admin.query('SELECT id FROM document_chunks WHERE document_id=$1', [result.document.id])).rows).toEqual([]);
    expect((await admin.query('SELECT status FROM jobs WHERE id=$1', [result.jobId])).rows[0].status).toBe('cancelled');
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect(await store.get(blobKey)).toBeNull();
  });

  it('recovers crashes after forget commit and after physical cleanup but before job completion', async () => {
    const content = 'Synthetic deletion-crash original.';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    const registered = await repository.registerDocumentWithJob({ title: 'Deletion crash fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' }, () => store.put(blobKey, content));
    const env = { ...process.env, SAPIENS_BLOB_DIR: root };
    const invokeCrash = (code: string, argument: string) => {
      let status = 0;
      try { execFileSync(process.execPath, ['--input-type=module', '-e', code, argument], { env }); }
      catch (error) { status = (error as { status: number }).status; }
      expect(status).toBe(23);
    };
    invokeCrash(`import {PostgresMemoryRepository} from './dist/memory/postgres.js';
      const repository=new PostgresMemoryRepository(process.env.SAPIENS_TEST_DATABASE_URL);
      await repository.deleteDocument(process.argv[1],'integration',['documents:a']);process.exit(23);`, registered.document.id);
    expect(await repository.getDocument(registered.document.id, ['documents:a'])).toBeNull();
    expect(await store.get(blobKey)).toBe(content);
    const cleanup = (await admin.query("SELECT id FROM jobs WHERE kind='blob_cleanup' AND payload->>'blobKey'=$1 AND status='pending'", [blobKey])).rows[0];
    expect(cleanup).toBeDefined();
    invokeCrash(`import {PostgresMemoryRepository} from './dist/memory/postgres.js';
      import {FileBlobStore} from './dist/documents/blob-store.js';
      const repository=new PostgresMemoryRepository(process.env.SAPIENS_TEST_DATABASE_URL);
      const store=new FileBlobStore(process.env.SAPIENS_BLOB_DIR);
      const job=await repository.claimNextJob();
      if(job.id!==process.argv[1]) throw Error('unexpected synthetic job');
      await repository.cleanupBlob(job.payload.blobKey,{jobId:job.id,leaseToken:job.leaseToken},async()=>{await store.delete(job.payload.blobKey);process.exit(23)});`, cleanup.id);
    expect(await store.get(blobKey)).toBeNull();
    expect((await admin.query('SELECT status FROM jobs WHERE id=$1', [cleanup.id])).rows[0].status).toBe('running');
    await admin.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [cleanup.id]);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    expect((await admin.query('SELECT status,attempts FROM jobs WHERE id=$1', [cleanup.id])).rows[0]).toEqual({ status: 'complete', attempts: 2 });
    expect(await store.get(blobKey)).toBeNull();
  });

  it('coordinates original publication and cleanup with the exclusive recovery barrier', async () => {
    const coordinator = await admin.connect();
    const content = 'Synthetic recovery-barrier original.';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    let locked = false;
    const lock = async () => { await coordinator.query('SELECT pg_advisory_lock($1)', [DOCUMENT_STORAGE_BARRIER_KEY]); locked = true; };
    const unlock = async () => { await coordinator.query('SELECT pg_advisory_unlock($1)', [DOCUMENT_STORAGE_BARRIER_KEY]); locked = false; };
    const waiting = async () => {
      for (let attempt = 0; attempt < 40; attempt++) {
        const result = await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name='sapiens' AND wait_event='advisory' AND query LIKE '%pg_advisory%lock_shared%'");
        if (result.rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('storage operation did not wait for recovery barrier');
    };
    try {
      await lock();
      let published = false;
      const publication = repository.registerDocumentWithJob({ title: 'Barrier fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' }, async () => { published = true; await store.put(blobKey, content); });
      await waiting();
      expect(published).toBe(false);
      expect(await store.get(blobKey)).toBeNull();
      await unlock();
      const registered = await publication;
      expect(await processNextJob({ repository, blobStore: store })).toBe(true);
      await lock();
      await repository.deleteDocument(registered.document.id, 'integration', ['documents:a']);
      const cleanup = processNextJob({ repository, blobStore: store });
      await waiting();
      expect(await store.get(blobKey)).toBe(content);
      await unlock();
      expect(await cleanup).toBe(true);
      expect(await store.get(blobKey)).toBeNull();
    } finally {
      if (locked) await unlock();
      coordinator.release();
    }
  });

  it('reclaims a job after a real worker is killed following claim', async () => {
    const content = 'Synthetic killed-worker original.';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    const registered = await repository.registerDocumentWithJob({ title: 'Killed worker fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' }, () => store.put(blobKey, content));
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const active = new Promise<void>((resolve) => { started = resolve; });
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) { /* synthetic request only */ }
      started(); await gate;
      if (!response.destroyed) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ embeddings: [[1, 0, 0]] })); }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const env = { ...process.env, DATABASE_URL: databaseUrl!, SAPIENS_BLOB_DIR: root };
    const first = spawn(process.execPath, ['dist/worker.js'], { env: { ...env, INFERENCE_BASE_URL: `http://127.0.0.1:${port}`, EMBEDDING_MODEL: 'synthetic' }, stdio: 'ignore' });
    let second: ReturnType<typeof spawn> | undefined;
    try {
      await active;
      const before = (await admin.query('SELECT lease_token,status FROM jobs WHERE id=$1', [registered.jobId])).rows[0];
      expect(before.status).toBe('running');
      const killed = once(first, 'exit'); first.kill('SIGKILL');
      expect((await killed)[1]).toBe('SIGKILL');
      release();
      await admin.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [registered.jobId]);
      second = spawn(process.execPath, ['dist/worker.js'], { env, stdio: 'ignore' });
      const finished = once(second, 'exit');
      let state: { status: string; attempts: number } | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        state = (await admin.query('SELECT status,attempts FROM jobs WHERE id=$1', [registered.jobId])).rows[0];
        if (state?.status === 'complete') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(state).toEqual({ status: 'complete', attempts: 2 });
      second.kill('SIGTERM'); expect((await finished)[0]).toBe(0);
      expect((await repository.getDocument(registered.document.id, ['documents:a']))!.status).toBe('indexed');
    } finally {
      release();
      if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
      if (second && second.exitCode === null && second.signalCode === null) second.kill('SIGKILL');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await repository.deleteDocument(registered.document.id, 'integration', ['documents:a']);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
  });

  it('drains an active job before a real worker exits on SIGTERM', async () => {
    const content = 'Synthetic graceful shutdown original.';
    const contentSha256 = createHash('sha256').update(content).digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    const result = await repository.registerDocumentWithJob({ title: 'Shutdown fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' }, () => store.put(blobKey, content));
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const active = new Promise<void>((resolve) => { started = resolve; });
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) { /* bounded synthetic request */ }
      started(); await gate;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ embeddings: [[1, 0, 0]] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as { port: number };
    const child = spawn(process.execPath, ['dist/worker.js'], { env: { ...process.env,
      DATABASE_URL: databaseUrl!, SAPIENS_BLOB_DIR: root,
      INFERENCE_BASE_URL: `http://127.0.0.1:${address.port}`, EMBEDDING_MODEL: 'synthetic',
    }, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    try {
      await active;
      child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(child.exitCode).toBeNull();
      release();
      const [code] = await exited;
      expect(code).toBe(0);
      expect((await admin.query('SELECT status FROM jobs WHERE id=$1', [result.jobId])).rows[0].status).toBe('complete');
      expect((await repository.getDocument(result.document.id, ['documents:a']))!.status).toBe('indexed');
    } finally {
      release();
      if (child.exitCode === null) child.kill('SIGKILL');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await repository.deleteDocument(result.document.id, 'integration', ['documents:a']);
    expect(await processNextJob({ repository, blobStore: store })).toBe(true);
  });

  it.skipIf(!process.env.SAPIENS_TEST_CONSUMER_CLIENT)('connects the actual Consumer consumer to real SQL-backed Fastify recall', async () => {
    const { SapiensClient } = await import(/* @vite-ignore */ pathToFileURL(process.env.SAPIENS_TEST_CONSUMER_CLIENT!).href);
    const client = new SapiensClient({
      baseUrl: 'http://synthetic.invalid', token, scope: 'personal', clientId: 'integration',
      fetcher: async (url: URL, init: RequestInit) => {
        const response = await app.inject({ method: init.method as 'POST', url: new URL(url).pathname, headers: init.headers as Record<string, string>, payload: JSON.parse(String(init.body)) });
        return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
      },
    });
    const items = await client.search('all');
    expect(items).toHaveLength(1);
    expect(items[0].scope).toBe('personal');
    expect(items[0].content).toBe('Synthetic current preference.');
    const context = await client.context('zzzznohitzzzz', 'synthetic-owner');
    expect(context).toContain('Synthetic current preference.');
    expect(context).not.toMatch(/future preference|expired preference|other scope|proposed preference|rejected preference/);
  });
  it.skipIf(!process.env.SAPIENS_TEST_CONSUMER_CLIENT)('uses actual Consumer revisions against SQL and never reapproves changed content', async () => {
    const { SapiensClient } = await import(/* @vite-ignore */ pathToFileURL(process.env.SAPIENS_TEST_CONSUMER_CLIENT!).href);
    const initial = await repository.propose(baseProposal('project:a'));
    const requests: string[] = [];
    const client = new SapiensClient({ baseUrl: 'http://synthetic.invalid', token, scope: 'project:a', clientId: 'integration', fetcher: async (url: URL, init: RequestInit) => {
      requests.push(`${init.method} ${new URL(url).pathname}`);
      const response = await app.inject({ method: init.method as 'POST', url: new URL(url).pathname, headers: init.headers as Record<string, string>, ...(init.body ? { payload: JSON.parse(String(init.body)) } : {}) });
      return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
    } });
    const observed = await client.get(initial.id);
    expect(observed.revision).toBe(1);
    await client.correct(initial.id, { content: 'Synthetic revised before approval' }, 1);
    await expect(client.transition(initial.id, 'confirmed', observed.revision)).rejects.toMatchObject({ status: 409, code: 'memory_revision_conflict' });
    expect(requests).toEqual([`GET /v1/memories/${initial.id}`, `PATCH /v1/memories/${initial.id}`, `POST /v1/memories/${initial.id}/confirm`]);
    expect(await repository.get(initial.id, ['project:a'])).toMatchObject({ revision: 2, status: 'proposed' });
  });
  it('exports a synchronized database view and independent original copies for recovery', async () => {
    const snapshot = await createRecoverySnapshot({ databaseUrl: databaseUrl!, blobStore: store, stagingRoot: root });
    const importer = await admin.connect();
    let marker: { id: string } | undefined;
    try {
      expect(snapshot.manifest.originals.length).toBeGreaterThan(0);
      const original = snapshot.manifest.originals[0]!;
      const copied = await readFile(join(snapshot.stageDir, original.archivePath));
      expect(createHash('sha256').update(copied).digest('hex')).toBe(original.contentSha256);
      marker = await repository.propose({ ...baseProposal('project_a'), content: 'Synthetic post-snapshot marker.' });
      await importer.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await importer.query(`SET TRANSACTION SNAPSHOT '${snapshot.snapshotId}'`);
      expect((await importer.query('SELECT count(*)::text AS count FROM memory_items')).rows[0].count).toBe(snapshot.manifest.tableCounts.memory_items);
      expect((await importer.query('SELECT id FROM memory_items WHERE id=$1', [marker.id])).rows).toEqual([]);
      await importer.query('COMMIT');
      await repository.deleteDocument(original.documentId, 'integration', [original.scope]);
      expect(await processNextJob({ repository, blobStore: store })).toBe(true);
      expect(await store.get(original.blobKey)).toBeNull();
      expect(await readFile(join(snapshot.stageDir, original.archivePath))).toEqual(copied);
      await snapshot.finishDump();
      expect(JSON.parse(await readFile(join(snapshot.stageDir, 'manifest.json'), 'utf8')).snapshotId).toBe(snapshot.snapshotId);
    } finally {
      await importer.query('ROLLBACK'); importer.release();
      await snapshot.dispose(); await snapshot.dispose();
      if (marker) await repository.forget(marker.id, 'integration', ['project_a']);
    }
    await expect(readFile(join(snapshot.stageDir, 'manifest.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('fails recovery closed for missing originals, releasing its snapshot/barrier and private stage', async () => {
    const contentSha256 = createHash('sha256').update('Synthetic missing recovery original').digest('hex');
    const blobKey = documentBlobKey('documents:a', contentSha256);
    const missing = await repository.registerDocument({ title: 'Missing recovery fixture', mimeType: 'text/plain', contentSha256, blobKey, scope: 'documents:a', actorClient: 'integration' });
    const before = await readdir(root);
    try {
      await expect(createRecoverySnapshot({ databaseUrl: databaseUrl!, blobStore: store, stagingRoot: root })).rejects.toThrow('recovery_blob_missing');
      expect(await readdir(root)).toEqual(before);
      const probe = await admin.connect();
      try {
        expect((await probe.query('SELECT pg_try_advisory_lock_shared($1) AS acquired', [DOCUMENT_STORAGE_BARRIER_KEY])).rows[0].acquired).toBe(true);
        await probe.query('SELECT pg_advisory_unlock_shared($1)', [DOCUMENT_STORAGE_BARRIER_KEY]);
      } finally { probe.release(); }
    } finally {
      await repository.deleteDocument(missing.id, 'integration', ['documents:a']);
      expect(await processNextJob({ repository, blobStore: store })).toBe(true);
    }
  });

});
