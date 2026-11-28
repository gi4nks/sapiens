# SPEC-008 — Consumer memory proposal and owner approval

**Status:** Accepted for implementation · 2026-11-19

## Goal

Consumer uses Sapiens as the canonical source for personal memories while keeping memory capture deliberate, reviewable, and attributable. Consumer may draft a memory only in response to an explicit user request. A drafted item remains `proposed` until the owner approves it through Consumer's existing human approval flow.

## Boundaries

- Sapiens PostgreSQL remains canonical; Consumer's existing SQLite L0–L3 memory is preserved during this phase.
- Retrieval supplies only confirmed memories from the `personal` scope and remains read-only.
- No automatic conversation capture, bulk migration, document ingest, or model-driven confirmation.
- Proposals retain source client `consumer`, source type `conversation` or `user_input`, and conversation reference when available.
- Sapiens remains usable if host inference is offline; Consumer fails open to its local memory if Sapiens is unreachable.

## Contract

Consumer connector has a dedicated, revocable bearer credential with only:

- `memory:read:personal` for context/retrieval.
- `memory:write:personal` for creating a proposal.
- `memory:approve:personal` for confirming or rejecting a proposal after owner approval.

`memory_propose` accepts a bounded content, kind, horizon, topic, and confidence. It calls `POST /v1/memories`; it never writes a confirmed status. Since that state is inert and excluded from retrieval, the explicit user request authorizes creation of the proposal without a redundant notification approval. `memory_confirm` and `memory_reject` call the corresponding Sapiens transition endpoints only after Consumer's policy engine pauses the run and the owner approves the exact operation. Denial or expiry never changes Sapiens state.

For selected-text capture, clients may call `POST /v1/memories/capture-preview` with `selectionConfirmed: true`, the exact selected excerpt, scope and source. It returns editable candidates without persisting the excerpt or candidate rows. The client may edit a candidate and submit it through `memory_propose`, or dismiss it by discarding the preview; confirmation remains a separate owner-gated step. The legacy persisted extraction endpoint also requires this explicit selection attestation. Rules created through `/v1/memory-suppressions` require `memory:approve:<scope>` and prevent matching future proposals without storing the target text.

The proposal tool is available only in interactive `web` and `telegram` channels, not `cron`. It tells the model to use the tool only when the user explicitly asks Consumer to remember a fact or preference. The confirmation tool requires a specific proposal ID and a separate human approval each time.

## Failure and privacy behavior

- Timeout is bounded at five seconds. Retrieval failure leaves local context available; proposal/transition failure returns an error and does not claim success.
- Never log bearer tokens, memory content, or raw provider errors.
- Search/context includes confirmed memories only. Proposed, rejected, expired, and deleted items do not enter model context.
- The tool preview shows the proposed operation and memory ID; approval is tied to Consumer's owner identity and expires using existing approval policy.
- Source references are identifiers only; do not persist full conversation transcripts.

## Acceptance criteria

1. A direct user request to remember something can create only a `proposed` Sapiens record with Consumer provenance.
2. Confirmation and rejection each require the existing owner approval gate, are audited by Sapiens, and cannot be replayed after resolution.
3. A denied or expired approval leaves the proposal unchanged.
4. A confirmed memory appears in Consumer context; a proposal does not.
5. Missing credentials, Sapiens outage, invalid responses, and timeouts do not crash `consumerd`; writes fail visibly and safely.
6. Tests cover scope/authorization mapping, provenance, human gate, approval denial/expiry, and read-after-confirm behavior.
7. host Sapiens rollout is followed by a live synthetic propose → context exclusion → owner-confirm → context inclusion → delete/export check; synthetic data is removed afterward.

## Decision record

The existing Consumer approval mechanism is reused for confirmation rather than inventing a second approval UI. The model can suggest and draft, while only the authenticated owner's approval activates a memory. Existing Consumer memories remain untouched until a separately specified migration and rollback plan exists.

## Follow-up

Correction/forget tools, document sources, connector migration, and retiring Consumer's local memory require separate acceptance criteria and are out of scope here. The capture-preview and suppression APIs are available to typed clients; Consumer UI/client rollout remains a separate consumer release and is not implied by backend verification.
