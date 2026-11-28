# SPEC-012 — Immutable Memory Revisions and Approvals (F06)

**Status:** Implemented and verified in isolation, 2026-11-23. No deployment or live data migration.

## Original Contract and Criteria

1. Two clients correcting the same revision get one success and one deterministic conflict.
2. Approving revision A cannot activate a revision B modified in the meantime.
3. History reconstructs content, horizon, topic, confidence, and validity for every recorded revision.

The work covers additive migrations, repositories, API/OpenAPI, MCP, and Consumer consumers. It does not include deployment, live data migration, or a general review of grants.

## Implemented Foundation

`005_memory-revisions.sql` adds a positive `memory_items.revision`, initialized to 1, and nullable `memory_versions.revision/snapshot`. A unique partial index prevents two snapshots for the same revision of a memory. The SQL function `sapiens_record_memory_revision` records the current structured state with identity, content, type, horizon, topic, confidence, scope, status, validity, timestamps, and sources. It uses caller privileges, not privileged SQL proposed by a model.

The migration preserves content-only history: `revision` and `snapshot` remain null for these events because the original metadata cannot be reconstructed. It adds a full baseline of the state at upgrade time, with an explicit reason; it does not retroactively attribute current metadata to the past.

New proposals start at revision 1. Correction, confirmation/rejection, and expiry increment the revision and record the snapshot in the same transaction as the mutation/audit. Embedding writes do not increment the content revision. GET/search/export expose `revision`; history exposes revision and snapshot, null for legacy events.

## Enforcement Contract (Implemented in the Final Tranche)

- Explicit precondition on the observed revision for corrections and confirmation/rejection; deterministic error for stale revisions without disclosing out-of-scope records.
- Correction policy: a proposal/write-only client does not implicitly retain the confirmed state; the direct owner path requires a distinct capability and explicit audit.
- Approval provenance (reviewed revision, actor, operation, and resulting revision).
- Update of MCP and Consumer consumers/UI before enabling mandatory preconditions; no silent fallback that reads the newer revision when confirming an old approval.
- Documented and verified compatibility window; the migration alone does not complete F06.

## Verification

Build/type-check and fast suite. Isolated PostgreSQL: upgrade from a pre-existing populated schema preserves legacy events and adds baseline; proposal/correction/approval sequence produces complete snapshots of revisions 1/2/3. Concurrency and stale approval tests serve as the gate for closing the item.

## Preconditions and HTTP Policy

PATCH and confirm/reject accept `If-Match: "revision-N"`, derived from the actually observed record. The repository locks the authorized row with `FOR UPDATE`, verifies the revision, and mutates/records history in the same transaction. Two writers on the same N receive one success and one `409 memory_revision_conflict`. The second writer writes neither audit nor snapshot. A non-visible revision remains 404 even if the supplied token is stale; no current revision is revealed on conflict.

The confirm/reject audit records `reviewedRevision` and `resultingRevision` together with the authenticated actor. A confirmation with N cannot activate subsequent content N+1. Ordinary correction of a confirmed memory reverts to proposed. `X-Sapiens-Edit-Mode: owner` preserves confirmed only with **both** `memory:write:<scope>` and `memory:edit-confirmed:<scope>`; the audit records `ownerDirect` and previous/resulting revisions. The repository's `ownerDirect` flag is a trusted internal option: only the authenticated boundary translates the grant into the flag, never the LLM body.

**Final compatibility:** the transitional window in the worktree alone is closed after updating the consumers. The header is now mandatory on PATCH, confirm, and reject: missing `428 revision_precondition_required`, invalid syntax `400 invalid_revision_precondition`, stale revision `409 memory_revision_conflict`. There is no automatic HTTP fallback. Internal administrative repository calls may still omit the options for code compatibility; they are not a client-exposed interface and must not be used to execute a user approval.

Operational upgrade requires migration 005 first and then coordinated API/admin/MCP/Consumer release. Legacy clients must upgrade; `428` prevents them from modifying/confirming without a revision. No live migration or release has been executed.

## Updated Local Consumers

MCP `memory_correct` requires `expectedRevision` and sends it as `If-Match`, without including it in the patch or re-reading/retrying on `409`. The tool's Zod contract is now an extended object compatible with the id/revision fields, avoiding the previous intersection with a strict object that disallowed `id`. The tool does not expose an owner bypass.

Admin uses the displayed record's revision for confirmation/rejection, the revision captured when opening the dialog for correction, and an id/revision array frozen on click for bulk operations. On conflict it requires manual refresh and re-read. It does not re-read a newer revision to automatically execute the previous intent. Tests execute the actually emitted JavaScript with a synthetic DOM: they are not equivalent to a browser test. The fast suite passes 55 tests; the PostgreSQL layer passes 24 tests, including the current Consumer client.

## Consumers and Final Evidence

The Consumer client requires `expectedRevision` for correction/transition and sends `If-Match`; it exposes `get` with scope control. Confirm/reject/correct registries require revision in the Zod contract and display it in the approval preview. The existing persistent checkpoint preserves arguments; resume uses the same value. Proposal/search show revisions; `sapiens_get` allows re-reading the record before requesting a new approval, never to silently retry the previous one.

The Consumer proxy and memory page are updated: revision rendered for single decision, captured on form open for edit, snapshot of selected id/revisions for bulk; the first bulk error stops the sequence. The proxy returns `428` if revision is missing and forwards `409` without turning it into success. Consumer does not expose direct owner edit.

`npm run test:consumer-revisions` runs actual Consumer client, registry, policy, checkpoint, and resume against Fastify with a synthetic repository and in-memory SQLite: a modification while waiting is rejected with `409`, with no GET-latest/retry or activation. The 24-test SQL suite separately verifies the Consumer client against real PostgreSQL, concurrent HTTP conflicts, `428` for omission across all three endpoints, revision audit, owner permissions, and history. 21 Consumer agent tests pass; agent and frontend type-checks pass. The two previously incomplete gateway test doubles are updated as part of this migration.

Verified via unit suite and PostgreSQL integration tests; no browser testing or production rollout is claimed.
