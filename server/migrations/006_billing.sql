-- Migration 006: invoices, progress billing, payments, credit notes. All FKs between tenant tables are composite (tenant_id, id).
-- Issued invoices are immutable; numbers are gapless per (tenant, year, prefix); payments are append-only.

CREATE TABLE billing_settings (
  tenant_id             uuid PRIMARY KEY REFERENCES tenants(id),
  receivable_account_id uuid NOT NULL,
  revenue_account_id    uuid NOT NULL,
  tax_account_id        uuid,
  cash_account_id       uuid NOT NULL,
  default_tax_bp        integer NOT NULL DEFAULT 0 CHECK (default_tax_bp BETWEEN 0 AND 10000),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, receivable_account_id) REFERENCES ledger_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, revenue_account_id)    REFERENCES ledger_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, tax_account_id)        REFERENCES ledger_accounts (tenant_id, id),
  FOREIGN KEY (tenant_id, cash_account_id)       REFERENCES ledger_accounts (tenant_id, id)
);

CREATE TABLE invoices (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  kind              text NOT NULL DEFAULT 'STANDARD' CHECK (kind IN ('STANDARD','CREDIT_NOTE')),
  number            text,
  status            text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','ISSUED','PAID','VOID')),
  client_id         uuid NOT NULL,
  project_id        uuid,
  credits_invoice_id uuid,
  currency          text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  issue_date        date,
  due_date          date,
  tax_bp            integer NOT NULL DEFAULT 0 CHECK (tax_bp BETWEEN 0 AND 10000),
  subtotal_minor    bigint NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0 AND subtotal_minor < 1000000000000000),
  tax_minor         bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0 AND tax_minor < 1000000000000000),
  total_minor       bigint NOT NULL DEFAULT 0 CHECK (total_minor >= 0 AND total_minor < 1000000000000000),
  memo              text CHECK (memo IS NULL OR char_length(memo) <= 1000),
  journal_entry_id  uuid,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  issued_at         timestamptz,
  paid_at           timestamptz,
  voided_at         timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  version           integer NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK (total_minor = subtotal_minor + tax_minor),
  CHECK (status = 'DRAFT' OR number IS NOT NULL),
  CHECK ((kind = 'CREDIT_NOTE') = (credits_invoice_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, client_id)          REFERENCES clients (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id)         REFERENCES projects (tenant_id, id),
  FOREIGN KEY (tenant_id, credits_invoice_id) REFERENCES invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id)   REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by)         REFERENCES users (tenant_id, id)
);
CREATE INDEX invoices_tenant_idx ON invoices (tenant_id, status, due_date);
CREATE TRIGGER invoices_touch BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION touch_row();

CREATE TABLE invoice_lines (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  invoice_id     uuid NOT NULL,
  position       integer NOT NULL CHECK (position >= 0),
  description    text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 300),
  quantity_milli bigint NOT NULL CHECK (quantity_milli > 0 AND quantity_milli <= 100000000),   -- 3 decimals: 1500 = 1.5
  unit_minor     bigint NOT NULL CHECK (unit_minor >= 0 AND unit_minor <= 10000000000),
  amount_minor   bigint NOT NULL,
  -- the database re-derives every line amount, so a client (or a bug) can never store a different one
  CHECK (amount_minor = (quantity_milli * unit_minor + 500) / 1000),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX invoice_lines_tenant_idx ON invoice_lines (tenant_id, invoice_id, position);

CREATE TABLE invoice_payments (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  invoice_id       uuid NOT NULL,
  amount_minor     bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor < 1000000000000000),
  paid_on          date NOT NULL,
  method           text NOT NULL CHECK (method IN ('CASH','BANK','CARD','WALLET','OTHER')),
  reference        text CHECK (reference IS NULL OR char_length(reference) <= 120),
  journal_entry_id uuid,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, invoice_id)       REFERENCES invoices (tenant_id, id),
  FOREIGN KEY (tenant_id, journal_entry_id) REFERENCES journal_entries (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by)       REFERENCES users (tenant_id, id)
);
CREATE INDEX invoice_payments_tenant_idx ON invoice_payments (tenant_id, invoice_id);

-- Gapless numbering: the counter row is locked by the issuing transaction, so a rollback gives the number back.
CREATE TABLE invoice_counters (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  year      integer NOT NULL,
  prefix    text NOT NULL,
  last      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, year, prefix)
);

-- Work already put on an invoice cannot be billed twice. Cleared when the draft is deleted or the invoice voided.
ALTER TABLE time_entries ADD COLUMN billed_invoice_id uuid;
ALTER TABLE time_entries ADD FOREIGN KEY (tenant_id, billed_invoice_id) REFERENCES invoices (tenant_id, id);
ALTER TABLE expenses ADD COLUMN billed_invoice_id uuid;
ALTER TABLE expenses ADD FOREIGN KEY (tenant_id, billed_invoice_id) REFERENCES invoices (tenant_id, id);
CREATE INDEX time_entries_billed_idx ON time_entries (tenant_id, billed_invoice_id) WHERE billed_invoice_id IS NOT NULL;
CREATE INDEX expenses_billed_idx ON expenses (tenant_id, billed_invoice_id) WHERE billed_invoice_id IS NOT NULL;

-- ---------- immutability, enforced by the database ----------
CREATE OR REPLACE FUNCTION invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'DRAFT' THEN
    IF NEW.status NOT IN ('DRAFT', 'ISSUED') THEN RAISE EXCEPTION 'a draft can only be issued' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END IF;
  IF (NEW.kind, NEW.number, NEW.client_id, NEW.project_id, NEW.credits_invoice_id, NEW.currency, NEW.issue_date, NEW.due_date, NEW.tax_bp,
      NEW.subtotal_minor, NEW.tax_minor, NEW.total_minor, NEW.memo, NEW.journal_entry_id, NEW.created_by, NEW.issued_at)
     IS DISTINCT FROM
     (OLD.kind, OLD.number, OLD.client_id, OLD.project_id, OLD.credits_invoice_id, OLD.currency, OLD.issue_date, OLD.due_date, OLD.tax_bp,
      OLD.subtotal_minor, OLD.tax_minor, OLD.total_minor, OLD.memo, OLD.journal_entry_id, OLD.created_by, OLD.issued_at) THEN
    RAISE EXCEPTION 'an issued invoice is immutable: issue a credit note or void it' USING ERRCODE = '42501';
  END IF;
  IF NOT (NEW.status = OLD.status OR (OLD.status = 'ISSUED' AND NEW.status IN ('PAID', 'VOID'))) THEN
    RAISE EXCEPTION 'invalid invoice status change % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoices_guard BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_guard();

CREATE OR REPLACE FUNCTION invoice_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'DRAFT' THEN RAISE EXCEPTION 'only drafts can be deleted' USING ERRCODE = '42501'; END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER invoices_no_delete BEFORE DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_no_delete();

CREATE OR REPLACE FUNCTION invoice_lines_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM invoices WHERE id = COALESCE(NEW.invoice_id, OLD.invoice_id);
  IF st IS NOT NULL AND st <> 'DRAFT' THEN RAISE EXCEPTION 'lines of an issued invoice are immutable' USING ERRCODE = '42501'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER invoice_lines_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION invoice_lines_guard();

CREATE TRIGGER invoice_payments_ro BEFORE UPDATE OR DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION ledger_no_mutation();
CREATE TRIGGER invoice_payments_notrunc BEFORE TRUNCATE ON invoice_payments FOR EACH STATEMENT EXECUTE FUNCTION ledger_no_mutation();

-- ---------- row level security and privileges ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['billing_settings','invoices','invoice_lines','invoice_payments','invoice_counters'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app
      USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
REVOKE ALL ON billing_settings, invoices, invoice_lines, invoice_payments, invoice_counters FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON billing_settings, invoice_counters TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON invoices, invoice_lines TO folio_app;     -- DELETE is limited to drafts by trigger
GRANT SELECT, INSERT ON invoice_payments TO folio_app;
GRANT SELECT ON billing_settings, invoices, invoice_lines, invoice_payments, invoice_counters TO folio_platform;
