import { embeddingEndpoint, embeddingToken, readConfig } from './config.js';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BlobStore } from './documents/blob-store.js';
import { FileBlobStore } from './documents/blob-store.js';
import { DocumentExtractionError, extractDocument } from './documents/extract.js';
import { OllamaEmbedding, type EmbeddingProvider } from './inference/ollama.js';
import { PostgresMemoryRepository } from './memory/postgres.js';
import type { JobRecord, MemoryRepository, SearchEmbedding } from './memory/types.js';

export interface WorkerDeps {
  repository: MemoryRepository;
  blobStore: BlobStore;
  embedding?: EmbeddingProvider;
  maxDocumentBytes?: number;
  maxDocumentPages?: number;
  ocrEnabled?: boolean;
}

/** Ingests a registered document: reads its blob, chunks it deterministically, and optionally embeds chunks. */
export async function ingestDocument(
  documentId: string,
  scopes: string[],
  deps: WorkerDeps,
  execution?: { job: JobRecord; isCurrent: () => boolean; reportProgress?: (stage: 'reading_original' | 'extracting' | 'chunking' | 'embedding' | 'publishing', percent: number) => Promise<void> },
): Promise<{ chunkCount: number }> {
  if (!deps.repository.getDocument || !deps.repository.replaceDocumentChunks) {
    throw new Error('repository does not support document ingestion');
  }
  const doc = await deps.repository.getDocument(documentId, scopes);
  if (!doc) throw new Error('document_not_found');
  const generation = typeof execution?.job.payload.generation === 'number'
    ? execution.job.payload.generation : execution ? 1 : doc.generation ?? 1;
  if ((doc.generation ?? 1) !== generation) throw new Error('stale_document_generation');
  await execution?.reportProgress?.('reading_original', 5);

  const binaryStore = deps.blobStore as BlobStore & { getBytes?: (blobKey: string) => Promise<Buffer | null> };
  const original = binaryStore.getBytes ? await binaryStore.getBytes(doc.blobKey) : await deps.blobStore.get(doc.blobKey);
  if (original === null) throw new Error('blob_missing');
  const originalBytes = typeof original === 'string' ? Buffer.from(original, 'utf8') : original;
  await execution?.reportProgress?.('extracting', 15);
  const extracted = await extractDocument(doc.mimeType, originalBytes,
    { ...(deps.maxDocumentBytes !== undefined ? { maxBytes: deps.maxDocumentBytes } : {}),
      ...(deps.maxDocumentPages !== undefined ? { maxPages: deps.maxDocumentPages } : {}),
      ...(deps.ocrEnabled !== undefined ? { ocrEnabled: deps.ocrEnabled } : {}) });
  await execution?.reportProgress?.('chunking', 30);
  let profileId: string | null = null;

  const chunks: Array<{
    ordinal: number;
    textContent: string;
    sha256: string;
    locator: Record<string, unknown>;
    extractionQuality: 'native' | 'ocr_high_confidence' | 'ocr_low_confidence';
    embedding?: SearchEmbedding;
  }> = [];

  for (const [index, draft] of extracted.chunks.entries()) {
    if (execution && !execution.isCurrent()) throw new Error('job_lease_lost');
    let embedding: SearchEmbedding | undefined;
    if (deps.embedding && deps.repository.ensureEmbeddingProfile
      && (!deps.repository.isInferenceAllowed || await deps.repository.isInferenceAllowed(doc.scope))) {
      try {
        await execution?.reportProgress?.('embedding', 30 + Math.floor(55 * index / Math.max(1, extracted.chunks.length)));
        const vector = await deps.embedding.embed(draft.textContent);
        if (!profileId) {
          profileId = await deps.repository.ensureEmbeddingProfile(
            deps.embedding.provider,
            deps.embedding.model,
            vector.length,
          );
        }
        embedding = { profileId, vector };
      } catch {
        // Fallback: lexical index still succeeds when embedding provider is offline
      }
    }
    chunks.push({
      ordinal: draft.ordinal,
      textContent: draft.textContent,
      sha256: draft.sha256,
      locator: draft.locator,
      extractionQuality: draft.extractionQuality,
      ...(embedding ? { embedding } : {}),
    });
  }

  if (execution && !execution.isCurrent()) throw new Error('job_lease_lost');
  await execution?.reportProgress?.('publishing', 95);
  await deps.repository.replaceDocumentChunks(doc.id, chunks, 'indexed', {
    generation,
    parserId: extracted.parserId,
    ocrStatus: extracted.ocrStatus,
    ...(execution?.job.leaseToken ? { job: { jobId: execution.job.id, leaseToken: execution.job.leaseToken } } : {}),
  });
  return { chunkCount: chunks.length };
}

/** Claims and executes one pending job from the PostgreSQL jobs table. */
export async function processNextJob(deps: WorkerDeps): Promise<boolean> {
  if (deps.repository.getSchemaStatus && !(await deps.repository.getSchemaStatus()).ready) return false;
  if (!deps.repository.claimNextJob || !deps.repository.completeJob || !deps.repository.failJob) {
    return false;
  }
  const job = await deps.repository.claimNextJob();
  if (!job) return false;

  let leaseLost = false;
  let renewing = false;
  const reportProgress = async (stage: 'reading_original' | 'extracting' | 'chunking' | 'embedding' | 'publishing', percent: number) => {
    if (job.leaseToken && deps.repository.updateJobProgress
      && !(await deps.repository.updateJobProgress(job.id, job.leaseToken, stage, percent))) leaseLost = true;
  };
  const timer = job.leaseToken && deps.repository.renewJobLease ? setInterval(async () => {
    if (renewing) return;
    renewing = true;
    try { if (!await deps.repository.renewJobLease!(job.id, job.leaseToken!)) leaseLost = true; }
    catch { leaseLost = true; }
    finally { renewing = false; }
  }, 10_000) : undefined;
  timer?.unref();

  try {
    if (job.kind === 'document_ingest') {
      const documentId = typeof job.payload.documentId === 'string' ? job.payload.documentId : '';
      const scope = typeof job.payload.scope === 'string' ? job.payload.scope : 'personal';
      if (!documentId) throw new Error('invalid_payload');
      await ingestDocument(documentId, [scope], deps, { job, isCurrent: () => !leaseLost, reportProgress });
    } else if (job.kind === 'blob_cleanup') {
      if (!deps.repository.cleanupBlob || typeof job.payload.blobKey !== 'string' || !job.leaseToken) throw new Error('invalid_payload');
      const key = job.payload.blobKey;
      await deps.repository.cleanupBlob(key, { jobId: job.id, leaseToken: job.leaseToken }, () => deps.blobStore.delete(key));
    } else if (job.kind === 'memory_expire') {
      const scopes = Array.isArray(job.payload.scopes)
        ? job.payload.scopes.filter((s): s is string => typeof s === 'string')
        : ['personal'];
      await deps.repository.expireDue('worker', scopes);
    } else if (job.kind === 'embedding_backfill') {
      if (!deps.embedding || !deps.repository.ensureEmbeddingProfile || !deps.repository.listMemoriesMissingEmbedding || !deps.repository.setMemoryEmbedding || !deps.repository.listChunksMissingEmbedding || !deps.repository.setChunkEmbedding) throw new Error('embedding_unavailable');
      const scopes = Array.isArray(job.payload.scopes) ? job.payload.scopes.filter((scope): scope is string => typeof scope === 'string') : [];
      if (!scopes.length) throw new Error('invalid_payload');
      const filterAllowedScopes = async (): Promise<string[]> => {
        if (!deps.repository.isInferenceAllowed) return scopes;
        const checked = await Promise.all(scopes.map(async (scope) => ({ scope, allowed: await deps.repository.isInferenceAllowed!(scope) })));
        return checked.filter((item) => item.allowed).map((item) => item.scope);
      };
      let inferenceScopes = await filterAllowedScopes();
      if (!inferenceScopes.length) {
        await deps.repository.completeJob(job.id, job.leaseToken);
        return true;
      }
      let embedFailures = 0;
      const recordEmbedFailure = async () => {
        embedFailures += 1;
        if (job.leaseToken && deps.repository.updateJobProgress) {
          try { await deps.repository.updateJobProgress(job.id, job.leaseToken, 'embedding', 99); } catch { /* best effort */ }
        }
      };
      let probeLength: number;
      try {
        probeLength = (await deps.embedding.embed('sapiens')).length;
      } catch {
        // A transient provider failure at probe time skips the whole backfill run but never fails the job.
        await recordEmbedFailure();
        await deps.repository.completeJob(job.id, job.leaseToken);
        return true;
      }
      const profileId = await deps.repository.ensureEmbeddingProfile(deps.embedding.provider, deps.embedding.model, probeLength);
      const fingerprint = deps.embedding.fingerprint
        ? await deps.embedding.fingerprint()
        : createHash('sha256').update(`${deps.embedding.provider}:${deps.embedding.model}`).digest('hex');
      for (;;) {
        if (leaseLost) throw new Error('job_lease_lost');
        inferenceScopes = await filterAllowedScopes();
        if (!inferenceScopes.length) break;
        const batch = await deps.repository.listMemoriesMissingEmbedding(profileId, inferenceScopes, 100, fingerprint);
        if (!batch.length) break;
        for (const item of batch) {
          if (leaseLost) throw new Error('job_lease_lost');
          let vector: number[];
          try {
            vector = await deps.embedding.embed(`${item.topic}: ${item.content}`);
          } catch {
            await recordEmbedFailure();
            continue;
          }
          await deps.repository.setMemoryEmbedding(item.id, profileId, vector, { revision: item.revision, inputSha256: item.inputSha256, modelFingerprint: fingerprint });
        }
      }
      for (;;) {
        if (leaseLost) throw new Error('job_lease_lost');
        inferenceScopes = await filterAllowedScopes();
        if (!inferenceScopes.length) break;
        const batch = await deps.repository.listChunksMissingEmbedding(profileId, inferenceScopes, 500, fingerprint);
        if (!batch.length) break;
        for (const item of batch) {
          if (leaseLost) throw new Error('job_lease_lost');
          let vector: number[];
          try {
            vector = await deps.embedding.embed(item.textContent);
          } catch {
            await recordEmbedFailure();
            continue;
          }
          await deps.repository.setChunkEmbedding(item.id, profileId, vector, { generation: item.generation, inputSha256: item.inputSha256, modelFingerprint: fingerprint });
        }
      }
    } else {
      throw new Error('unsupported_job_kind');
    }
    await deps.repository.completeJob(job.id, job.leaseToken);
    return true;
  } catch (error) {
    const known = new Set(['invalid_payload', 'document_not_found', 'blob_missing', 'blob_integrity_failed', 'invalid_blob_key', 'stale_document_generation', 'job_lease_lost', 'unsupported_job_kind']);
    const code = error instanceof DocumentExtractionError ? error.code : error instanceof Error && known.has(error.message) ? error.message : 'job_failed';
    await deps.repository.failJob(job.id, code, 60, job.leaseToken, error instanceof DocumentExtractionError);
    return true;
  } finally {
    if (timer) clearInterval(timer);
  }
}

export async function runWorkerLoop(): Promise<void> {
  const config = readConfig();
  const repository = new PostgresMemoryRepository(config.DATABASE_URL, config.SAPIENS_SUPPRESSION_HMAC_KEY);
  const blobStore = new FileBlobStore(config.SAPIENS_BLOB_DIR);
  const embeddingUrl = embeddingEndpoint(config);
  const embedding = embeddingUrl && config.EMBEDDING_MODEL
    ? new OllamaEmbedding(embeddingUrl, config.EMBEDDING_MODEL, config.EMBEDDING_DIMENSIONS, fetch, embeddingToken(config))
    : undefined;

  let stopping = false;
  let nextExpirationSweep = 0;
  const stop = () => { stopping = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    while (!stopping) {
      let worked = false;
      if (Date.now() >= nextExpirationSweep && repository.listScopesWithDueMemories) {
        nextExpirationSweep = Date.now() + 60_000;
        try {
          for (const scope of await repository.listScopesWithDueMemories()) await repository.expireDue('worker', [scope]);
          await repository.pruneExpiredScopeChanges?.(config.SAPIENS_CHANGE_FEED_RETENTION_DAYS);
        } catch {
          process.stderr.write('worker_maintenance_sweep_failed\n');
        }
      }
      try { worked = await processNextJob({ repository, blobStore, ...(embedding ? { embedding } : {}),
        maxDocumentBytes: config.SAPIENS_MAX_DOCUMENT_BYTES, maxDocumentPages: config.SAPIENS_MAX_DOCUMENT_PAGES,
        ocrEnabled: config.SAPIENS_OCR_ENABLED }); }
      catch { process.stderr.write('worker_database_unavailable\n'); }
      if (!worked && !stopping) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  } finally {
    await repository.close();
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  await runWorkerLoop();
}
