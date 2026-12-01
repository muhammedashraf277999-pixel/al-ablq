-- Migration 036: passkeys (WebAuthn): sign in with the device's fingerprint / face / Windows Hello PIN instead of typing the password.
-- Only the PUBLIC key is stored. The private key never leaves the person's device.
CREATE TABLE passkeys (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  user_id       uuid NOT NULL,
  credential_id text NOT NULL,
  public_key    bytea NOT NULL,
  counter       bigint NOT NULL DEFAULT 0,
  transports    text[] NOT NULL DEFAULT '{}',
  rp_id         text NOT NULL,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  UNIQUE (tenant_id, credential_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX passkeys_user_idx ON passkeys (tenant_id, user_id);
ALTER TABLE passkeys ENABLE ROW LEVEL SECURITY;
ALTER TABLE passkeys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON passkeys TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON passkeys FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON passkeys TO folio_app;
GRANT UPDATE (counter, last_used_at) ON passkeys TO folio_app;
GRANT SELECT ON passkeys TO folio_platform;
