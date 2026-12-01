-- Migration 004: database-level integrity that app code alone cannot guarantee.

-- (1) A journal entry must have >= 2 lines (and balance) at COMMIT. The earlier trigger only fired on line inserts,
-- so a header with no lines used to commit cleanly.
CREATE OR REPLACE FUNCTION journal_entry_has_lines() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM journal_lines WHERE entry_id = NEW.id;
  IF n < 2 THEN RAISE EXCEPTION 'journal entry % has % line(s): an entry needs at least two', NEW.id, n USING ERRCODE = '23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_entry_needs_lines AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION journal_entry_has_lines();

-- (2) Tenant-safe foreign keys. Postgres checks FKs without applying RLS, so a plain REFERENCES parent(id) lets a row
-- point at ANOTHER tenant's parent. Every FK between two tenant tables becomes (tenant_id, col) -> parent(tenant_id, id).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.conname, c.conrelid::regclass AS child, c.confrelid::regclass AS parent, pc.relname AS parent_rel,
           ca.attname AS child_col, c.confdeltype
    FROM pg_constraint c
    JOIN pg_class pc ON pc.oid = c.confrelid
    JOIN pg_attribute ca ON ca.attrelid = c.conrelid AND ca.attnum = c.conkey[1]
    JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace AND array_length(c.conkey, 1) = 1 AND pa.attname = 'id'
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.conrelid  AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.confrelid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint u WHERE u.conrelid = r.parent AND u.conname = r.parent_rel || '_tenant_id_id_key') THEN
      EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I UNIQUE (tenant_id, id)', r.parent, r.parent_rel || '_tenant_id_id_key');
    END IF;
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.child, r.conname);
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (tenant_id, %I) REFERENCES %s (tenant_id, id) %s',
                   r.child, r.conname, r.child_col, r.parent, CASE r.confdeltype WHEN 'c' THEN 'ON DELETE CASCADE' ELSE '' END);
  END LOOP;
END $$;
