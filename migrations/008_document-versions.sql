CREATE TABLE document_versions (
  document_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  content_sha256 char(64) NOT NULL,
  scope varchar(240) NOT NULL,
  parser_id varchar(120) NOT NULL DEFAULT 'sapiens-chunker-v1',
  status varchar(24) NOT NULL CHECK (status IN ('available', 'tombstone')),
  created_at timestamptz NOT NULL DEFAULT now(),
  tombstoned_at timestamptz,
  PRIMARY KEY (document_id, generation)
);
CREATE TABLE document_version_chunks (
  document_id uuid NOT NULL,
  generation integer NOT NULL,
  chunk_id uuid NOT NULL,
  ordinal integer NOT NULL,
  text_content text,
  locator jsonb NOT NULL,
  content_sha256 char(64) NOT NULL,
  PRIMARY KEY (document_id, generation, chunk_id),
  FOREIGN KEY (document_id, generation) REFERENCES document_versions(document_id, generation) ON DELETE CASCADE
);
CREATE INDEX document_versions_hash_idx ON document_versions(document_id, content_sha256);
