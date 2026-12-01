-- Migration 014: customers ask to subscribe or renew; the operator approves after seeing the payment. Money never moves through the app.
CREATE TABLE license_requests (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  plan_id       uuid NOT NULL REFERENCES subscription_plans(id),
  months        integer NOT NULL CHECK (months IN (3, 6, 12, 24, 36)),
  price_minor   bigint NOT NULL CHECK (price_minor >= 0),          -- the price quoted when the request was made
  currency      text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  payment_ref   text CHECK (payment_ref IS NULL OR char_length(payment_ref) <= 120),
  note          text CHECK (note IS NULL OR char_length(note) <= 500),
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  requested_by  uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  decision_note text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES users (tenant_id, id)
);
CREATE UNIQUE INDEX license_requests_one_pending ON license_requests (tenant_id) WHERE status = 'PENDING';
CREATE INDEX license_requests_tenant_idx ON license_requests (tenant_id, created_at DESC);
ALTER TABLE license_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE license_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY lr_select ON license_requests FOR SELECT TO folio_app USING (tenant_id = current_tenant_id());
CREATE POLICY lr_insert ON license_requests FOR INSERT TO folio_app WITH CHECK (tenant_id = current_tenant_id() AND status = 'PENDING');
-- a customer may only withdraw their own pending request; approving or rejecting belongs to the operator
CREATE POLICY lr_cancel ON license_requests FOR UPDATE TO folio_app USING (tenant_id = current_tenant_id() AND status = 'PENDING') WITH CHECK (tenant_id = current_tenant_id() AND status = 'CANCELLED');
REVOKE ALL ON license_requests FROM PUBLIC;
GRANT SELECT, INSERT ON license_requests TO folio_app;
GRANT UPDATE (status) ON license_requests TO folio_app;
GRANT SELECT, UPDATE ON license_requests TO folio_platform;
GRANT INSERT ON notifications TO folio_platform;                 -- the operator tells the owner when a request is decided
