CREATE TABLE IF NOT EXISTS canonical_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope varchar(240) NOT NULL DEFAULT 'personal',
  fact_key varchar(120) NOT NULL,
  value_text text NOT NULL CHECK (length(value_text) BETWEEN 1 AND 2000),
  value_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status memory_status NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('proposed', 'confirmed', 'superseded', 'rejected')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  always_include boolean NOT NULL DEFAULT true,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  source_memory_id uuid REFERENCES memory_items(id) ON DELETE SET NULL,
  updated_by varchar(80) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS canonical_facts_active_uidx
  ON canonical_facts (scope, fact_key)
  WHERE status = 'confirmed' AND valid_until IS NULL;

CREATE INDEX IF NOT EXISTS canonical_facts_scope_idx
  ON canonical_facts (scope, always_include, fact_key)
  WHERE status = 'confirmed' AND valid_until IS NULL;
