-- Additive revision foundation. Existing content-only history is deliberately
-- not reconstructed from today's metadata: its missing fields remain unknown.
ALTER TABLE memory_items ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0);
ALTER TABLE memory_versions ADD COLUMN revision integer CHECK (revision > 0);
ALTER TABLE memory_versions ADD COLUMN snapshot jsonb CHECK (snapshot IS NULL OR jsonb_typeof(snapshot) = 'object');
CREATE UNIQUE INDEX memory_versions_revision_idx ON memory_versions(memory_id,revision) WHERE revision IS NOT NULL;

CREATE FUNCTION sapiens_record_memory_revision(target uuid, actor text, reason text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory_versions(memory_id,content,changed_by,change_reason,revision,snapshot)
  SELECT m.id,m.content,actor,reason,m.revision,
    jsonb_build_object('id',m.id,'revision',m.revision,'content',m.content,
      'kind',m.kind,'horizon',m.horizon,'topic',m.topic,'confidence',m.confidence,
      'scope',m.scope,'status',m.status,'validFrom',m.valid_from,'validUntil',m.valid_until,
      'createdAt',m.created_at,'updatedAt',m.updated_at,
      'sources',coalesce((SELECT jsonb_agg(jsonb_build_object('type',s.source_type,'client',s.client,
        'reference',s.reference,'capturedAt',s.captured_at) ORDER BY s.created_at,s.id)
        FROM memory_sources s WHERE s.memory_id=m.id),'[]'::jsonb))
  FROM memory_items m WHERE m.id=target;
$$;

-- Record a truthful baseline for each existing memory, preserving old rows.
SELECT sapiens_record_memory_revision(id,'sapiens-migration','revision baseline; earlier metadata unknown') FROM memory_items;
