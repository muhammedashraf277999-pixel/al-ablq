-- Migration 008: Master Node registry. A node is a company's own computer holding an encrypted local replica; it only works
-- after the owner approves it, and every request it makes is signed with its own Ed25519 key.

CREATE TABLE node_enrollment_codes (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  code_hash  text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX node_codes_tenant_idx ON node_enrollment_codes (tenant_id, expires_at);

CREATE TABLE master_nodes (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  name             text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  status           text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REVOKED')),
  fingerprint_hash text NOT NULL CHECK (fingerprint_hash ~ '^[0-9a-f]{64}$'),
  public_key       text NOT NULL CHECK (public_key ~ '^[A-Za-z0-9_-]{43}$'),   -- raw Ed25519 public key, base64url
  agent_version    text CHECK (agent_version IS NULL OR char_length(agent_version) <= 40),
  enrolled_at      timestamptz NOT NULL DEFAULT now(),
  approved_by      uuid,
  approved_at      timestamptz,
  last_seen_at     timestamptz,
  revoked_at       timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX master_nodes_tenant_idx ON master_nodes (tenant_id, status);
-- one live registration per physical machine and company
CREATE UNIQUE INDEX master_nodes_one_per_machine ON master_nodes (tenant_id, fingerprint_hash) WHERE status <> 'REVOKED';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['node_enrollment_codes','master_nodes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app
      USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
-- The two pre-authentication lookups below run as their definer (folio_owner, who is subject to FORCE RLS).
-- These are the only owner policies, one per table, used by those functions alone.
CREATE POLICY definer_lookup ON master_nodes FOR SELECT TO folio_owner USING (true);
CREATE POLICY definer_consume ON node_enrollment_codes FOR ALL TO folio_owner USING (true) WITH CHECK (true);

REVOKE ALL ON node_enrollment_codes, master_nodes FROM PUBLIC;
GRANT SELECT, INSERT ON node_enrollment_codes TO folio_app;
GRANT SELECT, INSERT, UPDATE ON master_nodes TO folio_app;
GRANT SELECT ON node_enrollment_codes, master_nodes TO folio_platform;

-- Single use, atomic: two machines racing with the same code cannot both enrol.
CREATE OR REPLACE FUNCTION consume_node_code(p_hash text) RETURNS uuid LANGUAGE sql VOLATILE
SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE node_enrollment_codes SET used_at = now() WHERE code_hash = p_hash AND used_at IS NULL AND expires_at > now() RETURNING tenant_id $$;

CREATE OR REPLACE FUNCTION resolve_node(p_id uuid) RETURNS TABLE (tenant_id uuid, status text, public_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT n.tenant_id, n.status, n.public_key FROM master_nodes n WHERE n.id = p_id $$;

REVOKE ALL ON FUNCTION consume_node_code(text), resolve_node(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION consume_node_code(text), resolve_node(uuid) TO folio_app;
