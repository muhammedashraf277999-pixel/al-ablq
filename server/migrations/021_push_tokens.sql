-- Migration 021: Android push tokens (Firebase Cloud Messaging). One row per phone; removed when Google says the token is dead or the user signs out.
CREATE TABLE push_tokens (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  user_id      uuid NOT NULL,
  token        text NOT NULL CHECK (char_length(token) BETWEEN 20 AND 4096),
  platform     text NOT NULL DEFAULT 'android' CHECK (platform IN ('android')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (token),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX push_tokens_user_idx ON push_tokens (tenant_id, user_id);
ALTER TABLE push_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON push_tokens TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON push_tokens FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON push_tokens TO folio_app;
GRANT UPDATE (user_id, tenant_id, last_seen_at) ON push_tokens TO folio_app;
GRANT SELECT ON push_tokens TO folio_platform;
