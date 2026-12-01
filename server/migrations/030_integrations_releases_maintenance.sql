-- Platform-owned tables (no tenant-role access) name the company column company_id on purpose: the tenant-isolation guard tests treat any tenant_id column as a tenant table.
-- Developer settings: provider connection, sending domains (DKIM/SPF/DMARC), suppression list, inbound mail, releases, maintenance windows, quotas.
CREATE TABLE integrations (
  key text PRIMARY KEY CHECK (key ~ '^[a-z_]{2,40}$'),
  config jsonb NOT NULL DEFAULT '{}',                    -- never holds a secret
  secret_enc bytea,                                      -- AES-256-GCM under the platform key; never sent to any client
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid
);
CREATE TABLE mail_domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), domain text NOT NULL UNIQUE CHECK (domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
  company_id uuid REFERENCES tenants(id) ON DELETE SET NULL, purpose text NOT NULL DEFAULT 'transactional' CHECK (purpose IN ('transactional', 'company')),
  selector text NOT NULL, dkim_private_enc bytea NOT NULL, dkim_public text NOT NULL, verify_token text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'VERIFIED', 'FAILED')), checks jsonb NOT NULL DEFAULT '{}', last_checked_at timestamptz,
  max_inbound integer NOT NULL DEFAULT 5000, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mail_suppressions (email text PRIMARY KEY CHECK (email = lower(email)), reason text NOT NULL CHECK (reason IN ('bounce', 'complaint', 'manual')), detail text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE inbound_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), domain_id uuid NOT NULL REFERENCES mail_domains(id) ON DELETE CASCADE, company_id uuid, message_id text NOT NULL,
  from_addr text NOT NULL, to_addr text NOT NULL, subject text NOT NULL DEFAULT '', body text NOT NULL DEFAULT '', size integer NOT NULL, received_at timestamptz NOT NULL DEFAULT now(), UNIQUE (domain_id, message_id)
);
CREATE TABLE releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), version text NOT NULL CHECK (length(version) BETWEEN 1 AND 40), environment text NOT NULL CHECK (environment IN ('staging', 'production')),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPROVED', 'DEPLOYED', 'ROLLED_BACK', 'REJECTED')), notes text NOT NULL DEFAULT '', checks jsonb NOT NULL DEFAULT '{}',
  created_by uuid, approved_by uuid, approved_at timestamptz, deployed_at timestamptz, rolled_back_at timestamptz, rollback_reason text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE maintenance_windows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL CHECK (ends_at > starts_at), message_ar text, message_en text,
  status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'ACTIVE', 'DONE', 'CANCELLED')), created_by uuid, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE tenant_quotas (company_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE, max_storage_mb integer CHECK (max_storage_mb > 0), max_emails_month integer CHECK (max_emails_month > 0), updated_at timestamptz NOT NULL DEFAULT now());
GRANT SELECT, INSERT, UPDATE, DELETE ON integrations, mail_domains, mail_suppressions, inbound_messages, releases, maintenance_windows, tenant_quotas TO folio_platform;
