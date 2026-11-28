ALTER TABLE memory_feedback
  DROP CONSTRAINT memory_feedback_memory_id_fkey,
  ADD CONSTRAINT memory_feedback_memory_id_fkey
    FOREIGN KEY (memory_id) REFERENCES memory_items(id) ON DELETE CASCADE;
