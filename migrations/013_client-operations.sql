CREATE TABLE IF NOT EXISTS client_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client text NOT NULL,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  operation text NOT NULL CHECK (length(operation) BETWEEN 1 AND 80),
  scope text NOT NULL CHECK (length(trim(scope)) BETWEEN 1 AND 240),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  status text NOT NULL CHECK (status IN ('pending','complete','partial','failed')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
  UNIQUE(client,idempotency_key)
);

CREATE INDEX IF NOT EXISTS client_operations_expiry_idx ON client_operations(expires_at);
