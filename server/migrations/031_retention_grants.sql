-- Retention: the platform role may delete OLD, already-finished operational rows (mail that was sent, read notifications, resolved alerts and error groups). Never audit_log or business data.
GRANT DELETE ON email_outbox, notifications, alerts, error_groups TO folio_platform;
CREATE INDEX IF NOT EXISTS email_outbox_sent_idx ON email_outbox (sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS error_events_at_idx ON error_events (at);
