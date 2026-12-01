-- Migration 009: attendance. Times come from the database clock only; a closed record can never be edited (corrections are new, audited actions).
CREATE TABLE work_sites (
  id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  lat        double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng        double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  radius_m   integer NOT NULL CHECK (radius_m BETWEEN 20 AND 5000),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);

CREATE TABLE attendance_profiles (
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  user_id    uuid NOT NULL,
  mode       text NOT NULL CHECK (mode IN ('OFFICE','SITE','REMOTE')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
CREATE TABLE attendance_profile_sites (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id   uuid NOT NULL,
  site_id   uuid NOT NULL,
  PRIMARY KEY (tenant_id, user_id, site_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES work_sites (tenant_id, id)
);

CREATE TABLE attendance_records (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  user_id       uuid NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('OFFICE','SITE','REMOTE')),
  site_id       uuid,
  clock_in_at   timestamptz NOT NULL DEFAULT now(),
  in_lat        double precision CHECK (in_lat BETWEEN -90 AND 90),
  in_lng        double precision CHECK (in_lng BETWEEN -180 AND 180),
  in_accuracy_m integer CHECK (in_accuracy_m BETWEEN 0 AND 100000),
  in_ip         text,
  clock_out_at  timestamptz,
  out_lat       double precision CHECK (out_lat BETWEEN -90 AND 90),
  out_lng       double precision CHECK (out_lng BETWEEN -180 AND 180),
  out_accuracy_m integer CHECK (out_accuracy_m BETWEEN 0 AND 100000),
  out_ip        text,
  flags         text[] NOT NULL DEFAULT '{}',
  CHECK (clock_out_at IS NULL OR clock_out_at >= clock_in_at),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES work_sites (tenant_id, id)
);
-- A person can have only one open shift, enforced by the database even under concurrent taps.
CREATE UNIQUE INDEX attendance_one_open ON attendance_records (tenant_id, user_id) WHERE clock_out_at IS NULL;
CREATE INDEX attendance_user_idx ON attendance_records (tenant_id, user_id, clock_in_at DESC);
CREATE INDEX attendance_time_idx ON attendance_records (tenant_id, clock_in_at DESC);

CREATE OR REPLACE FUNCTION attendance_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.clock_out_at IS NOT NULL THEN RAISE EXCEPTION 'a closed attendance record is immutable' USING ERRCODE = '42501'; END IF;
  IF (NEW.user_id, NEW.mode, NEW.site_id, NEW.clock_in_at, NEW.in_lat, NEW.in_lng, NEW.in_accuracy_m, NEW.in_ip)
     IS DISTINCT FROM (OLD.user_id, OLD.mode, OLD.site_id, OLD.clock_in_at, OLD.in_lat, OLD.in_lng, OLD.in_accuracy_m, OLD.in_ip) THEN
    RAISE EXCEPTION 'clock-in data is immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER attendance_guard_trg BEFORE UPDATE ON attendance_records FOR EACH ROW EXECUTE FUNCTION attendance_guard();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['work_sites','attendance_profiles','attendance_profile_sites','attendance_records'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$CREATE POLICY tenant_isolation ON %I TO folio_app
      USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())$f$, t);
  END LOOP;
END $$;
REVOKE ALL ON work_sites, attendance_profiles, attendance_profile_sites, attendance_records FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON work_sites, attendance_profiles TO folio_app;
GRANT SELECT, INSERT, DELETE ON attendance_profile_sites TO folio_app;
GRANT SELECT, INSERT, UPDATE ON attendance_records TO folio_app;          -- no DELETE: history is permanent
GRANT SELECT ON work_sites, attendance_profiles, attendance_profile_sites, attendance_records TO folio_platform;
