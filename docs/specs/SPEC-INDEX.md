# Sapiens — Specification Index

| ID | Specification | Contents | Status |
|---|---|---|---|
| SPEC-001 | [Product and domain](SPEC-001-product-and-domain.md) | Goals, users, domains, and glossary | Accepted |
| SPEC-002 | [Architecture](SPEC-002-architecture.md) | Service, storage, deployment, and boundaries | Implemented |
| SPEC-003 | [Memory and data model](SPEC-003-memory-and-data-model.md) | Three horizons, sources, versions, temporal policies, and lifecycle | Implemented |
| SPEC-004 | [Integration contracts](SPEC-004-integration-contracts.md) | REST, MCP, SDK, CLI, and client matrix | Implemented |
| SPEC-005 | [Inference and retrieval](SPEC-005-inference-and-retrieval.md) | Inference adapter, ingestion, consolidation, hybrid search | Implemented |
| SPEC-006 | [Privacy and security](SPEC-006-privacy-security.md) | Consent, scopes, access, audit, and rights | Implemented |
| SPEC-007 | [Operations](SPEC-007-operations.md) | Deployment, observability, backup, and restore | Implemented |
| SPEC-008 | [Consumer memory workflow](SPEC-008-consumer-memory-workflow.md) | Proposals, human confirmation, scopes, and failure behavior | Implemented |
| SPEC-010 | [Durable document lifecycle](SPEC-010-durable-documents.md) | Coordinated publication/cleanup, generations, leases, and fencing | Implemented |
| SPEC-011 | [Complete recovery](SPEC-011-complete-recovery.md) | Consistent DB/originals snapshot, manifest, and backup integration | Implemented |
| SPEC-012 | [Memory revisions](SPEC-012-memory-revisions.md) | Full snapshots and preconditions/approvals | Implemented |
| SPEC-013 | [Embedding freshness](SPEC-013-embedding-freshness.md) | Content/model fingerprint, invalidation, and backfill | Implemented |
| SPEC-014 | [Binary document ingestion](SPEC-014-binary-document-ingestion.md) | Verifiable original upload, PDF/DOCX/EPUB parsers, locators, and local OCR | Implemented |
| SPEC-015 | [Document navigation and capabilities](SPEC-015-document-corpus-api.md) | Cursor-paginated listing, indexed detail, and separate document grants | Implemented |
| SPEC-016 | [Owner management of connector grants](SPEC-016-connector-grants.md) | Inventory, preview, expiry, revocation, rotation, overlap, and last-used | Implemented |
| SPEC-017 | [Document job console](SPEC-017-document-job-console.md) | Status, progress, controlled retry, and fenced cancellation | Implemented |
| SPEC-018 | [Scoped incremental change feed](SPEC-018-scoped-change-feed.md) | Content-free cache coherence, cursor, retention, and resync | Implemented |
| SPEC-019 | [Deliberate capture](SPEC-019-deliberate-capture.md) | Selected text preview and scoped "do not remember" rules | Implemented |
| SPEC-020 | [Knowledge packs](SPEC-020-knowledge-packs.md) | Curated book/project identity, multi-scope retrieval, strict budget, and citations | Implemented |
| SPEC-021 | [Portable owner package](SPEC-021-portable-owner-packages.md) | Versioned export with hash, write-free preview, and staged/resumable import | Implemented |
| SPEC-022 | [Release, Semantic Versioning, and CI](SPEC-022-release-and-ci.md) | SemVer (`commit-and-tag-version`), GitHub CI/Release workflows, and multi-remote hygiene | Implemented |

## Key Decisions and References

- [ADR-001 — Service boundary, datastore, and document separation](../adr/ADR-001-service-boundary-and-storage.md)
- [Architecture and diagrams](../ARCHITECTURE.md)
- [Encrypted deployment and backups](../deployment.md)
