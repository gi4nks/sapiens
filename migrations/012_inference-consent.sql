CREATE TABLE IF NOT EXISTS scope_inference_policies (
  scope text PRIMARY KEY CHECK (length(trim(scope)) BETWEEN 1 AND 240),
  inference_allowed boolean NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE scope_inference_policies IS 'Per-scope authorization for outbound chat and embedding inference; absent rows retain legacy allow behavior.';
