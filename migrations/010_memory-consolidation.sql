ALTER TABLE memory_items
  ADD COLUMN source_replay_key char(64),
  ADD COLUMN superseded_by uuid REFERENCES memory_items(id) ON DELETE SET NULL;
ALTER TABLE memory_items ADD CONSTRAINT memory_items_not_self_superseded CHECK (superseded_by IS NULL OR superseded_by <> id);
CREATE UNIQUE INDEX memory_items_source_replay_idx ON memory_items(source_replay_key) WHERE source_replay_key IS NOT NULL;
ALTER TABLE evidence_sources ADD COLUMN source_fingerprint char(64);
CREATE UNIQUE INDEX evidence_sources_fingerprint_idx ON evidence_sources(source_fingerprint) WHERE source_fingerprint IS NOT NULL;

CREATE TABLE memory_conflict_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope varchar(240) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'unresolved' CHECK (status IN ('unresolved','resolved')),
  opened_by varchar(80) NOT NULL,
  opening_note varchar(500) NOT NULL,
  resolution_note varchar(500),
  selected_memory_id uuid REFERENCES memory_items(id) ON DELETE SET NULL,
  selected_valid_from timestamptz,
  selected_valid_until timestamptz,
  resolved_by varchar(80),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((status='unresolved' AND selected_memory_id IS NULL AND resolved_at IS NULL)
      OR (status='resolved' AND resolved_at IS NOT NULL)),
  CHECK (selected_valid_until IS NULL OR (selected_valid_from IS NOT NULL AND selected_valid_until > selected_valid_from))
);
CREATE TABLE memory_conflict_members (
  group_id uuid NOT NULL REFERENCES memory_conflict_groups(id) ON DELETE CASCADE,
  memory_id uuid NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  PRIMARY KEY(group_id,memory_id)
);
CREATE INDEX memory_conflicts_scope_status_idx ON memory_conflict_groups(scope,status,created_at DESC);

CREATE OR REPLACE FUNCTION sapiens_record_memory_revision(target uuid, actor text, reason text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO memory_versions(memory_id,content,changed_by,change_reason,revision,snapshot)
  SELECT m.id,m.content,actor,reason,m.revision,
    jsonb_build_object('id',m.id,'revision',m.revision,'content',m.content,
      'kind',m.kind,'horizon',m.horizon,'topic',m.topic,'confidence',m.confidence,
      'scope',m.scope,'status',m.status,'validFrom',m.valid_from,'validUntil',m.valid_until,
      'supersededBy',m.superseded_by,'reviewDueAt',m.review_due_at,'createdAt',m.created_at,'updatedAt',m.updated_at,
      'sources',coalesce((SELECT jsonb_agg(jsonb_build_object('type',s.source_type,'client',s.client,
        'reference',s.reference,'capturedAt',s.captured_at) ORDER BY s.created_at,s.id)
        FROM memory_sources s WHERE s.memory_id=m.id),'[]'::jsonb),
      'evidenceSources',coalesce((SELECT jsonb_agg(jsonb_build_object('id',es.id,'type',es.source_type,
        'sourceIdentity',es.source_identity,'sourceVersion',es.source_version,'locator',es.locator,
        'excerpt',es.excerpt,'excerptSha256',es.excerpt_sha256,'documentId',es.document_id,
        'documentGeneration',es.document_generation,'documentChunkId',es.document_chunk_id)
        ORDER BY me.linked_at,es.id) FROM memory_evidence me JOIN evidence_sources es ON es.id=me.source_id
        WHERE me.memory_id=m.id),'[]'::jsonb))
  FROM memory_items m WHERE m.id=target;
$$;
