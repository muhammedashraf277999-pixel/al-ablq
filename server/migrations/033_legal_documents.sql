-- Terms of use, privacy policy and pricing notes, written by the platform owner (Studio), versioned. The newest version of each kind is what every user sees; older versions are kept as history.
CREATE TABLE legal_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL CHECK (kind IN ('terms', 'privacy', 'pricing')), version integer NOT NULL CHECK (version > 0),
  title_ar text, title_en text, body_ar text, body_en text, published_by uuid, published_at timestamptz NOT NULL DEFAULT now(), announcement_id uuid,
  UNIQUE (kind, version)
);
GRANT SELECT, INSERT ON legal_documents TO folio_platform;
GRANT UPDATE (announcement_id) ON legal_documents TO folio_platform;
GRANT SELECT ON legal_documents TO folio_app;
