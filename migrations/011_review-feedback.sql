CREATE TABLE memory_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope varchar(240) NOT NULL,
  client varchar(80) NOT NULL,
  kind varchar(16) NOT NULL CHECK (kind IN ('rejection','retrieval')),
  label varchar(32) NOT NULL CHECK (label IN ('incorrect','outdated','duplicate','wrong_scope','irrelevant','missing','other')),
  memory_id uuid REFERENCES memory_items(id) ON DELETE SET NULL,
  note varchar(500),
  query_fingerprint char(64),
  created_at timestamptz NOT NULL DEFAULT now(),
  retention_until timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  CHECK ((kind='rejection' AND memory_id IS NOT NULL AND query_fingerprint IS NULL)
      OR (kind='retrieval' AND query_fingerprint IS NOT NULL))
);
CREATE INDEX memory_feedback_scope_created_idx ON memory_feedback(scope,created_at DESC);
CREATE INDEX memory_feedback_retention_idx ON memory_feedback(retention_until);
