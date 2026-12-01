-- Migration 023: one person, several companies. A person keeps a separate account (password, 2FA) in every company; an *identity* ties those accounts
-- together after the person proved each one's credentials, so the signed-in session can switch company without typing everything again.
-- Platform-level tables: only the platform role touches them, and every handler checks that the caller is a member of the identity it asks about.
CREATE TABLE identities (id uuid PRIMARY KEY DEFAULT uuid_generate_v7(), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE identity_members (
  identity_id uuid NOT NULL REFERENCES identities(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL,
  user_id     uuid NOT NULL,
  linked_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE INDEX identity_members_identity_idx ON identity_members (identity_id);
-- Defence in depth: RLS on, no policy for the application role = it can see nothing even if a grant were ever added by mistake; the platform role bypasses RLS.
ALTER TABLE identity_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_members FORCE ROW LEVEL SECURITY;
REVOKE ALL ON identities, identity_members FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON identities, identity_members TO folio_platform;
