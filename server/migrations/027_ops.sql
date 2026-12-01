-- Operations Center: deployments (recorded when a server starts) and incidents (recorded by the platform owner). Platform data, not company data.
CREATE TABLE deployments (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  version      text NOT NULL CHECK (char_length(version) <= 60),
  host         text NOT NULL CHECK (char_length(host) <= 120),
  pid          int NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deployments_at_idx ON deployments (started_at DESC);
CREATE TABLE incidents (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  title        text NOT NULL CHECK (char_length(title) BETWEEN 3 AND 200),
  severity     text NOT NULL CHECK (severity IN ('info', 'minor', 'major', 'critical')),
  status       text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED')),
  note         text CHECK (note IS NULL OR char_length(note) <= 2000),
  started_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  created_by   uuid REFERENCES platform_admins(id)
);
CREATE INDEX incidents_at_idx ON incidents (started_at DESC);
REVOKE ALL ON deployments, incidents FROM PUBLIC;
GRANT SELECT, INSERT ON deployments TO folio_platform;
GRANT SELECT, INSERT, UPDATE ON incidents TO folio_platform;
