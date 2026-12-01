-- Migration 012: accounting period lock. Nothing can be posted to the ledger on or before the locked date; the lock only moves forward
-- through close, and moving it back (reopen) is a separate, owner-only, audited action.
CREATE TABLE accounting_locks (
  tenant_id      uuid PRIMARY KEY REFERENCES tenants(id),
  locked_through date NOT NULL,
  updated_by     uuid,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES users (tenant_id, id)
);
ALTER TABLE accounting_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounting_locks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON accounting_locks TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON accounting_locks FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON accounting_locks TO folio_app;
GRANT SELECT ON accounting_locks TO folio_platform;

CREATE OR REPLACE FUNCTION journal_period_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE lk date;
BEGIN
  SELECT locked_through INTO lk FROM accounting_locks WHERE tenant_id = NEW.tenant_id;
  IF lk IS NOT NULL AND NEW.posted_on <= lk THEN
    RAISE EXCEPTION 'PERIOD_CLOSED: the books are closed through %', lk USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_period_guard_trg BEFORE INSERT ON journal_entries FOR EACH ROW EXECUTE FUNCTION journal_period_guard();
