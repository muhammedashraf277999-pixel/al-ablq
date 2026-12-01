-- Migration 019: "remember this device" = a 30-day session and a trusted-device token that skips the 6-digit code on that browser only.
-- A password reset or 2FA reset sets users.tokens_valid_after, which also invalidates every trusted device created before it.
ALTER TABLE refresh_tokens ADD COLUMN remember boolean NOT NULL DEFAULT false;
CREATE TABLE trusted_devices (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  user_id      uuid NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_used_at timestamptz,
  ip           text,
  user_agent   text,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX trusted_devices_user_idx ON trusted_devices (tenant_id, user_id);
ALTER TABLE trusted_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE trusted_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON trusted_devices TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON trusted_devices FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON trusted_devices TO folio_app;
GRANT UPDATE (token_hash, last_used_at, ip) ON trusted_devices TO folio_app;
GRANT SELECT ON trusted_devices TO folio_platform;
