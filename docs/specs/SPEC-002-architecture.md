# SPEC-002 — Architecture and Deployment

**Status:** Initial draft · **Target:** Sapiens host (service and data), inference host (inference)

## Decision

A modular service, not an embedded library nor a fork of Consumer. The first implementation is TypeScript ESM with a versioned HTTP API, PostgreSQL, and explicit migrations. The same core powers an MCP server, TypeScript SDK, and CLI. The service remains reachable by clients over a private network (e.g., WireGuard, Tailscale, or internal VPN) and does not depend on an agent framework.

## Components

```text
Consumer / Lens / PH / Codex / Agy / Homo
             │ HTTP API · MCP · TypeScript SDK · CLI
             ▼
      Sapiens service (host Sapiens)
      ├─ auth, policy, scopes, audit
      ├─ memories, documents, search, consent
      ├─ async jobs: extraction, embedding, consolidation
      └─ PostgreSQL + pgvector (source of truth)
             │ OpenAI-compatible API (configurable adapter)
             ▼
      host inference (LLM + embedding, configurable models)

Original document blobs ── persistent volume on host Sapiens
Document text, chunks, metadata and citations ── PostgreSQL
```

## Roles and Boundaries

- **Sapiens** owns the lifecycle, policies, schema, client identities, and all canonical data.
- **PostgreSQL on Sapiens host** stores memories, versions, sources, extracted documents, jobs, and audit. `pgvector` is a derived index rebuildable from texts and the embedding catalog.
- **host inference** executes only requested computations. It is not a canonical source, does not receive database credentials, and can be replaced via adapter/configuration without migrating data.
- **Consumer** is a client: it delegates memory operations to Sapiens and presents the results. Consumer does not maintain a second competing authoritative memory.
- **Clients** see only authorized contracts and fields. No direct database access.
- **Initial blob store**: persistent service data directory on Sapiens host, with hashes, manifest, and backups. If the host volume is not reliable/manageable, an object store will be evaluated in a separate ADR.

## Initial Technology

- Node.js LTS and TypeScript ESM.
- Fastify for REST, Zod schemas at the boundary, OpenAPI generated from contracts.
- PostgreSQL, `pg`/typed query builder, and versioned SQL migrations; `vector` extension enabled and verified on the server before use.
- Official MCP on top of the same use-case layer; thin TypeScript SDK generated from or aligned with OpenAPI.
- Workers persisted in PostgreSQL (outbox/queue with lease), avoiding an additional initial infrastructure dependency.
- Docker Compose on Sapiens host; named volumes and health checks. No secrets in the image or repository.

## Availability

CRUD and full-text operations work without host inference. Extraction, embedding, and consolidation become `pending` jobs and resume upon recovery. Model errors do not delete or block already persisted data. A single primary database is sufficient for the first release; backup and restore are mandatory, HA replication is not an initial requirement.

## Limits to Verify Before Deployment

- Endpoint, protocol, models, and actual capabilities of host inference, including embeddings and vector dimension.
- Postgres version, `pgvector` extension, current backup, free space, and persistent path available on Sapiens host.
- Private network between Sapiens host, inference host, and clients; credential identity and rotation.
- Sizing by number, format, and actual volume of personal documents.
