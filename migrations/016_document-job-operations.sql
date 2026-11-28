ALTER TABLE jobs
  ADD COLUMN stage varchar(32) NOT NULL DEFAULT 'queued'
    CHECK (stage IN ('queued','starting','reading_original','extracting','chunking','embedding','publishing','retry_wait','complete','failed','cancelled')),
  ADD COLUMN progress_percent integer NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  ADD COLUMN started_at timestamptz,
  ADD COLUMN finished_at timestamptz;

UPDATE jobs SET stage=CASE status
  WHEN 'running' THEN 'starting'
  WHEN 'complete' THEN 'complete'
  WHEN 'failed' THEN 'failed'
  WHEN 'cancelled' THEN 'cancelled'
  ELSE 'queued'
END,
progress_percent=CASE WHEN status='complete' THEN 100 ELSE 0 END,
finished_at=CASE WHEN status IN ('complete','failed','cancelled') THEN updated_at ELSE NULL END;

CREATE INDEX jobs_document_ingest_status_idx
  ON jobs ((payload->>'documentId'), created_at DESC)
  WHERE kind='document_ingest';
