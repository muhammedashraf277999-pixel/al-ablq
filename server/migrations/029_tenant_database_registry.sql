-- Registry for "one database per company". db_name NULL = the company lives in the shared database (default, unchanged behaviour).
-- A company with db_name set has all its business data in that database; this (control) database keeps only the registry row.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS db_name text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS db_state text NOT NULL DEFAULT 'SHARED' CHECK (db_state IN ('SHARED', 'PROVISIONING', 'PROVISION_FAILED', 'READY', 'MOVING'));
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS db_schema text;
CREATE UNIQUE INDEX IF NOT EXISTS tenants_db_name_key ON tenants (db_name) WHERE db_name IS NOT NULL;
ALTER TABLE tenants ADD CONSTRAINT tenants_db_name_shape CHECK (db_name IS NULL OR db_name ~ '^t_[0-9a-f]{32}$');
GRANT UPDATE (db_name, db_state, db_schema) ON tenants TO folio_platform;
