DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM memory_items WHERE valid_until IS NOT NULL AND valid_until <= valid_from) THEN
    RAISE EXCEPTION 'invalid_memory_temporal_windows_need_review';
  END IF;
END $$;

ALTER TABLE memory_items
  ADD COLUMN review_due_at timestamptz,
  ADD CONSTRAINT memory_items_validity_window_check
    CHECK (valid_until IS NULL OR valid_until > valid_from);

CREATE TABLE memory_horizon_policies (
  scope text NOT NULL,
  horizon memory_horizon NOT NULL,
  validity_days integer CHECK (validity_days IS NULL OR validity_days BETWEEN 1 AND 36500),
  review_days integer CHECK (review_days IS NULL OR review_days BETWEEN 1 AND 36500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(scope,horizon)
);
CREATE INDEX memory_items_review_due_idx
  ON memory_items(scope,review_due_at,id) WHERE review_due_at IS NOT NULL AND status='confirmed';

CREATE OR REPLACE FUNCTION sapiens_record_memory_revision(target uuid, actor text, reason text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory_versions(memory_id,content,changed_by,change_reason,revision,snapshot)
  SELECT m.id,m.content,actor,reason,m.revision,
    jsonb_build_object('id',m.id,'revision',m.revision,'content',m.content,
      'kind',m.kind,'horizon',m.horizon,'topic',m.topic,'confidence',m.confidence,
      'scope',m.scope,'status',m.status,'validFrom',m.valid_from,'validUntil',m.valid_until,
      'reviewDueAt',m.review_due_at,'createdAt',m.created_at,'updatedAt',m.updated_at,
      'sources',coalesce((SELECT jsonb_agg(jsonb_build_object('type',s.source_type,'client',s.client,
        'reference',s.reference,'capturedAt',s.captured_at) ORDER BY s.created_at,s.id)
        FROM memory_sources s WHERE s.memory_id=m.id),'[]'::jsonb))
  FROM memory_items m WHERE m.id=target;
$$;
