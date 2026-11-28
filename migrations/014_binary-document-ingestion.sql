ALTER TABLE documents
  ADD COLUMN original_byte_length bigint,
  ADD COLUMN extraction_error_code varchar(80),
  ADD CONSTRAINT documents_original_byte_length_check
    CHECK (original_byte_length IS NULL OR original_byte_length BETWEEN 1 AND 52428800);

ALTER TABLE document_versions
  ADD COLUMN ocr_status varchar(24) NOT NULL DEFAULT 'not_used'
    CHECK (ocr_status IN ('not_used', 'complete', 'low_confidence', 'unavailable'));

ALTER TABLE document_version_chunks
  ADD COLUMN extraction_quality varchar(24) NOT NULL DEFAULT 'native'
    CHECK (extraction_quality IN ('native', 'ocr_high_confidence', 'ocr_low_confidence'));

CREATE INDEX documents_extraction_status_idx ON documents(scope, status, created_at DESC);
