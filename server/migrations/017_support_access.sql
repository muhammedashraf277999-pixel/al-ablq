-- Migration 017: owner-granted, time-limited support access for the developer (Licence Studio).
-- The developer can only enter a company while one of these grants is active; the grant is checked on EVERY request, so revoking is instant.
CREATE TABLE support_grants (
  id         uuid PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  mode       text NOT NULL CHECK (mode IN ('READ','EDIT')),
  expires_at timestamptz NOT NULL,
  granted_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '8 days')
);
CREATE INDEX support_grants_tenant_idx ON support_grants (tenant_id, created_at DESC);
ALTER TABLE support_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON support_grants TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON support_grants FROM PUBLIC;
GRANT SELECT, INSERT ON support_grants TO folio_app;
GRANT UPDATE (revoked_at) ON support_grants TO folio_app;
GRANT SELECT ON support_grants TO folio_platform;
