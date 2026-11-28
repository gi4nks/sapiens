# SPEC-003 — Personal Memory and Data Model

**Status:** Initial draft

### Implemented Temporal Policies (F08)

`valid_until`, when present, must be strictly later than `valid_from`. If the client omits `valid_from`, the contract uses the current instant to validate an explicit expiration; the same rule is enforced inside the correction transaction against the persisted `valid_from` and by the PostgreSQL constraint. A memory outside its window does not enter retrieval even if the maintenance worker is stopped.

Policies are configured separately per scope and horizon with `PUT /v1/memory-policies/{scope}`; they require `memory:approve:<scope>`. `validityDays` and `reviewDays` can be null. If the policy is missing, both remain disabled: Sapiens does not invent durations. The configured validity applies only to new memories, unless an explicit future migration is performed. `GET .../preview` shows current memories without expiration that would be candidates, without modifying them. `reviewDueAt` is returned in the record and included in revision snapshots. The worker runs an idempotent sweep every 60 seconds of scopes with due records; the web service still maintains the autonomous temporal filter.

## Three Memory Horizons

The three horizons are domain categories. They are not three separate databases; search, ACL, and audit are uniform, while retention and ranking respect the category.

| Horizon | Contains | Initial Lifecycle | Examples |
|---|---|---|---|
| **Short term** | Session context, current task, provisional decisions, recent events | Configurable and visible expiration; default to be set with real data. Promotion only if the information remains useful | "This week we are defining Sapiens"; pending tasks |
| **Medium term** | Active projects, goals, emerging preferences, commitments, and situations that may change | Configurable review/decay; an update creates a new validity without deleting the previous version | current role, project status, observed work preferences |
| **Long term** | Identity, stable preferences, relationships, principles, durable facts, and recurring tastes | Retention without automatic TTL; explicit modification, archival, or deletion. Confirmation for high-impact items | language, tastes, declared allergies, personal constraints |

The default value for an uncertain memory is "proposed", not long term. The system may suggest a horizon change but does not automatically promote sensitive or high-impact information.

## Logical Entities

Implement at least these entities, with opaque IDs and UTC timestamps:

- `memory`: atomic content; category, horizon, topic, status, confidence, importance, sensitivity, validity `valid_from`/`valid_until`, created/updated.
- `memory_version`: immutable snapshots on every change, link to the previous version, and author/reason.
- `source`: normalized source (conversation, selected message, decision, import, document); URI/locator, client, source date, retention, and hash where permitted.
- `memory_source`: many-to-many relation with minimal excerpt and coordinates, never full transcript by default.
- `document`: title, author, type, scope/owner, hash, mime type, blob locator, version, extraction status, retention, and ACL.
- `document_chunk`: extracted text with page/section/paragraph, order, hash, model, and embedding version; deletable and regenerable.
- `topic`/`entity` and typed relations: introduce only if initial queries demonstrate necessity; prefer FKs and explicit relations over a generic graph.
- `connector`/`grant`: client identity, capability, allowed scopes, credential expiration, and status.
- `audit_event`: operation, actor, client, target, scope, timestamp, and outcome; avoid replicating personal text in the payload.
- `job`/`outbox`: ingestion, embedding, extraction, consolidation, and reindex repeatable with idempotent retry.

## Persistence Rules

- Save atomic, verifiable statements with one or more sources. Keep original data and normalized version separate when the phrasing has value.
- Distinguish **fact**, **preference**, **episode**, **goal**, **procedure**, and **hypothesis** via a typed kind.
- Do not confuse mention frequency with truth; confidence is calibrated on the type of evidence and remains modifiable.
- Changes produce new versions. Corrections do not delete history except upon a deletion/privacy request.
- People, projects, books, and documents may have different scopes; the client must specify the requested scope.
- A citation to a deleted source becomes a minimal tombstone or is removed according to the deletion request and applicable legal policy.

## Acceptance Criteria

- The same preference can be reinforced without creating duplicates; the source of each reinforcement remains inspectable.
- Information that changes shows current value and history, with validity intervals.
- An expired short-term memory is not injected into context; a long-term memory does not expire merely from lack of access.
- Deleting a document removes the original and derivatives, or clearly exposes residuals required for audit without recoverable content.
- Retrieving from a document returns locator/citation and exact version.

### Linked Evidence Sources (F11)

`evidence_sources` holds reusable sources and `memory_evidence` links many sources to a memory without duplicating the recall row. Each excerpt is explicitly selected, bounded to 2,000 characters, and accompanied by SHA-256; the system does not acquire full transcripts by default. Document sources must point to an existing generation and chunk in the same scope as the memory. Reading the original version requires a separate `document:read:<scope>` grant; `memory:read:<scope>` alone exposes the memory record and the selected excerpt, not the original document. Deleting the document clears the text and locator of chunk snapshots, preserving their minimal identifiers to resolve the tombstone.

### Explicit Consolidation (F12)

A proposal with `source.reference` receives a replay key based on scope, origin, kind, and normalized content. An identical replay returns the same memory and does not create duplicate sources or audits. Different statements are not merged by similarity. Conflicts are explicit groups in the same scope; owner resolution selects one memory and its validity window, copies source links to the winner, marks alternatives `superseded`, and preserves original versions/audits. The confidence level is not incremented automatically.

### Review and Retrieval Feedback (F13)

Rejections can store a label and an owner note of up to 500 characters. Retrieval feedback stores scope, client, label, optional memory ID, SHA-256 fingerprint of the query, and bounded note; it does not store raw queries or documents. Retention: 90 days, then deletion in the maintenance sweep. Export for evaluation filters out expired records even if cleanup is delayed.

### Review-Due and Memory Health (F14)

`review_due_at` is a reminder separate from `valid_until`: passing the date does not change status, validity, or retrieval. The console shows scoped counts of overdue/upcoming reviews, open conflicts, and memories without selected evidence. An owner with exact revision can reconfirm according to the scope policy, snooze to a future date, or disable the reminder. Each action increments the revision, saves a snapshot and audit; reconfirmation does not raise confidence. The digest remains on-demand; no notification channel is enabled.

### Project/Book Knowledge Packs (F28)

`knowledge_packs` stores only external identity (`book|project`, `external_id`), label, explicit and unique lists of memory/document scopes, UTF-8 budget (128–32,000 bytes), result limits, fallback, version, and owner audit. It contains no copies of memories, chunks, or manuscripts. Upsert uses the `(kind, externalId)` identity and increments `version` when the definition changes. The required additive migration is `020_knowledge-packs.sql`.

Resolution filters confirmed, temporally valid memories and searchable documents only within the configured scopes. The consumer must have `memory:read:<scope>` and `document:read:<scope>` for each listed scope respectively; managing the definition requires `memory:approve:<memory-scope>` and `document:manage:<document-scope>` for all scopes. The result and `contextText` include memory ID/revision, document generation/hash/chunk/locator, scope, and selection reason. The budget is a hard limit measured on UTF-8 bytes of the full `contextText`; lines that do not fit are omitted entirely and counted. The pack identity does not broaden grants and does not allow crossing another book's scope.

### Owner Portability (F29)

The `sapiens-portable-v1` package contains selected memory records and their versions/sources, selected policies, document version metadata and snapshots, optional separate originals, and canonical JSON hash. It does not contain grants or bearer tokens. The package is a historical archive; import recreates the head of selected records (new UUIDs and new target history) and does not retroactively insert `memory_versions`. Primary sources preserve type/reference/date; the importing client remains the actor of the new audit, while the original client and source ID are preserved as import evidence. Re-uploaded document originals are re-ingested and may receive new IDs, generations, and chunks; the manifest maps source IDs to target IDs. Package and manifest files are owner-only, and the package does not overwrite existing files.
