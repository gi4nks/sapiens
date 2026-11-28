CREATE TABLE deletion_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_kind varchar(16) NOT NULL CHECK (target_kind IN ('memory','document')),
  target_id uuid NOT NULL,
  scope varchar(240) NOT NULL,
  actor_client varchar(80) NOT NULL,
  current_store_status varchar(16) NOT NULL CHECK (current_store_status IN ('complete','pending')),
  original_status varchar(16) NOT NULL CHECK (original_status IN ('not_applicable','pending','removed','shared')),
  backup_status varchar(24) NOT NULL DEFAULT 'retained_until_expiry'
    CHECK (backup_status IN ('not_applicable','retained_until_expiry')),
  cleanup_job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (target_kind, target_id),
  CHECK ((current_store_status='complete' AND completed_at IS NOT NULL)
      OR (current_store_status='pending' AND completed_at IS NULL))
);

CREATE INDEX deletion_operations_scope_cursor_idx ON deletion_operations(scope, requested_at, id);
CREATE INDEX deletion_operations_pending_cleanup_idx
  ON deletion_operations(cleanup_job_id) WHERE current_store_status='pending';

-- Records contain identifiers and processing state only, never deleted text,
-- titles, original paths, hashes or document excerpts.
