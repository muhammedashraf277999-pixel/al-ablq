-- With one database per company a person's account lives in the COMPANY's database, while the link between a person's accounts in several companies (the "identity") lives in the control database.
-- A foreign key cannot span two databases, so the link to users is kept by the application (link / unlink / account deletion) instead.
DO $$ DECLARE c text; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'identity_members'::regclass AND contype = 'f' AND confrelid = 'users'::regclass LOOP
    EXECUTE format('ALTER TABLE identity_members DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

-- Lookups that happen BEFORE a company is known (a Master Node introduces itself with a code or its id): the control database remembers which company each belongs to,
-- so no request ever has to search every company database.
CREATE TABLE node_directory (node_id uuid PRIMARY KEY, company_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE);
CREATE TABLE node_code_directory (code_hash text PRIMARY KEY, company_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, expires_at timestamptz NOT NULL);
GRANT SELECT, INSERT, DELETE ON node_directory, node_code_directory TO folio_platform;
INSERT INTO node_directory (node_id, company_id) SELECT id, tenant_id FROM master_nodes ON CONFLICT DO NOTHING;
