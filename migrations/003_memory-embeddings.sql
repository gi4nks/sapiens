ALTER TABLE memory_items
  ADD COLUMN IF NOT EXISTS embedding_profile_id uuid REFERENCES embedding_profiles(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS embedding vector;

CREATE INDEX IF NOT EXISTS memory_items_embedding_profile_idx
  ON memory_items (embedding_profile_id)
  WHERE embedding IS NOT NULL;
