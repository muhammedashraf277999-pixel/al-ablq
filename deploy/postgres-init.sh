#!/bin/bash
# Runs once, on first start of an empty database volume. Creates the three roles with the passwords from .env.
set -euo pipefail
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<SQL
CREATE ROLE folio_owner    LOGIN PASSWORD '${FOLIO_OWNER_PW}'    NOSUPERUSER CREATEDB;   -- CREATEDB: every company gets its own database (existing servers: ALTER ROLE folio_owner CREATEDB;)
CREATE ROLE folio_app      LOGIN PASSWORD '${FOLIO_APP_PW}'      NOSUPERUSER NOBYPASSRLS;
CREATE ROLE folio_platform LOGIN PASSWORD '${FOLIO_PLATFORM_PW}' NOSUPERUSER BYPASSRLS;
GRANT ALL ON DATABASE folio TO folio_owner;
GRANT ALL ON SCHEMA public TO folio_owner;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
SQL
