ALTER TABLE connector_grants
  ADD COLUMN last_used_at timestamptz;

CREATE INDEX connector_grants_active_client_idx
  ON connector_grants(client, created_at DESC)
  WHERE revoked_at IS NULL;
