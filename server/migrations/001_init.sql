-- Alablaq core schema, release 1 slice 1.
-- Runs as folio_owner. The app connects as folio_app (NOSUPERUSER, NOBYPASSRLS);
-- the super-admin console connects as folio_platform (BYPASSRLS).
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------- helpers ----------
-- UUIDv7: 48-bit unix ms + version 7 + variant 10 + random. Time-ordered primary keys.
CREATE OR REPLACE FUNCTION uuid_generate_v7() RETURNS uuid LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  ts bytea := substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3);
  b  bytea := ts || gen_random_bytes(10);
BEGIN
  b := set_byte(b, 6, (b'0111' || get_byte(b, 6)::bit(4))::bit(8)::int);
  b := set_byte(b, 8, (b'10'   || get_byte(b, 8)::bit(6))::bit(8)::int);
  RETURN encode(b, 'hex')::uuid;
END $$;

-- Tenant context is set per transaction with set_config('app.tenant_id', $1, true).
-- A missing or empty setting yields NULL, so every policy fails closed (zero rows).
CREATE OR REPLACE FUNCTION current_tenant_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION touch_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); NEW.version := OLD.version + 1; RETURN NEW; END $$;

-- ---------- platform tables (not tenant scoped) ----------
CREATE TABLE tenants (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  slug          text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name          text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED')),
  wrapped_dek   bytea NOT NULL,             -- per-tenant data key, wrapped by the platform KEK
  custom_domain text UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscription_plans (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  code             text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_-]{2,40}$'),
  name             text NOT NULL,
  currency         text NOT NULL DEFAULT 'EGP' CHECK (currency ~ '^[A-Z]{3}$'),
  price_3m_minor   bigint NOT NULL CHECK (price_3m_minor  >= 0),
  price_6m_minor   bigint NOT NULL CHECK (price_6m_minor  >= 0),
  price_12m_minor  bigint NOT NULL CHECK (price_12m_minor >= 0),
  max_users        integer NOT NULL CHECK (max_users BETWEEN 1 AND 100000),
  features         jsonb NOT NULL DEFAULT '{}'::jsonb,
  active           boolean NOT NULL DEFAULT true,
  sort_order       integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer NOT NULL DEFAULT 1
);
CREATE TRIGGER plans_touch BEFORE UPDATE ON subscription_plans FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE platform_settings (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);
INSERT INTO platform_settings (key, value) VALUES
  ('trial_days', '0'),                    -- 0 = no free trial (button hidden)
  ('readonly_grace_days', '7'),           -- read-only window after expiry, then locked
  ('reminder_days', '[30,15,3]');

CREATE TABLE platform_admins (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  email           text NOT NULL UNIQUE,
  password_hash   text NOT NULL,
  totp_secret_enc text NOT NULL,           -- 2FA is mandatory for platform admins
  disabled        boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------- tenant scoped tables ----------
CREATE TABLE roles (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  name         text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 60),
  -- {"users":["view","edit"], "audit":["view","export"]}; actions: view, create, edit, delete, export
  permissions  jsonb NOT NULL DEFAULT '{}'::jsonb,
  requires_2fa boolean NOT NULL DEFAULT false,
  is_system    boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  version      integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, name)
);
CREATE INDEX roles_tenant_idx ON roles (tenant_id);
CREATE TRIGGER roles_touch BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  email             text NOT NULL CHECK (email = lower(email) AND char_length(email) <= 254),
  full_name         text NOT NULL CHECK (char_length(full_name) BETWEEN 2 AND 120),
  password_hash     text NOT NULL,
  status            text NOT NULL DEFAULT 'PENDING_APPROVAL'
                    CHECK (status IN ('PENDING_APPROVAL','ACTIVE','SUSPENDED','REJECTED')),
  email_verified_at timestamptz,
  role_id           uuid REFERENCES roles(id),
  is_owner          boolean NOT NULL DEFAULT false,
  phone_enc         text,                   -- AES-256-GCM, per-tenant key
  job_title         text,
  department        text,
  totp_secret_enc   text,
  totp_enabled      boolean NOT NULL DEFAULT false,
  decided_by        uuid REFERENCES users(id),
  decided_at        timestamptz,
  decision_note     text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, email)
);
CREATE INDEX users_tenant_status_idx ON users (tenant_id, status);
CREATE UNIQUE INDEX users_one_owner ON users (tenant_id) WHERE is_owner;
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id   uuid NOT NULL,               -- one family == one login session
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz,
  ip          text,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tenant_idx ON refresh_tokens (tenant_id, user_id);
CREATE INDEX refresh_family_idx ON refresh_tokens (family_id);

CREATE TABLE one_time_tokens (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    text NOT NULL CHECK (purpose IN ('verify_email','reset_password')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ott_tenant_idx ON one_time_tokens (tenant_id, user_id);

CREATE TABLE join_links (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  code_hash  text NOT NULL UNIQUE,
  active     boolean NOT NULL DEFAULT true,
  expires_at timestamptz NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX join_links_tenant_idx ON join_links (tenant_id);

-- Written only by the platform console. The price/limits are copied at purchase time (grandfathered).
CREATE TABLE subscriptions (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  plan_id     uuid REFERENCES subscription_plans(id),
  kind        text NOT NULL CHECK (kind IN ('PAID','TRIAL','MANUAL')),
  plan_name   text NOT NULL,
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  currency    text NOT NULL,
  max_users   integer NOT NULL CHECK (max_users >= 1),
  features    jsonb NOT NULL DEFAULT '{}'::jsonb,
  months      integer NOT NULL CHECK (months BETWEEN 0 AND 36),
  starts_at   timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  status      text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CANCELLED')),
  payment_ref text,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > starts_at)
);
CREATE INDEX subscriptions_tenant_idx ON subscriptions (tenant_id, expires_at DESC);

CREATE TABLE idempotency_keys (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  key           uuid NOT NULL,             -- UUIDv7 generated by the client
  route         text NOT NULL,
  request_hash  text NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- Dev mail transport. Production swaps the Mailer implementation for SMTP.
CREATE TABLE email_outbox (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid,
  to_email   text NOT NULL,
  subject    text NOT NULL,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- immutable, hash-chained audit log ----------
CREATE TABLE audit_log (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid REFERENCES tenants(id),  -- NULL = platform event
  actor_type text NOT NULL CHECK (actor_type IN ('USER','PLATFORM_ADMIN','SYSTEM')),
  actor_id   uuid,
  action     text NOT NULL,
  entity     text,
  entity_id  text,
  before     jsonb,
  after      jsonb,
  ip         text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  prev_hash  bytea,
  hash       bytea NOT NULL DEFAULT '\x'::bytea
);
CREATE INDEX audit_tenant_idx ON audit_log (tenant_id, created_at DESC);

CREATE TABLE audit_chain_heads (tenant_key text PRIMARY KEY, head_hash bytea NOT NULL);

CREATE OR REPLACE FUNCTION audit_row_hash(prev bytea, r audit_log) RETURNS bytea
LANGUAGE sql IMMUTABLE AS $$
  SELECT digest(coalesce(prev, '\x'::bytea) || convert_to(concat_ws('|',
    r.id::text, coalesce(r.tenant_id::text, 'platform'), r.actor_type, coalesce(r.actor_id::text, ''),
    r.action, coalesce(r.entity, ''), coalesce(r.entity_id, ''),
    coalesce(r.before::text, ''), coalesce(r.after::text, ''), coalesce(r.ip, ''),
    to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8'), 'sha256') $$;

CREATE OR REPLACE FUNCTION audit_chain() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE k text := coalesce(NEW.tenant_id::text, 'platform'); prev bytea;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('audit:' || k, 0));
  SELECT head_hash INTO prev FROM audit_chain_heads WHERE tenant_key = k;
  NEW.created_at := clock_timestamp();
  NEW.prev_hash := prev;
  NEW.hash := audit_row_hash(prev, NEW);
  INSERT INTO audit_chain_heads (tenant_key, head_hash) VALUES (k, NEW.hash)
    ON CONFLICT (tenant_key) DO UPDATE SET head_hash = EXCLUDED.head_hash;
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain_trg BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_chain();

CREATE OR REPLACE FUNCTION audit_no_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = '42501'; END $$;
CREATE TRIGGER audit_no_update BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_no_mutation();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_no_mutation();

-- Number of broken rows for one chain (0 = intact). Detects edits, deletions in the middle and a deleted tail.
-- SECURITY INVOKER on purpose: it runs as folio_platform (BYPASSRLS). A definer function would run as the
-- table owner, who is subject to FORCE RLS and could see no rows.
CREATE OR REPLACE FUNCTION audit_verify(p_tenant uuid) RETURNS bigint LANGUAGE sql STABLE
SET search_path = public, pg_temp AS $$
  SELECT (SELECT count(*) FROM audit_log a
          WHERE a.tenant_id IS NOT DISTINCT FROM p_tenant
            AND (a.hash <> audit_row_hash(a.prev_hash, a)
                 OR (a.prev_hash IS NOT NULL AND NOT EXISTS
                     (SELECT 1 FROM audit_log b WHERE b.hash = a.prev_hash
                        AND b.tenant_id IS NOT DISTINCT FROM p_tenant))))
       + (SELECT count(*) FROM audit_chain_heads h
          WHERE h.tenant_key = coalesce(p_tenant::text, 'platform')
            AND NOT EXISTS (SELECT 1 FROM audit_log c WHERE c.hash = h.head_hash)) $$;

-- ---------- row level security ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['roles','users','refresh_tokens','one_time_tokens','join_links',
                           'subscriptions','idempotency_keys','audit_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['roles','users','refresh_tokens','one_time_tokens','join_links','idempotency_keys'] LOOP
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app
      USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
-- Tenants may read their subscription but never write it.
CREATE POLICY tenant_read ON subscriptions FOR SELECT TO folio_app USING (tenant_id = current_tenant_id());
CREATE POLICY tenant_read ON audit_log FOR SELECT TO folio_app USING (tenant_id = current_tenant_id());
CREATE POLICY tenant_append ON audit_log FOR INSERT TO folio_app WITH CHECK (tenant_id = current_tenant_id());

-- verify_join_code runs as its definer (folio_owner), who is subject to FORCE RLS. This policy is the one
-- deliberate exception, read-only and on hashed codes only; no other tenant table has an owner policy.
CREATE POLICY definer_lookup ON join_links FOR SELECT TO folio_owner USING (true);

-- ---------- narrow pre-auth lookups (the only cross-tenant reads the app role has) ----------
CREATE OR REPLACE FUNCTION resolve_tenant(p_slug text) RETURNS TABLE (id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.status FROM tenants t WHERE t.slug = p_slug $$;

CREATE OR REPLACE FUNCTION resolve_tenant_by_domain(p_domain text) RETURNS TABLE (id uuid, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.status FROM tenants t WHERE t.custom_domain = p_domain $$;

CREATE OR REPLACE FUNCTION current_tenant_wrapped_dek() RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.wrapped_dek FROM tenants t WHERE t.id = current_tenant_id() $$;

CREATE OR REPLACE FUNCTION verify_join_code(p_slug text, p_code_hash text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id FROM tenants t JOIN join_links j ON j.tenant_id = t.id
   WHERE t.slug = p_slug AND t.status = 'ACTIVE' AND j.code_hash = p_code_hash
     AND j.active AND j.expires_at > now() $$;

-- ---------- privileges ----------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_tenant(text), resolve_tenant_by_domain(text),
  current_tenant_wrapped_dek(), verify_join_code(text, text), audit_verify(uuid) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO folio_app, folio_platform;

GRANT EXECUTE ON FUNCTION resolve_tenant(text), resolve_tenant_by_domain(text),
  current_tenant_wrapped_dek(), verify_join_code(text, text) TO folio_app;
GRANT EXECUTE ON FUNCTION audit_verify(uuid) TO folio_platform;
GRANT SELECT ON audit_chain_heads TO folio_platform;

GRANT SELECT, INSERT, UPDATE, DELETE ON roles, users, refresh_tokens, one_time_tokens, join_links,
  idempotency_keys TO folio_app;
GRANT SELECT ON subscriptions, subscription_plans, platform_settings TO folio_app;
GRANT SELECT, INSERT ON audit_log TO folio_app;
GRANT INSERT ON email_outbox TO folio_app;

GRANT SELECT, INSERT, UPDATE ON tenants, subscription_plans TO folio_platform;
GRANT SELECT, INSERT, UPDATE ON platform_settings TO folio_platform;
GRANT SELECT ON platform_admins TO folio_platform;
GRANT SELECT, INSERT ON subscriptions, audit_log TO folio_platform;
GRANT SELECT ON users, roles TO folio_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO folio_platform;
GRANT INSERT ON email_outbox TO folio_platform;
GRANT SELECT ON email_outbox TO folio_owner;
