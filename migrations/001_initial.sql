CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TYPE memory_horizon AS ENUM ('short', 'medium', 'long');
CREATE TYPE memory_kind AS ENUM ('fact', 'preference', 'episode', 'goal', 'procedure', 'hypothesis');
CREATE TYPE memory_status AS ENUM ('proposed', 'confirmed', 'rejected', 'superseded', 'expired');

CREATE TABLE memory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  content text NOT NULL CHECK (length(content) BETWEEN 3 AND 4000),
  kind memory_kind NOT NULL,
  horizon memory_horizon NOT NULL,
  topic varchar(120) NOT NULL,
  confidence real NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  scope varchar(240) NOT NULL DEFAULT 'personal',
  status memory_status NOT NULL DEFAULT 'proposed',
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(topic, '') || ' ' || content)) STORED
);
CREATE INDEX memory_items_search_idx ON memory_items USING gin (search_vector);
CREATE INDEX memory_items_lifecycle_idx ON memory_items (horizon, status, valid_until, created_at DESC);

CREATE TABLE memory_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  memory_id uuid NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  source_type varchar(32) NOT NULL CHECK (source_type IN ('conversation', 'document', 'user_input', 'import')),
  client varchar(80) NOT NULL,
  reference varchar(500),
  captured_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_sources_memory_idx ON memory_sources (memory_id);

CREATE TABLE memory_versions (
  id bigserial PRIMARY KEY,
  memory_id uuid NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  content text NOT NULL,
  changed_by varchar(80) NOT NULL,
  change_reason varchar(240),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memory_audit (
  id bigserial PRIMARY KEY,
  actor_client varchar(80) NOT NULL,
  action varchar(32) NOT NULL,
  memory_id uuid REFERENCES memory_items(id) ON DELETE SET NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_audit_created_idx ON memory_audit (created_at DESC);

CREATE TABLE connector_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client varchar(80) NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  scopes text[] NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE embedding_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider varchar(80) NOT NULL,
  model varchar(160) NOT NULL,
  dimensions integer NOT NULL CHECK (dimensions > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, model, dimensions)
);

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  mime_type varchar(160) NOT NULL,
  content_sha256 char(64) NOT NULL,
  blob_key text NOT NULL,
  scope varchar(240) NOT NULL,
  status varchar(32) NOT NULL DEFAULT 'registered',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scope, content_sha256)
);

CREATE TABLE document_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  text_content text NOT NULL,
  locator jsonb NOT NULL DEFAULT '{}'::jsonb,
  content_sha256 char(64) NOT NULL,
  embedding_profile_id uuid REFERENCES embedding_profiles(id) ON DELETE RESTRICT,
  embedding vector,
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', text_content)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, ordinal, content_sha256)
);
CREATE INDEX document_chunks_search_idx ON document_chunks USING gin (search_vector);
CREATE INDEX document_chunks_document_idx ON document_chunks (document_id, ordinal);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind varchar(40) NOT NULL,
  payload jsonb NOT NULL,
  status varchar(24) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'complete', 'failed', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  last_error_code varchar(80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready_idx ON jobs (available_at, created_at) WHERE status = 'pending';
