# SPEC-021 — Portable Owner Package and Staged Import

**Status:** Implemented locally and verified on isolated PostgreSQL · **Feature:** F29

## Format

The `sapiens-portable-v1` format is an owner-controlled JSON with package UUID, `sourceSchemaVersion`, exact scope selection, timestamp, current memories, historical revisions, source catalog embedded in records, policy snapshots, documents/versions, and optional base64 binary originals. The `sha256-canonical-json-v1` digest covers the unsigned content with sorted object keys. Included originals carry SHA-256 hash and byte length, also cross-checked against the document hash. Changing a single byte without recomputing the digest fails validation.

The package has no connector/grant credentials or tokens. It contains personal data and originals: export creates the file with `0600` permissions, does not overwrite an existing file, and rejects packages over 100 MiB. Documents remain excluded from the package as originals unless the owner passes `--include-originals true`.

## Export

```sh
npm run sapiens:portable -- export \
  --memory-scopes personal,project:book-a \
  --document-scopes book-a-documents \
  --include-originals true --include-policies true \
  --output ./owner-export.sapiens.json
```

Requires `SAPIENS_URL`, `SAPIENS_TOKEN`, `memory:export` grant for memory scopes, `memory:read` for version history, `memory:approve` if policies are included, `document:read` for listing/versions and originals. Export does not use SQL and does not modify data. `/v1/export` is the source of memory records; listing and version APIs add document data and history under their respective grants.

## Preview and Import

The mapping file is strict JSON:

```json
{
  "memoryScopes": { "project:old": "project:new" },
  "documentScopes": { "book-old": "book-new" }
}
```

```sh
npm run sapiens:portable -- preview --file ./owner-export.sapiens.json --mapping ./scope-map.json
npm run sapiens:portable -- import --file ./owner-export.sapiens.json \
  --mapping ./scope-map.json --manifest ./import-operation.json --apply true
```

Preview reads only mapped scopes and returns `writes: 0`. It compares memory references by scope/type/source, classifies new entries, duplicates, and conflicts; it flags non-importable memory states and missing document originals. A memory conflict blocks the entire apply before the first write. New memories become proposals; originally confirmed memories require `memory:approve` grant and explicit owner approval embedded in the apply. Included originals are registered under the mapped document scope and enter the normal ingestion queue. Policies are applied only with explicit apply and owner grant.

Import leaves existing target IDs intact, creates new IDs, and maps them to source IDs in the manifest. Primary references and selected sources are recreated; an import source retains original client/type/reference. Evidence references to documents are preserved as archival locators with source IDs and locators; they are not rewritten to new target IDs/chunks. The package preserves exported immutable history, but import recreates the current head as a new history: it does not retroactively insert `memory_versions` rows. Documents are re-ingested, so target generation and chunk IDs may change; original hash, exported text/version, and locators remain in the archive for comparison.

## Resume, Conflicts, and Security

`--manifest` is created with `0600` permissions, bound to package digest and mapping, updated atomically after each item, and does not include the bearer token. Proposals use idempotency keys derived from package UUID + memory UUID; document upload deduplicates via scope/hash; policy PUT is repeatable. After a crash, re-run the same command with the same package, mapping, and manifest. The manifest records exact created IDs, duplicates, and applied policies. It does not perform destructive rollback: new memories remain proposals, already-imported originals are identifiable in the manifest and deletable with normal grants.

Conflicts with the same source identity but different content are not overwritten or automatically resolved. Packages with unsupported format, invalid checksum/original hash, or incomplete mapping are rejected before writing.
