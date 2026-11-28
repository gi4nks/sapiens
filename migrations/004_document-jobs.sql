ALTER TABLE documents ADD COLUMN generation integer NOT NULL DEFAULT 1 CHECK (generation > 0);
ALTER TABLE jobs
  ADD COLUMN lease_token uuid,
  ADD COLUMN lease_until timestamptz,
  ADD COLUMN deduplication_key text;
CREATE UNIQUE INDEX jobs_deduplication_idx ON jobs (deduplication_key) WHERE deduplication_key IS NOT NULL;
CREATE INDEX jobs_expired_lease_idx ON jobs (lease_until) WHERE status = 'running';

-- Old workers must be stopped before applying this migration in a deployment.
-- Existing unfinished claims have no fencing token and are recoverable work.
UPDATE jobs SET status = 'pending', locked_at = NULL, available_at = now()
WHERE status = 'running' AND lease_token IS NULL;
