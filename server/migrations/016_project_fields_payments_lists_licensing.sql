-- Migration 016: richer projects (contract value, phase, specialty, type, manager, progress), editable option lists, contract payment schedule,
-- and what the operator needs to manage licences (cancel/extend, revoke nodes, one machine = one company).
ALTER TABLE projects ADD COLUMN contract_minor bigint NOT NULL DEFAULT 0 CHECK (contract_minor >= 0 AND contract_minor < 1000000000000000);
ALTER TABLE projects ADD COLUMN phase        text CHECK (phase IS NULL OR char_length(phase) <= 60);
ALTER TABLE projects ADD COLUMN specialty    text CHECK (specialty IS NULL OR char_length(specialty) <= 60);
ALTER TABLE projects ADD COLUMN project_type text CHECK (project_type IS NULL OR char_length(project_type) <= 60);
ALTER TABLE projects ADD COLUMN manager_id   uuid;
ALTER TABLE projects ADD COLUMN progress_pct integer NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100);
ALTER TABLE projects ADD FOREIGN KEY (tenant_id, manager_id) REFERENCES users (tenant_id, id);
ALTER TABLE documents ADD COLUMN doc_type text CHECK (doc_type IS NULL OR char_length(doc_type) <= 60);

-- Lists the company edits itself (phases, specialties, types...). Items have stable ids so renaming never breaks existing records.
CREATE TABLE option_lists (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  list_key   text NOT NULL CHECK (list_key IN ('project_phase','project_specialty','project_type','staff_title','document_type','expense_category')),
  items      jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 60),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, list_key)
);

-- The contract's payment schedule: what is due from the client and when, and what has been collected.
CREATE TABLE payment_milestones (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  project_id    uuid NOT NULL,
  title         text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 160),
  seq           integer NOT NULL DEFAULT 1 CHECK (seq BETWEEN 1 AND 500),
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency      text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  due_on        date NOT NULL,
  collected_on  date,
  method        text CHECK (method IS NULL OR method IN ('CASH','BANK','CARD','WALLET','CHEQUE','OTHER')),
  reference     text CHECK (reference IS NULL OR char_length(reference) <= 120),
  note          text CHECK (note IS NULL OR char_length(note) <= 500),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((collected_on IS NULL) = (method IS NULL)),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX payment_milestones_due_idx ON payment_milestones (tenant_id, due_on) WHERE collected_on IS NULL;
CREATE INDEX payment_milestones_project_idx ON payment_milestones (tenant_id, project_id);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['option_lists','payment_milestones'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
REVOKE ALL ON option_lists, payment_milestones FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON option_lists TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_milestones TO folio_app;
GRANT SELECT ON option_lists, payment_milestones TO folio_platform;

-- Operator licence tools: stop or extend a subscription, change its seat limit, revoke any company's node.
GRANT UPDATE (status, expires_at, max_users) ON subscriptions TO folio_platform;
GRANT UPDATE (status, revoked_at) ON master_nodes TO folio_platform;
-- One physical machine can be a Master Node for only one company at a time: a licence cannot be duplicated by enrolling the same computer twice.
DROP INDEX master_nodes_one_per_machine;
CREATE UNIQUE INDEX master_nodes_one_per_machine ON master_nodes (fingerprint_hash) WHERE status <> 'REVOKED';
