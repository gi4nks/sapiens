CREATE TABLE scope_change_counters (
  scope varchar(240) NOT NULL,
  target_kind varchar(16) NOT NULL CHECK (target_kind IN ('memory','document')),
  last_sequence bigint NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  earliest_sequence bigint NOT NULL DEFAULT 1 CHECK (earliest_sequence >= 1),
  PRIMARY KEY(scope,target_kind),
  CHECK (earliest_sequence <= last_sequence + 1)
);

CREATE TABLE scope_change_events (
  scope varchar(240) NOT NULL,
  target_kind varchar(16) NOT NULL CHECK (target_kind IN ('memory','document')),
  sequence bigint NOT NULL CHECK (sequence > 0),
  target_id uuid NOT NULL,
  action varchar(8) NOT NULL CHECK (action IN ('upsert','delete')),
  revision integer NOT NULL CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(scope,target_kind,sequence)
);
CREATE INDEX scope_change_events_retention_idx ON scope_change_events(scope,target_kind,created_at,sequence);

CREATE FUNCTION sapiens_append_scope_change(p_scope text,p_kind text,p_target uuid,p_action text,p_revision integer)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE next_sequence bigint;
BEGIN
  INSERT INTO scope_change_counters(scope,target_kind,last_sequence,earliest_sequence)
  VALUES(p_scope,p_kind,1,1)
  ON CONFLICT(scope,target_kind) DO UPDATE SET last_sequence=scope_change_counters.last_sequence+1
  RETURNING last_sequence INTO next_sequence;
  INSERT INTO scope_change_events(scope,target_kind,sequence,target_id,action,revision)
  VALUES(p_scope,p_kind,next_sequence,p_target,p_action,p_revision);
END;
$$;

CREATE FUNCTION sapiens_memory_change_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM sapiens_append_scope_change(NEW.scope,'memory',NEW.id,'upsert',NEW.revision);
    RETURN NEW;
  ELSIF TG_OP='DELETE' THEN
    PERFORM sapiens_append_scope_change(OLD.scope,'memory',OLD.id,'delete',OLD.revision);
    RETURN OLD;
  END IF;
  IF OLD.scope IS DISTINCT FROM NEW.scope THEN
    PERFORM sapiens_append_scope_change(OLD.scope,'memory',OLD.id,'delete',OLD.revision);
    PERFORM sapiens_append_scope_change(NEW.scope,'memory',NEW.id,'upsert',NEW.revision);
  ELSIF OLD.revision IS DISTINCT FROM NEW.revision OR OLD.content IS DISTINCT FROM NEW.content
     OR OLD.topic IS DISTINCT FROM NEW.topic OR OLD.status IS DISTINCT FROM NEW.status
     OR OLD.valid_from IS DISTINCT FROM NEW.valid_from OR OLD.valid_until IS DISTINCT FROM NEW.valid_until THEN
    PERFORM sapiens_append_scope_change(NEW.scope,'memory',NEW.id,'upsert',NEW.revision);
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION sapiens_document_change_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_revision integer;
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM sapiens_append_scope_change(NEW.scope,'document',NEW.id,'upsert',GREATEST(NEW.generation,1));
    RETURN NEW;
  ELSIF TG_OP='DELETE' THEN
    PERFORM sapiens_append_scope_change(OLD.scope,'document',OLD.id,'delete',GREATEST(OLD.generation,1));
    RETURN OLD;
  END IF;
  IF OLD.scope IS DISTINCT FROM NEW.scope THEN
    PERFORM sapiens_append_scope_change(OLD.scope,'document',OLD.id,'delete',GREATEST(OLD.generation,1));
    PERFORM sapiens_append_scope_change(NEW.scope,'document',NEW.id,'upsert',GREATEST(NEW.generation,1));
  ELSIF OLD.generation IS DISTINCT FROM NEW.generation OR OLD.content_sha256 IS DISTINCT FROM NEW.content_sha256
     OR OLD.status IS DISTINCT FROM NEW.status THEN
    current_revision := GREATEST(NEW.generation,1);
    PERFORM sapiens_append_scope_change(NEW.scope,'document',NEW.id,'upsert',current_revision);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER memory_items_scope_change AFTER INSERT OR UPDATE OR DELETE ON memory_items
FOR EACH ROW EXECUTE FUNCTION sapiens_memory_change_trigger();
CREATE TRIGGER documents_scope_change AFTER INSERT OR UPDATE OR DELETE ON documents
FOR EACH ROW EXECUTE FUNCTION sapiens_document_change_trigger();

-- The feed stores only identifiers, action, revision, scope and time. The
-- sequence is monotonic only inside one scope and resource kind.
