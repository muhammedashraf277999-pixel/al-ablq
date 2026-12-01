-- Platform health: error tracking, alerts, incident lifecycle, announcements. Platform tables carry no tenant_id column on purpose (affected_* instead): they are read through the platform role only.

-- ---- errors, grouped by fingerprint so one bug that fails 10,000 times is ONE entry with a counter
CREATE TABLE error_groups (
  fingerprint  text PRIMARY KEY CHECK (char_length(fingerprint) <= 64),
  category     text NOT NULL CHECK (category IN ('server', 'database', 'validation', 'integration', 'auth', 'other')),
  severity     text NOT NULL DEFAULT 'error' CHECK (severity IN ('warning', 'error', 'critical')),
  message      text NOT NULL CHECK (char_length(message) <= 500),
  route        text, service text NOT NULL DEFAULT 'api', version text,
  first_seen   timestamptz NOT NULL DEFAULT now(), last_seen timestamptz NOT NULL DEFAULT now(),
  occurrences  integer NOT NULL DEFAULT 1,
  status       text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'IGNORED'))
);
CREATE INDEX error_groups_seen_idx ON error_groups (last_seen DESC);
CREATE TABLE error_events (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  error_id        text NOT NULL UNIQUE,                    -- shown to the user ("quote this ID to support")
  fingerprint     text NOT NULL REFERENCES error_groups (fingerprint) ON DELETE CASCADE,
  at              timestamptz NOT NULL DEFAULT now(),
  service text NOT NULL, version text, environment text, correlation_id text, affected_company uuid,
  route text, method text, status_code integer, stack text, context jsonb
);
CREATE INDEX error_events_group_idx ON error_events (fingerprint, at DESC); CREATE INDEX error_events_at_idx ON error_events (at);

-- ---- alerts: one open alert per rule (repeats only refresh it), with the first action to take
CREATE TABLE alert_rules (
  key        text PRIMARY KEY, enabled boolean NOT NULL DEFAULT true, severity text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  threshold  numeric NOT NULL, notify_email boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE alerts (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(), rule_key text NOT NULL, severity text NOT NULL, status text NOT NULL DEFAULT 'FIRING' CHECK (status IN ('FIRING', 'ACKNOWLEDGED', 'RESOLVED')),
  title text NOT NULL, detail text, first_action text, evidence jsonb, opened_at timestamptz NOT NULL DEFAULT now(), last_seen timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz, acknowledged_by uuid REFERENCES platform_admins (id), notified_at timestamptz
);
CREATE UNIQUE INDEX alerts_one_open ON alerts (rule_key) WHERE status <> 'RESOLVED';
CREATE INDEX alerts_opened_idx ON alerts (opened_at DESC);
INSERT INTO alert_rules (key, severity, threshold) VALUES
  ('no_instances', 'critical', 1), ('error_rate', 'critical', 5), ('latency_p95', 'warning', 1000), ('cpu', 'warning', 85), ('memory', 'warning', 1500), ('disk_free', 'critical', 10),
  ('db_connections', 'critical', 80), ('db_pool_waiting', 'warning', 1), ('email_backlog', 'warning', 50), ('email_stuck', 'warning', 1), ('failed_logins', 'warning', 100), ('backup_stale', 'critical', 36), ('tenant_hot', 'info', 3000);

-- ---- incident lifecycle (replaces the two-state version from migration 027; existing rows keep their meaning)
ALTER TABLE incidents DROP CONSTRAINT incidents_status_check;
UPDATE incidents SET status = CASE WHEN status = 'RESOLVED' THEN 'RESOLVED' ELSE 'INVESTIGATING' END;
ALTER TABLE incidents ADD CONSTRAINT incidents_status_check CHECK (status IN ('DETECTED', 'INVESTIGATING', 'IDENTIFIED', 'MITIGATING', 'MONITORING', 'RESOLVED', 'CLOSED'));
ALTER TABLE incidents ALTER COLUMN status SET DEFAULT 'INVESTIGATING';
ALTER TABLE incidents ADD COLUMN affected_services text[] NOT NULL DEFAULT '{}', ADD COLUMN affected_companies uuid[] NOT NULL DEFAULT '{}', ADD COLUMN detected_at timestamptz,
  ADD COLUMN owner_id uuid REFERENCES platform_admins (id), ADD COLUMN root_cause text CHECK (root_cause IS NULL OR char_length(root_cause) <= 4000),
  ADD COLUMN recovery_steps text CHECK (recovery_steps IS NULL OR char_length(recovery_steps) <= 4000), ADD COLUMN prevention text CHECK (prevention IS NULL OR char_length(prevention) <= 4000),
  ADD COLUMN alert_id uuid REFERENCES alerts (id);
CREATE TABLE incident_events (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(), incident_id uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE, at timestamptz NOT NULL DEFAULT now(),
  actor uuid REFERENCES platform_admins (id), kind text NOT NULL CHECK (kind IN ('opened', 'status', 'note', 'action', 'closed')), text text NOT NULL CHECK (char_length(text) <= 2000)
);
CREATE INDEX incident_events_idx ON incident_events (incident_id, at);

-- ---- announcements: what the owner writes, who it goes to, when, on which channels, and what happened per recipient
CREATE TABLE announcements (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  kind text NOT NULL CHECK (kind IN ('maintenance', 'update', 'feature', 'security', 'disruption', 'restored', 'policy', 'general')),
  title_ar text, title_en text, body_ar text, body_en text,
  audience jsonb NOT NULL,                                   -- {type: all|owners|tenants|users|roles, tenantIds?, userIds?, roles?}
  channels text[] NOT NULL CHECK (channels <@ ARRAY['in_app', 'email', 'push'] AND cardinality(channels) >= 1),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  scheduled_at timestamptz NOT NULL, tz text NOT NULL DEFAULT 'UTC', event_at timestamptz, expires_at timestamptz,
  require_ack boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('DRAFT', 'SCHEDULED', 'SENDING', 'SENT', 'CANCELLED')),
  created_by uuid REFERENCES platform_admins (id), created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz,
  CHECK (title_ar IS NOT NULL OR title_en IS NOT NULL), CHECK (body_ar IS NOT NULL OR body_en IS NOT NULL)
);
CREATE INDEX announcements_due_idx ON announcements (scheduled_at) WHERE status IN ('SCHEDULED', 'SENDING');
CREATE TABLE announcement_deliveries (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v7(), announcement_id uuid NOT NULL REFERENCES announcements (id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants (id), user_id uuid NOT NULL, channel text NOT NULL CHECK (channel IN ('in_app', 'email', 'push')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'DELIVERED', 'FAILED', 'READ', 'ACKNOWLEDGED')),
  attempts integer NOT NULL DEFAULT 0, last_error text, next_attempt_at timestamptz NOT NULL DEFAULT now(), email_outbox_id uuid, require_ack boolean NOT NULL DEFAULT false,
  sent_at timestamptz, read_at timestamptz, ack_at timestamptz,
  UNIQUE (announcement_id, user_id, channel),                -- the same message never goes twice to the same person on the same channel
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX announcement_deliveries_tenant_idx ON announcement_deliveries (tenant_id, user_id, announcement_id);
CREATE INDEX announcement_deliveries_work_idx ON announcement_deliveries (next_attempt_at) WHERE status = 'PENDING';
ALTER TABLE notifications ADD COLUMN announcement_id uuid;
ALTER TABLE announcement_deliveries ENABLE ROW LEVEL SECURITY; ALTER TABLE announcement_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON announcement_deliveries TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

REVOKE ALL ON error_groups, error_events, alert_rules, alerts, incident_events, announcements, announcement_deliveries FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON error_groups, alerts, alert_rules, announcements TO folio_platform;
GRANT SELECT, INSERT, DELETE ON error_events TO folio_platform; GRANT SELECT, INSERT ON incident_events TO folio_platform;
GRANT SELECT, INSERT, UPDATE, DELETE ON announcement_deliveries TO folio_platform;
GRANT UPDATE ON incidents TO folio_platform;
GRANT SELECT, UPDATE (read_at, status, ack_at) ON announcement_deliveries TO folio_app;     -- a user reads and acknowledges their own delivery (RLS limits it to their company; the route limits it to their own user)
-- (the app role cannot read `announcements`: it holds other companies' audiences; each recipient gets their own copy of the text in `notifications`)
