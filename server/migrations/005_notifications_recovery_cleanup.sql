-- Migration 005: licence reminders (30/15/3), 2FA recovery codes, scheduled cleanup helpers.

-- One row per (tenant, expiry date, reminder kind): a scheduler that runs twice (or after a crash) can never send twice.
CREATE TABLE license_notifications (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  expires_on  date NOT NULL,                 -- the expiry this reminder is about (a renewal changes it, so reminders restart)
  kind        text NOT NULL CHECK (kind IN ('REMINDER','EXPIRED','LOCKED')),
  days_before integer NOT NULL DEFAULT 0 CHECK (days_before >= 0),
  sent_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, expires_on, kind, days_before)
);
CREATE INDEX license_notifications_tenant_idx ON license_notifications (tenant_id, expires_on);
ALTER TABLE license_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE license_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON license_notifications FOR SELECT TO folio_app USING (tenant_id = current_tenant_id());
REVOKE ALL ON license_notifications FROM PUBLIC;
GRANT SELECT ON license_notifications TO folio_app;
GRANT SELECT, INSERT ON license_notifications TO folio_platform;   -- written by the scheduler (platform role), read by tenants

-- Single-use 2FA recovery codes. Only a hash is stored; a code works once.
CREATE TABLE recovery_codes (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL,
  user_id    uuid NOT NULL,
  code_hash  text NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code_hash),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX recovery_codes_tenant_idx ON recovery_codes (tenant_id, user_id);
ALTER TABLE recovery_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON recovery_codes TO folio_app
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON recovery_codes FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON recovery_codes TO folio_app;

-- Retention: refresh/one-time tokens and idempotency rows are removed after they can no longer matter.
-- Runs as the platform role (BYPASSRLS) from the scheduler. Audit and ledger rows are never touched.
GRANT DELETE ON refresh_tokens, one_time_tokens, idempotency_keys TO folio_platform;
GRANT SELECT ON refresh_tokens, one_time_tokens TO folio_platform;
GRANT SELECT ON license_notifications TO folio_platform;
GRANT SELECT ON email_outbox TO folio_platform;

-- Support path for a lost authenticator AND lost recovery codes. Column-level: the platform role can clear 2FA and
-- cut sessions, nothing else on users. The identity check happens off-system before an operator uses it.
GRANT UPDATE (totp_enabled, totp_secret_enc) ON users TO folio_platform;
GRANT UPDATE (revoked_at) ON refresh_tokens TO folio_platform;
GRANT SELECT, DELETE ON recovery_codes TO folio_platform;
