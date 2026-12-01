-- Migration 015: company finance (income, expenses, recurring items) and payroll. Salary figures are encrypted per company; everything is append-friendly and audited.
CREATE TABLE recurring_items (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  kind             text NOT NULL CHECK (kind IN ('INCOME','EXPENSE')),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  category         text NOT NULL CHECK (char_length(category) BETWEEN 2 AND 60),
  amount_minor     bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency         text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  every            text NOT NULL CHECK (every IN ('MONTHLY','QUARTERLY','YEARLY')),
  start_on         date NOT NULL,
  end_on           date,
  active           boolean NOT NULL DEFAULT true,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (end_on IS NULL OR end_on >= start_on),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE TABLE finance_entries (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  kind           text NOT NULL CHECK (kind IN ('INCOME','EXPENSE')),
  category       text NOT NULL CHECK (char_length(category) BETWEEN 2 AND 60),
  amount_minor   bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  currency       text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  entry_date     date NOT NULL,
  description    text CHECK (description IS NULL OR char_length(description) <= 500),
  project_id     uuid,
  recurring_id   uuid,
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id)   REFERENCES projects (tenant_id, id),
  FOREIGN KEY (tenant_id, recurring_id) REFERENCES recurring_items (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by)   REFERENCES users (tenant_id, id)
);
-- a recurring item produces one entry per due date, even if the generator runs twice or concurrently
CREATE UNIQUE INDEX finance_recurring_once ON finance_entries (tenant_id, recurring_id, entry_date) WHERE recurring_id IS NOT NULL;
CREATE INDEX finance_entries_idx ON finance_entries (tenant_id, entry_date DESC) WHERE deleted_at IS NULL;

CREATE TABLE compensation (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  user_id        uuid NOT NULL,
  effective_from date NOT NULL,
  terms_enc      text NOT NULL,                      -- JSON (type, base/hourly rate, allowances) encrypted with the company key
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id)    REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX compensation_idx ON compensation (tenant_id, user_id, effective_from DESC);
CREATE TABLE payroll_settings (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants(id),
  currency    text NOT NULL DEFAULT 'EGP' CHECK (currency ~ '^[A-Z]{3}$'),
  deductions  jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{ "name": "...", "bp": 1100 }] percentages of gross, set by the company
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE payroll_runs (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  period           text NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  currency         text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status           text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','PAID')),
  total_gross_minor bigint NOT NULL DEFAULT 0 CHECK (total_gross_minor >= 0),
  total_net_minor   bigint NOT NULL DEFAULT 0 CHECK (total_net_minor >= 0),
  created_by       uuid, approved_by uuid,
  created_at       timestamptz NOT NULL DEFAULT now(), approved_at timestamptz, paid_at timestamptz,
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, period),
  FOREIGN KEY (tenant_id, created_by)  REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES users (tenant_id, id)
);
CREATE TABLE payroll_lines (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  run_id      uuid NOT NULL,
  user_id     uuid NOT NULL,
  detail_enc  text NOT NULL,                          -- JSON: basis, hours, allowances, bonus, deductions, gross, net
  UNIQUE (tenant_id, run_id, user_id),
  FOREIGN KEY (tenant_id, run_id)  REFERENCES payroll_runs (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
-- an approved or paid run is history: its lines can no longer change, and only the status may move forward
CREATE OR REPLACE FUNCTION payroll_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  IF TG_TABLE_NAME = 'payroll_lines' THEN
    SELECT status INTO st FROM payroll_runs WHERE id = COALESCE(NEW.run_id, OLD.run_id);
    IF st IS NOT NULL AND st <> 'DRAFT' THEN RAISE EXCEPTION 'payroll lines of an approved run are immutable' USING ERRCODE = '42501'; END IF;
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT' THEN RAISE EXCEPTION 'only a draft payroll run can be deleted' USING ERRCODE = '42501'; END IF; RETURN OLD;
  END IF;
  IF OLD.status <> 'DRAFT' AND (NEW.period, NEW.currency, NEW.total_gross_minor, NEW.total_net_minor) IS DISTINCT FROM (OLD.period, OLD.currency, OLD.total_gross_minor, OLD.total_net_minor) THEN
    RAISE EXCEPTION 'an approved payroll run is immutable' USING ERRCODE = '42501'; END IF;
  IF NOT (NEW.status = OLD.status OR (OLD.status = 'DRAFT' AND NEW.status = 'APPROVED') OR (OLD.status = 'APPROVED' AND NEW.status = 'PAID')) THEN
    RAISE EXCEPTION 'invalid payroll status change % -> %', OLD.status, NEW.status USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payroll_runs_guard BEFORE UPDATE OR DELETE ON payroll_runs FOR EACH ROW EXECUTE FUNCTION payroll_guard();
CREATE TRIGGER payroll_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON payroll_lines FOR EACH ROW EXECUTE FUNCTION payroll_guard();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['recurring_items','finance_entries','compensation','payroll_settings','payroll_runs','payroll_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
REVOKE ALL ON recurring_items, finance_entries, compensation, payroll_settings, payroll_runs, payroll_lines FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON recurring_items, finance_entries, payroll_settings, payroll_runs TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON payroll_lines TO folio_app;
GRANT DELETE ON payroll_runs TO folio_app;                      -- drafts only, by trigger
GRANT SELECT, INSERT ON compensation TO folio_app;              -- history is kept: a raise is a new row
GRANT SELECT ON recurring_items, finance_entries, compensation, payroll_settings, payroll_runs, payroll_lines TO folio_platform;
