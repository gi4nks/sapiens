# ADR-001 — Canonical Service, PostgreSQL, and Three Horizons

- **Status:** Accepted (Implemented in v1.0.0)
- **Date:** 2026-11-17
- **Context:** We need a shared personal memory service across heterogeneous clients and tools, with durable records and documents, local semantic search, and owner control. Supermemory and Mem0 were excluded; the design requires a dedicated Sapiens host, a configurable inference backend, PostgreSQL, and a standalone Sapiens repository.

## Decision

Build an independent service named **Sapiens** exposing a versioned REST API, MCP server, TypeScript SDK, and CLI. PostgreSQL + `pgvector` on the Sapiens host is the canonical source of truth. The inference host is a configurable adapter. Use three domain horizons: short, medium, and long term. Keep the document corpus and verifiable originals linked to memories while separating them from memory records. Consumers delegate memory lifecycle management to Sapiens.

## Alternatives Considered

| Option | Pros | Cons / Limits | Outcome |
|---|---|---|---|
| Embedded memory inside a single consumer | Fast startup and existing integration | Tied to one agent; other apps duplicate data/policy; future migration | Rejected as canonical store |
| Embedded library in every client | Simple locally with few network hops | N copies, conflicts, inconsistent migrations and revocation | Rejected |
| Central Sapiens service, SQLite DB | Lightweight setup and simple initial backup | Concurrency, document management, and multi-client growth less suited | Rejected for canonical datastore |
| Central Sapiens service + PostgreSQL/pgvector | Unified lifecycle, ACL, and audit; transactions; text + vectors together | Postgres ops/backup tuning; slow inference remains a bottleneck | Chosen |
| Hosted external product/service | Less infrastructure maintenance | Personal data outside owner-controlled server and vendor lock-in | Rejected |

## Consequences

- Every integration goes through the Sapiens contract, never directly to the database.
- The service can still perform full-text search and data administration when inference is unavailable.
- Binary document blobs are stored separately from Postgres rows; extracted text, versions, ACLs, and metadata remain in the DB.
- PostgreSQL/`pgvector`, embedding dimensions, and inference endpoints are validated via preflight before production use.
- Migration from pre-existing client memory must be controlled, avoiding indefinite dual writes.

## Cost, Latency, and Rate Limits

Remote calls to the inference host add latency and concurrency constrained by active model RAM. Avoid synchronous inference on normal read paths: retrieval uses indexed data; extraction and consolidation run as asynchronous jobs. Configure timeouts, backoff queues, max in-flight limits, and per-connector rate limits; cache only non-sensitive, invalidatable derived outputs.

## Production Acceptance Criteria

- Postgres on the Sapiens host has `pgvector` enabled and verified backup/restore drills.
- Inference host exposes required generation and embedding models and passes an end-to-end probe.
- A synthetic client completes auth, grant/scope checks, read, propose, confirm, export, and delete.
- A restore includes consistent DB records, audit logs, originals, and document references.
- Retention, consent, and deletion policies are reviewed before importing personal data.
