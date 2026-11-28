# SPEC-014 — Binary Document Ingestion (F18)

**Status:** Verified in local tests and isolated PostgreSQL 17; not deployed · 2026-11-24

## Boundary and Flow

The API accepts original bytes and client-declared metadata. The server enforces limits, determines the format from the bytes, computes SHA-256, and records the document/job before content-addressed writing. The worker acquires a lease, reads and verifies the original, extracts structured content, applies chunking with locators, and publishes a new immutable generation. PostgreSQL stores records, hashes, status, parser, locators, OCR quality, and audit; blobs remain original files. The inference backend is not involved in parsing.

```text
Client -- Bearer + original bytes --> API -- scope/hash --> PostgreSQL (document + job)
                                       |                         |
                                       +--> Original blob store  |
Worker <-- lease/job --------------------------------------------+
  |-- verify hash and magic bytes
  |-- PDF: page text or local raster -> optional OCR
  |-- DOCX: XML paragraphs | EPUB: spine/HTML chapters
  +-- chunks + locators + parser/quality --> PostgreSQL
Client -- document:read:<scope> --> originals / chunks / versioned citations
```

## HTTP Contracts

- `POST /v1/documents/upload?title=<title>&scope=<scope>`: binary body with `Content-Type` PDF, DOCX, EPUB, `text/plain`, or `text/markdown`; requires `memory:write:<scope>`. Declared MIME and magic bytes must match. Responses: `202` document/job queued, `400` malformed input/declared format, `413` over limit, `415` unsupported format. Upload does not perform synchronous ingest.
- `GET /v1/documents/{id}/original`: requires `document:read:<scope>`, resolves the document within scope, reads raw bytes, and re-checks SHA-256 before returning the body. Missing or out-of-scope resources are indistinguishable.
- Existing text routes remain compatible; the legacy original is UTF-8 encoded.

## Formats, Locators, and Quality

| Format | Extraction | Persistent Locator |
|---|---|---|
| PDF | PDF.js; born-digital page or rasterization + page OCR | page number, UTF-16 range, quality |
| DOCX | WordprocessingML XML from verified ZIP | paragraph and UTF-16 range |
| EPUB | container/OPF, spine order, and XHTML/HTML | chapter/href and UTF-16 range |
| TXT/Markdown | valid UTF-8 | UTF-16 range |

Each generation exposes a versioned `parserId`. `ocr_status` distinguishes `not_used`, `complete`, `low_confidence`, `unavailable`; each OCR chunk is labeled `ocr_high_confidence` or `ocr_low_confidence`. The threshold is confidence 65 (Tesseract 0–100 scale). Originals are never replaced by extracted text.

## Limits and Security

- `SAPIENS_MAX_DOCUMENT_BYTES`: default 10 MiB; range 1 byte–50 MiB (DB schema ceiling).
- `SAPIENS_MAX_DOCUMENT_PAGES`: default 100, maximum 500.
- `SAPIENS_OCR_ENABLED`: boolean; English model bundled locally, no runtime downloads.
- ZIP: maximum 2,000 entries and 40 MiB expanded; duplicate entries, traversal, encryption, ZIP64, or malformed directories are rejected.
- Compose Worker: 1 GiB RAM and 1 CPU limit. This is not a per-job quota; saturation testing and host behavior remain to be run before deployment.
- Terminal states and `extraction_error_code` expose safe codes: encrypted document, malformed, unsupported, over limits, OCR unavailable. Errors on one document do not block the next job.
- Memory read grants do not authorize the original: download requires a separate document grant. No document data or secrets go into logs.

## Migration and Operations

`014_binary-document-ingestion.sql` adds original size, extraction error, OCR quality, and status index. It is forward-only and additive. The worker must not consume jobs before the minimum schema version is present. Backup/recovery must include originals byte-for-byte along with DB references. Do not import corpora automatically; no deployment is included in this implementation.

## F18 Acceptance Criteria

1. Uploaded bytes return identically with original hash and observable size limit.
2. Malformed/encrypted/unsupported documents fail with a safe code, without stopping other jobs.
3. Extracts point to exact page/chapter/version, and low-confidence OCR is labeled.

## Evidence

Local tests cover PDF, DOCX, EPUB fixtures, local OCR and disabled OCR, error codes, limits, raw upload/download, and authorization. Isolated PostgreSQL 17/pgvector verified migration, queue/lease, citation resolution, and recovery.
