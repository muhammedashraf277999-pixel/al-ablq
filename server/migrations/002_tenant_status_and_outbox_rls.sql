-- Migration 001 is frozen. Changes go in new files.

-- Tenant suspension must not depend on Redis alone. Scoped to the current tenant: no arbitrary lookups.
CREATE OR REPLACE FUNCTION current_tenant_status() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.status FROM tenants t WHERE t.id = current_tenant_id() $$;
REVOKE ALL ON FUNCTION current_tenant_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION current_tenant_status() TO folio_app;

-- email_outbox carries tenant_id and holds links with single-use tokens: it gets RLS like every other tenant table.
CREATE INDEX email_outbox_tenant_idx ON email_outbox (tenant_id);
ALTER TABLE email_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_insert ON email_outbox FOR INSERT TO folio_app WITH CHECK (tenant_id = current_tenant_id());
GRANT SELECT ON email_outbox TO folio_platform;
