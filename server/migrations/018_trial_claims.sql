-- Migration 018: one free trial per person. The key is a normalised owner e-mail (plus-tags and Gmail dots removed), so re-registering does not restart a trial.
CREATE TABLE trial_claims (key text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now());
REVOKE ALL ON trial_claims FROM PUBLIC;
GRANT SELECT, INSERT ON trial_claims TO folio_platform;
