# SPEC-005 — Inference, Ingestion, and Retrieval

**Status:** Initial draft

## host inference

host inference is the preferred inference engine, configured behind an adapter compatible with the APIs available on the node. Do not hardcode hostname, port, model, or protocol in the domain. Deployment will declare the private endpoint, generation/embedding models, vector dimension, timeout, concurrency, and credentials via secret manager/protected env vars.

### Current Verified Adapter

- The Ollama-compatible generation backend is configured with `INFERENCE_BASE_URL`, `INFERENCE_MODEL`, and optional Bearer token `INFERENCE_API_TOKEN`; the configured model `qwen3.5:9b-mlx` was verified on 2026-11-17.
- The live catalog includes `qwen3.5:9b-mlx`; a synthetic request succeeded on `/api/chat` with `think: false`, `format: "json"`, `stream: false`. Without disabling thinking, the model consumed the token budget in the reasoning field and produced no content: the adapter therefore sets `think: false` and validates `model` and JSON before use.
- `POST /v1/memories/extract` passes to the model only text explicitly sent by the client, after credential filtering. Proposals are persisted in `proposed` status, attributed to the authenticated client, and require confirmation before search.
- Hybrid search (`pgvector` cosine similarity + PostgreSQL full-text) and the `OllamaEmbedding` (`/api/embed`) adapter with `embedding_profiles` profile are implemented; they are enabled by setting `EMBEDDING_MODEL` (and optionally `EMBEDDING_DIMENSIONS`). If `EMBEDDING_BASE_URL` is absent, the embedding endpoint inherits `INFERENCE_BASE_URL` and the embedding token inherits `INFERENCE_API_TOKEN`; when the embedding endpoint is explicit, it uses only `EMBEDDING_API_TOKEN` so as not to send generation credentials to a different host. Preflight verifies model, `/api/embed` capability, and dimensions, reporting only error codes without credentials. When `EMBEDDING_MODEL` is not configured or the provider is offline, the service gracefully degrades to full-text. `POST /v1/maintenance/reindex` allows generating missing embeddings for the active profile.

### Semantic Threshold and Abstention (F09)

`EMBEDDING_MIN_SIMILARITY` configures the minimum cosine similarity to include a semantic-only result; default `0.7`, allowed value `0..1`. Lexical matches remain eligible even below the threshold. Ollama embedding has a 15-second timeout; model fingerprint and query embedding are requested in parallel, so a provider issue degrades retrieval to FTS without exceeding the embedding timeout. The timeout is a contractual limit for the provider request, not an end-to-end p95 measurement. The synthetic F09 test separates a positive at similarity `0.8` from a negative candidate at `0.6`; the threshold can be overridden after evaluation per environment/scope.

Verification on synthetic fixtures returned 1.0 precision/recall on the single labeled paraphrase, 0.0 lexical recall on that case, 1.0 negative abstention, and 0.0 scope leakage. It does not constitute a general evaluation, nor a live test of the model or host inference latency.

### SQL/Vector Search Scalability (F31)

The additive migration `021_search_trigram_indexes.sql` installs `pg_trgm` and GIN trigram indexes on canonical texts of memories and document chunks. The indexes accelerate the literal `ILIKE '%query%'` branch without changing ranking or results. Vector search remains exact: the isolated HNSW benchmark did not maintain recall@20 ≥0.95 across repeated rebuilds, and an ANN index alone does not accelerate weighted hybrid ordering; no ANN index is installed. Application rollback therefore remains the pre-existing exact query, and removing the optimization can be done with a future additive drop migration without losing canonical content. Measurements and limits are in the F31 report.

### Context Bundle with Budget and Evidence (F10)

`POST /v1/context` accepts `tokenBudget` (128–8000, default 2000), `includeDocuments` (default false), and `documentLimit` (1–10, default 3). The server selects only confirmed and valid memories in the single authorized scope; document chunks are searched only in the same scope and only if requested. It does not split units: it skips the entire unit that does not fit and reports candidates/omissions per channel. `contextText` includes header, references, and exact content sent to the consumer; `usedTokens` is the UTF-8 byte length, declared as conservative upper bound `utf8-byte-upper-bound-v1`, not a model tokenizer count. Consumer's prompt wrapper remains outside that budget.

Each memory exposes revision and reason (`query_relevance` or `recent_fallback`); each document evidence exposes generation, chunk SHA-256, document/chunk ID, locator, and reason. The response records `timeSnapshot` and `omittedCounts`. Consumer sends the configured budget, validates scope and returned estimate, uses the full text only when valid, and does not truncate lines in the compatibility path.

The service queries host inference only for authorized jobs: candidate extraction, classification, consolidation, embedding, and, if requested, response generation. Prompts are minimized and versioned; responses and mutation proposals are schema-validated before writing. A malformed output produces a controlled error, never dynamic SQL.

## Conversation Ingestion

No implicit global capture. The connector selects messages or summaries, declares provenance and consent, applies the deterministic filter, and sends only the minimum useful text. Initial filters: credentials/secrets, identifying financial data, high-entropy tokens, ephemeral requests, greetings, generic assistant outputs, and payloads exceeding the budget. The filter must be testable without a model; doubtful cases remain local or are proposed without extraction.

## Document Pipeline

1. Authorization, hash, mime sniffing, size limit, and configurable/antimalware scan.
2. Original preservation in the persistent volume; metadata/ACL in Postgres.
3. Text extraction with dedicated parsers and page/section coordinates; each extraction has parser/version and hash.
4. Deterministic chunking that preserves structure/citation. OCR and complex parsing are separate, visible jobs.
5. Embedding via host inference, recording model/version/dimension. Errors do not invalidate the text index.
6. Hybrid full-text + vector retrieval; ACL/scope filters applied before ranking; deduplication and per-document diversification.
7. Result with verifiable citations, never a document response without references.

## Personal Memory Retrieval

First filter by identity, grant, purpose, validity, and status. Then lexical/vector candidates and ranking by relevance, horizon, freshness, and calibrated confidence. Show explicit and confirmed preferences first; episodes and inferences do not become certain profile facts. Short-term memories have higher decay; long-term ones do not degrade merely for being old.

For `context`, the client sets a maximum budget. Conservative default: 800 tokens and 5 sources; configurable per tool/task. The service returns structured context with citations, not an opaque blob without IDs. Do not aggregate global profiles when the single project scope is sufficient.

## Consolidation

- Asynchronous and idempotent job, configurable trigger; no LLM needed on every turn.
- Can propose insertion, reinforcement, supersede, expiration, or horizon modification.
- Deterministic rules verify schema, ownership, deduplication, source, validity, limits, and conflicts in a transaction.
- Sensitive data, health, finance, delicate relationships, psychological inferences, and high-impact preferences require explicit approval before persistent use/injection.
- Keep the proposal and human decision in the audit; support rejection, correction, and "do not remember this".

### Replay and Conflicts (F12)

- If a proposal includes a stable source reference, the same normalized content in the same scope/client/source-type is idempotent: the original memory is returned without incrementing confidence or source count.
- A content difference remains a distinct proposal even when embedding or topic are similar.
- An owner can open an explicit conflict group among memories in the same scope, inspect members, then select a winner and validity window.
- Resolution moves linked sources to the winner without deleting original records or audits; competitors become `superseded` and point to the winner.
- No source is automatically promoted and no confidence grows from replay or merge.

## Limits and Fallback

Timeouts, circuit breakers, and concurrency protect host inference. Jobs have backoff and visible dead-letter; retry and cost limits per client. Provider unavailable → full-text and data operations continue. Changing the embedding model creates a new profile and progressive reindex; do not mix vectors of incompatible models/dimensions.
