CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX memory_items_content_trgm_idx
  ON memory_items USING gin (content gin_trgm_ops);

CREATE INDEX document_chunks_text_trgm_idx
  ON document_chunks USING gin (text_content gin_trgm_ops);
