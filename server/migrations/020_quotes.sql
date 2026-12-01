-- Migration 020: price quotes (عروض الأسعار): draft, send, accept, then turn an accepted quote into a project with its contract value.
CREATE TABLE quotes (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  number         text NOT NULL,
  status         text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SENT','ACCEPTED','REJECTED')),
  client_id      uuid NOT NULL,
  currency       text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  valid_until    date,
  tax_bp         integer NOT NULL DEFAULT 0 CHECK (tax_bp BETWEEN 0 AND 10000),
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor >= 0 AND subtotal_minor < 1000000000000000),
  tax_minor      bigint NOT NULL CHECK (tax_minor >= 0),
  total_minor    bigint NOT NULL CHECK (total_minor >= 0),
  notes          text CHECK (notes IS NULL OR char_length(notes) <= 2000),
  lines          jsonb NOT NULL,
  project_id     uuid,
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id)
);
CREATE INDEX quotes_client_idx ON quotes (tenant_id, client_id, created_at DESC);
ALTER TABLE quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE quotes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON quotes TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON quotes FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON quotes TO folio_app;
GRANT SELECT ON quotes TO folio_platform;
