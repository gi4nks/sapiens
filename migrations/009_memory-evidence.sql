CREATE TABLE evidence_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type varchar(32) NOT NULL CHECK (source_type IN ('conversation','message','decision','document','user_input','import')),
  scope varchar(240) NOT NULL,
  client varchar(80) NOT NULL,
  source_identity varchar(500),
  source_version varchar(240),
  locator jsonb NOT NULL DEFAULT '{}'::jsonb,
  excerpt text CHECK (excerpt IS NULL OR length(excerpt) <= 2000),
  excerpt_sha256 char(64),
  captured_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  document_id uuid,
  document_generation integer,
  document_chunk_id uuid,
  CHECK ((document_id IS NULL AND document_generation IS NULL AND document_chunk_id IS NULL)
      OR (source_type='document' AND document_id IS NOT NULL AND document_generation > 0 AND document_chunk_id IS NOT NULL)),
  FOREIGN KEY (document_id,document_generation) REFERENCES document_versions(document_id,generation) ON DELETE RESTRICT,
  FOREIGN KEY (document_id,document_generation,document_chunk_id) REFERENCES document_version_chunks(document_id,generation,chunk_id) ON DELETE RESTRICT
);
CREATE INDEX evidence_sources_document_idx ON evidence_sources(document_id,document_generation,document_chunk_id) WHERE document_id IS NOT NULL;
CREATE TABLE memory_evidence (
  memory_id uuid NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES evidence_sources(id) ON DELETE RESTRICT,
  linked_by varchar(80) NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(memory_id,source_id)
);
CREATE INDEX memory_evidence_source_idx ON memory_evidence(source_id);
