ALTER TABLE memory_audit ADD COLUMN target_id uuid;
UPDATE memory_audit SET target_id = memory_id WHERE target_id IS NULL;
