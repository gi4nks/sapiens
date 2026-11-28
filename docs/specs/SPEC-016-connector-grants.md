# SPEC-016 — Owner Management of Connector Grants (F22)

**Status:** Verified on isolated PostgreSQL 17; not deployed · 2026-11-24

## Administrative Boundary

Grant management is a local CLI (`npm run connector:admin`) that uses `SAPIENS_ADMIN_DATABASE_URL` or `SAPIENS_ADMIN_DATABASE_URL_FILE` configured in the owner's protected environment. It is a separate credential source, never passed to API/worker. It is not an HTTP endpoint and is not authorized by `memory:approve`, `memory:delete`, or any other connector token. Privileged identity derives from operator PostgreSQL credentials and the workstation. No real grants were created during verification.

Commands:

- `list`: inventory of ID, client, capability, creation, expiry, revocation, and last used; never hashes or tokens.
- `preview <scope,...>`: validates and describes each exact capability without DB access.
- `templates` and `preview --template <name> <scope>`: show least-privilege presets (memory reader/proposer/reviewer, document reader/uploader/manager) and their exact scopes, without issuing credentials.
- `revoke <id>`: atomic, audited revocation by grant ID, effective immediately.
- `rotate <id> [--overlap-seconds 0..86400]`: creates a new random token with the same client/scope/expiry; default overlap is zero. Displays the new token only once; cannot recover or display the old plaintext. Audit contains ID, scope, and duration, never tokens.
- `connector:create <client> <scope,...> [--expires-at=ISO-8601]`: creates a token with optional expiration and displays capability/scope and token once only.

## Schema and Authentication

Migration 015 adds `last_used_at` to `connector_grants`; `memory_audit.target_id` is already present in the schema. Every authentication executes a single `UPDATE ... WHERE hash match AND revoked_at IS NULL AND expires_at > now() RETURNING`, so expiry and revocation are evaluated by the DB on every request and last used is updated atomically. There is no identity cache to invalidate.

The shared scope policy validates supported prefixes `memory:*` and `document:{read,write,delete,manage}:<scope>`. `document:manage` controls job retry/cancel; it does not grant corpus read access. `document-manager` includes `document:read`, `document:write`, `document:delete`, and `document:manage`. `preview` spells out memory, inference, approval, owner edit, document, and feedback permissions; it does not create scopes or expand a grant.

## Security and Limits

- Overlap accepted as an integer 0–86,400 seconds; default 0 means immediate revocation.
- Rotation locks the original grant `FOR UPDATE`; if revoked or expired, it fails. The new grant's validity does not exceed the original's.
- Revocation and rotation are transactional and audit only operational metadata.
- Inventory is an operator-filterable view, not an administrative endpoint available to clients.
- Operations that issue a new token have one-time output. The calling process must protect stdout.

## F22 Criteria

1. Expired or revoked token fails authentication on every route; no cache retains the grant.
2. Rotation with explicit overlap allows both only until the configured expiration; inventory does not reveal tokens and the old plaintext cannot be retrieved.
3. Preview lists exact scope and capability descriptions.

## Rollout

The CLI requires privileged PostgreSQL access and already-protected `.env`/secrets. The DB role must have privileges for inventory, grant insert/update, and audit; the secret file must not be mounted in API/worker containers. Do not publish an owner HTTP panel until a dedicated admin identity exists. No production token was created, rotated, or revoked on real data.
