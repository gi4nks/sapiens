ALTER TABLE memory_items
  ADD COLUMN embedding_input_sha256 char(64),
  ADD COLUMN embedding_revision integer,
  ADD COLUMN embedding_model_fingerprint char(64),
  ADD COLUMN embedding_status text NOT NULL DEFAULT 'pending'
    CHECK (embedding_status IN ('pending','ready','failed'));

-- Existing model-name matches cannot establish input/model-weight freshness.
UPDATE memory_items SET embedding = NULL, embedding_profile_id = NULL, embedding_status = 'pending';

ALTER TABLE document_chunks
  ADD COLUMN embedding_input_sha256 char(64),
  ADD COLUMN embedding_generation integer,
  ADD COLUMN embedding_model_fingerprint char(64),
  ADD COLUMN embedding_status text NOT NULL DEFAULT 'pending'
    CHECK (embedding_status IN ('pending','ready','failed'));
UPDATE document_chunks SET embedding = NULL, embedding_profile_id = NULL, embedding_status = 'pending';

CREATE INDEX memory_items_embedding_pending_idx
  ON memory_items(scope,updated_at,id) WHERE embedding_status <> 'ready';
CREATE INDEX document_chunks_embedding_pending_idx
  ON document_chunks(document_id,ordinal) WHERE embedding_status <> 'ready';
