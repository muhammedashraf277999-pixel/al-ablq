-- Migration 013: company profile + brand settings, logo and avatars (encrypted files), and 24/36-month plan prices.
ALTER TABLE subscription_plans ADD COLUMN price_24m_minor bigint CHECK (price_24m_minor IS NULL OR price_24m_minor >= 0);
ALTER TABLE subscription_plans ADD COLUMN price_36m_minor bigint CHECK (price_36m_minor IS NULL OR price_36m_minor >= 0);

CREATE TABLE tenant_profile (
  tenant_id    uuid PRIMARY KEY REFERENCES tenants(id),
  display_name text CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 2 AND 120),
  vision       text CHECK (vision IS NULL OR char_length(vision) <= 1000),
  goals        text CHECK (goals IS NULL OR char_length(goals) <= 2000),
  settings     jsonb NOT NULL DEFAULT '{}'::jsonb,           -- company-wide defaults: accent, sidebar, digits, language, week start
  logo_mime    text CHECK (logo_mime IN ('image/png','image/jpeg','image/webp')),
  logo_nonce   bytea CHECK (logo_nonce IS NULL OR octet_length(logo_nonce) = 8),
  logo_version integer NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE user_avatars (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id   uuid NOT NULL,
  mime      text NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp')),
  nonce     bytea NOT NULL CHECK (octet_length(nonce) = 8),
  version   integer NOT NULL DEFAULT 1,
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_profile','user_avatars'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
REVOKE ALL ON tenant_profile, user_avatars FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON tenant_profile, user_avatars TO folio_app;
GRANT DELETE ON user_avatars TO folio_app;
GRANT SELECT ON tenant_profile, user_avatars TO folio_platform;
