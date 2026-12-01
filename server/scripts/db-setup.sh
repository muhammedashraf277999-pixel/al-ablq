#!/usr/bin/env bash
# Dev/CI bootstrap: starts PostgreSQL + Redis and creates roles and databases.
# folio_owner runs migrations. folio_app (NOSUPERUSER, NOBYPASSRLS) serves tenant traffic.
# folio_platform serves the super-admin console and may bypass RLS.
set -euo pipefail
# LOCAL DEV / CI ONLY. The passwords below are throwaway. In production create the roles yourself with strong secrets.
[ "${NODE_ENV:-}" = production ] && { echo 'refusing to run in production'; exit 1; }
pg_ctlcluster 16 main start 2>/dev/null || true
for i in $(seq 1 30); do pg_isready -q && break; sleep 1; done
redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes --dir /tmp >/dev/null
PSQL="su postgres -c"
$PSQL "psql -v ON_ERROR_STOP=1 -q" <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='folio_owner') THEN
    CREATE ROLE folio_owner LOGIN PASSWORD 'owner_dev_pw' NOSUPERUSER CREATEDB; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='folio_app') THEN
    CREATE ROLE folio_app LOGIN PASSWORD 'app_dev_pw' NOSUPERUSER NOBYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='folio_platform') THEN
    CREATE ROLE folio_platform LOGIN PASSWORD 'platform_dev_pw' NOSUPERUSER BYPASSRLS; END IF;
END \$\$;
SQL
for DB in "${@:-folio_dev}"; do
  $PSQL "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='$DB'\"" | grep -q 1 || \
    $PSQL "createdb -O folio_owner $DB"
  $PSQL "psql -q -d $DB -c 'CREATE EXTENSION IF NOT EXISTS pgcrypto;'"
done
echo "db ready"
