-- Migration 011: tasks and in-app notifications.
CREATE TABLE tasks (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  title       text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 200),
  details     text CHECK (details IS NULL OR char_length(details) <= 2000),
  assignee_id uuid NOT NULL,
  created_by  uuid NOT NULL,
  project_id  uuid,
  due_on      date,
  status      text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','CANCELLED')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, assignee_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by)  REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id)  REFERENCES projects (tenant_id, id)
);
CREATE INDEX tasks_assignee_idx ON tasks (tenant_id, assignee_id, status, due_on);

CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL,
  kind       text NOT NULL CHECK (char_length(kind) <= 40),
  title      text NOT NULL CHECK (char_length(title) <= 200),
  body       text CHECK (body IS NULL OR char_length(body) <= 500),
  link       text CHECK (link IS NULL OR (link ~ '^/[A-Za-z0-9/_-]*$' AND char_length(link) <= 100)),  -- in-app paths only, never external URLs
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX notifications_user_idx ON notifications (tenant_id, user_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tasks','notifications'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
REVOKE ALL ON tasks, notifications FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON tasks, notifications TO folio_app;
GRANT SELECT ON tasks, notifications TO folio_platform;
