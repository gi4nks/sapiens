CREATE TABLE memory_suppression_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope varchar(240) NOT NULL,
  rule_kind varchar(16) NOT NULL CHECK (rule_kind IN ('content','topic','source')),
  target_hmac char(64) NOT NULL CHECK (target_hmac ~ '^[a-f0-9]{64}$'),
  created_by varchar(80) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_by varchar(80),
  revoked_at timestamptz,
  UNIQUE(scope,rule_kind,target_hmac),
  CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);

CREATE INDEX memory_suppression_rules_active_idx ON memory_suppression_rules(scope,rule_kind,target_hmac) WHERE revoked_at IS NULL;
COMMENT ON TABLE memory_suppression_rules IS 'Owner-authored scoped proposal suppression. Stores a keyed digest of the target and never the prohibited content/category/source value.';

CREATE TABLE sapiens_suppression_key_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  key_fingerprint char(64) NOT NULL CHECK (key_fingerprint ~ '^[a-f0-9]{64}$'),
  initialized_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE sapiens_suppression_key_state IS 'Stores only a SHA-256 fingerprint to detect accidental suppression HMAC key rotation; never stores the key.';
