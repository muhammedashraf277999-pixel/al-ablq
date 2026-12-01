-- Migration 010: documents. File bytes live outside the database, encrypted per file (key derived from the tenant key); only metadata is here.
CREATE TABLE documents (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  project_id  uuid,
  client_id   uuid,
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  mime        text NOT NULL DEFAULT 'application/octet-stream' CHECK (char_length(mime) <= 100),
  status      text NOT NULL DEFAULT 'UPLOADING' CHECK (status IN ('UPLOADING','READY','DELETED')),
  size_bytes  bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256      text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  nonce_base  bytea NOT NULL CHECK (octet_length(nonce_base) = 8),
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects (tenant_id, id),
  FOREIGN KEY (tenant_id, client_id)  REFERENCES clients (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
CREATE INDEX documents_tenant_idx ON documents (tenant_id, status, created_at DESC);
CREATE INDEX documents_project_idx ON documents (tenant_id, project_id) WHERE project_id IS NOT NULL;
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON documents TO folio_app USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
REVOKE ALL ON documents FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON documents TO folio_app;
GRANT SELECT ON documents TO folio_platform;
