CREATE TABLE knowledge_packs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pack_kind varchar(16) NOT NULL CHECK (pack_kind IN ('book','project')),
  external_id varchar(160) NOT NULL,
  label varchar(200) NOT NULL,
  memory_scopes text[] NOT NULL CHECK (cardinality(memory_scopes) BETWEEN 1 AND 8),
  document_scopes text[] NOT NULL CHECK (cardinality(document_scopes) BETWEEN 1 AND 8),
  max_context_bytes integer NOT NULL CHECK (max_context_bytes BETWEEN 128 AND 32000),
  memory_limit integer NOT NULL CHECK (memory_limit BETWEEN 1 AND 50),
  document_limit integer NOT NULL CHECK (document_limit BETWEEN 1 AND 20),
  fallback varchar(8) NOT NULL DEFAULT 'none' CHECK (fallback IN ('none','recent')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by varchar(80) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(pack_kind,external_id),
  CHECK (array_position(memory_scopes,'') IS NULL AND array_position(document_scopes,'') IS NULL)
);
CREATE INDEX knowledge_packs_memory_scopes_idx ON knowledge_packs USING gin(memory_scopes);
CREATE INDEX knowledge_packs_document_scopes_idx ON knowledge_packs USING gin(document_scopes);
COMMENT ON TABLE knowledge_packs IS 'Owner-curated project/book context recipes. Stores identifiers, explicit scope lists and budgets, never copied memory or document content.';
