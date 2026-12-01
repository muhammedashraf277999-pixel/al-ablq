-- Migration 007: real mail delivery state, DB-backed token revocation.

-- Outbox rows now carry delivery state. A worker (platform role) sends them over SMTP, retries with backoff, and
-- overwrites the body once delivered, so one-time links do not sit in the database after use.
ALTER TABLE email_outbox ADD COLUMN sent_at timestamptz, ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN last_error text, ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX email_outbox_pending_idx ON email_outbox (next_attempt_at) WHERE sent_at IS NULL;
GRANT UPDATE (sent_at, attempts, last_error, next_attempt_at, body) ON email_outbox TO folio_platform;

-- Access tokens issued before this instant are rejected, whatever Redis remembers. Set on password reset, suspension, 2FA reset.
ALTER TABLE users ADD COLUMN tokens_valid_after timestamptz;
GRANT UPDATE (tokens_valid_after) ON users TO folio_platform;
