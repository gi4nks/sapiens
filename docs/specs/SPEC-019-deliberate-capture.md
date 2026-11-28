# SPEC-019 — Deliberate Capture and Scoped Suppression

**Status:** verified in local tests and isolated PostgreSQL; not deployed · **Feature:** F27

## Selected Capture

Memory inference requests (`POST /v1/memories/extract`) require `selectionConfirmed: true`, a client attestation that the submitted text was explicitly selected by the user. `POST /v1/memories/capture-preview` requires the same consent and both `memory:infer:<scope>` and `memory:write:<scope>` grants; the scope's inference policy must allow processing.

The preview returns editable candidates and the count of candidates blocked by policy; it creates no memory rows, sources, audit, or operations, nor does it store the selected text. The client can discard the response on dismiss, edit the fields, and submit only the final selection with `POST /v1/memories`; this creates a `proposed` memory. Activation requires the existing owner confirmation workflow. `/v1/memories/extract` remains the compatible path that directly creates inactive proposals from selected text and now reports suppressed candidates in a content-free manner.

The flag is a connector attestation, not a cryptographic UI proof. Every connector must present selection and scope before sending and must not include full transcripts. Sapiens limits selection to 6000 characters, checks grants/policy, and does not persist preview input.

## "Do Not Remember" Rules

`POST /v1/memory-suppressions` creates or reactivates a scope-local rule of type `content`, `topic` (category), or `source`; `GET /v1/memory-suppressions?scope=...` shows only ID, type, and status; `DELETE /v1/memory-suppressions/{id}?scope=...` revokes it. All operations require `memory:approve:<scope>`. The target value is normalized (NFKC, collapsed spaces, lowercase) and used only to compute HMAC-SHA-256. Database, audit, responses, and logs do not contain the forbidden text/category/reference. Rules apply to direct proposals, extracted candidates, and preview, with an explanatory code `proposal_suppressed`/`owner_policy` that does not reveal the target.

`SAPIENS_SUPPRESSION_HMAC_KEY` is optional until rules are created, but to enable them it must contain at least 32 random characters. Configure it persistently and guard it as a secret; the database stores only its SHA-256 fingerprint to detect omission or accidental rotation. If active rules exist and the key is missing, proposals fail closed; a different key is rejected. Preflight shows only whether the key is configured. There is no automatic rotation endpoint.

Rules do not delete already-present memories: if a memory must be forgotten, use authorized deletion. Revoking a rule allows future new proposals but does not restore previous data. Rules remain confined to the scope and do not trigger automatic collection.

## Migration and Verification

Additive migration `019_memory-suppression-rules.sql` stores only the HMAC digest, scope, type, and owner audit. Verification must cover selection/policy/grant, persistence-free preview, edit/dismiss/creation of proposals, content/category/source suppression, scope isolation, revocation, and fail-closed behavior for missing/altered key.
