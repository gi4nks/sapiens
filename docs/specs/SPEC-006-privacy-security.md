# SPEC-006 — Privacy, Security, and Human Control

**Status:** Initial draft · **Classification:** personal data and private documents

## Threats and Invariants

- Stolen client credentials, out-of-scope access, prompt injection in documents, false inferred output, exfiltration in logs or backups, loss of database/blobs.
- Per-client authentication; separate/revocable credentials and hashes in the DB. Zero-downtime rotation support; no tokens in URLs.
- Server-side authorization for every row and document. Scope is not a client-side filter. Postgres RLS can be an additional defense, not the sole enforcement.
- TLS on the network; storage/backups encrypted at rest with keys managed separately from the data volume.
- Parameterized SQL queries, upload allowlist and limits, file scanning, output escaping; document content is untrusted data, never system instructions.
- Technical logs with ID, duration, client, outcome, and error code; no texts, prompts, documents, secrets, or serialized embeddings.
- Configurable retention, portable export, and verifiable deletion of DB, blobs, chunks, vectors, caches, and backups according to declared policy.

## Consent and Approval

- Importing documents and conversations starts from an explicit owner action or a connector with a documented grant.
- Proposed memories are distinguishable from confirmed ones.
- Inferences are not presented as user statements; they show source, confidence, and the ability to correct them.
- No inference of health, politics, religion, sexuality, finances, or psychological profile enters the shared profile without explicit consent.
- Connector preferences define which clients can read, propose, confirm, or delete each scope.
- `scope_inference_policies` deterministically governs content egress to inference chat and embedding. An absent policy preserves legacy behavior (consent permitted); the owner can inspect and modify the policy with `memory:approve:<scope>`. The decision is recorded in the audit without content.
- Capturing memories from text requires `selectionConfirmed: true` attestation and `memory:infer`/`memory:write` grants; preview processes only the selected text and does not persist it. `SAPIENS_SUPPRESSION_HMAC_KEY` enables owner `content`/`topic`/`source` rules stored as scoped HMACs, without the forbidden value in DB, audit, response, or logs.
- When inference is disabled, extraction rejects the request before chat; recall, context, document search, ingestion, and backfill remain lexical and do not send text to the provider.
- Credential checks also block queries, topics, and references used in inference inputs; they are additional deterministic defenses, not a complete classification of sensitive data.
- Credentials with only `memory:write:<scope>` cannot modify a confirmed memory. Correcting confirmed content requires `memory:edit-confirmed:<scope>` and `X-Sapiens-Edit-Mode: owner`.
- Connector management is a separate CLI control plane, authenticated via privileged PostgreSQL credentials and not via a connector's scopes. Inventory/revocation/rotation are not exposed over REST; the plaintext token is shown only upon creation/rotation and is never recoverable. Revocation/expiry are checked against the DB on every authentication without caching.

## Owner Rights

The owner can view, correct, confirm, reject, export, and forget. Deletion creates a minimal, repeatable receipt (`DELETE` returns the same receipt ID for an already forgotten target in the authorized scope). The receipt records only target ID, scope, actor, timestamps, and processing states; it does not retain text, title, hash, or blob key. Memories, sources, versions, and vectors are cascade-removed in a transaction. For documents, ingestion jobs and leases are fenced; the worker updates the receipt only after removing the unreferenced original. A shared blob remains as long as any document references it. `GET /v1/deletions/{id}` and `GET /v1/deletions/events` require `memory:delete`/`document:delete` grants in the scope and provide content-free receipts/invalidations.

Receipts explicitly state backup boundaries: `backup=retained_until_expiry` means already published archives retain data until their own retention expires. Before restoring an earlier archive, export the current overlay with `npm run deletions:export -- --output <file>` and pass it to `scripts/restore-recovery.py --deletion-overlay`. The overlay contains only target UUID, scope, and timestamp; it is written with owner-only permissions, must be protected/encrypted, and stored outside the backup set it protects. Restore applies deletions to the restored DB and omits deleted originals, then records a content-free audit tombstone. The guarantee applies to deletions present in the provided overlay: no system can recover an overlay that was never exported or was lost along with the host.

The F26 change feed is not a copy of the audit: it emits only scope, kind, target UUID, action, revision, and timestamp. Counters are separate per scope and kind, with no global sequence. Every poll requires a read or delete grant on the same scope/kind; revocation is enforced on the next request. Events expire after 90 days by default (`SAPIENS_CHANGE_FEED_RETENTION_DAYS`), and the consumer must clear or rebuild the derived cache during a resync. The feed does not carry content nor authorize reading it.

The F29 owner package may contain personal content, sources, history, and binary originals. Export requires explicit grants for each channel/scope and does not serialize connectors/grants/tokens. Binary originals are opt-in, the package is SHA-256 verifiable, and is created with mode `0600` without overwriting an existing file. Import requires preview and the `--apply true` flag; it does not happen during a backup or validation. The manifest contains identifiers and statuses, not tokens, and is written owner-only. Protect and encrypt the package outside the service; the checksum detects corruption, it does not prove the creator's identity.

## Residual Risks

A local LLM is not automatically private or secure: prompts and outputs traverse host inference and its logs/runtime must comply with policy. Backups contain personal data. Administrative access to Sapiens host remains a privileged capability to be controlled and audited.
