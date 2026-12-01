#!/usr/bin/env bash
# Restores an encrypted backup made by backup.sh.
#   ./restore.sh backups/folio-YYYYmmdd-HHMMSS.dump.enc                 restore into a NEW database (folio_restore_<time>) to look at it or copy data out. Touches nothing live.
#   ./restore.sh <file> --replace-live                                   replace the live database (stops the app first; needs I_UNDERSTAND=1; the old database is renamed, not deleted)
# Needs BACKUP_KEY_FILE (and BACKUP_MODE=direct plus PG* variables outside Docker).
set -Eeuo pipefail; cd "$(dirname "$0")"; umask 077
[ -f backup.env ] && set -a && . ./backup.env && set +a
FILE="${1:?usage: restore.sh <backup.dump.enc> [--replace-live]}"; LIVE="${2:-}"; KEY="${BACKUP_KEY_FILE:?set BACKUP_KEY_FILE}"; PGDB="${PGDATABASE:-folio}"
MODE="${BACKUP_MODE:-}"; if [ -z "$MODE" ]; then if docker compose ps --status running db >/dev/null 2>&1 && [ -n "$(docker compose ps -q db 2>/dev/null)" ]; then MODE=docker; else MODE=direct; fi; fi
[ -f "$FILE.sha256" ] && { (cd "$(dirname "$FILE")" && sha256sum -c "$(basename "$FILE").sha256") || { echo "the file does not match its checksum: it is damaged or was changed"; exit 3; }; }
sup() { if [ "$MODE" = docker ]; then docker compose exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qAt "$@"; else psql -d postgres -v ON_ERROR_STOP=1 -qAt "$@"; fi; }
restore_into() { openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$KEY" -in "$FILE" | { if [ "$MODE" = docker ]; then docker compose exec -T db pg_restore -U postgres -d "$1" --no-owner --no-privileges --exit-on-error; else pg_restore -d "$1" --no-owner --no-privileges --exit-on-error; fi; }; }
T0=$(date +%s); TS="$(date -u +%Y%m%d_%H%M%S)"
if [ "$LIVE" != "--replace-live" ]; then
  NEW="folio_restore_$TS"; sup -c "CREATE DATABASE $NEW"; trap 'sup -c "DROP DATABASE IF EXISTS $NEW WITH (FORCE)" >/dev/null 2>&1; echo "restore failed (wrong key or damaged file); the new database was removed"' ERR; restore_into "$NEW"; trap - ERR; echo "restored into database $NEW in $(( $(date +%s) - T0 )) s. The live database was not touched."; exit 0
fi
[ "${I_UNDERSTAND:-}" = 1 ] || { echo "This replaces the live database. Set I_UNDERSTAND=1 to continue."; exit 5; }
[ "$MODE" = docker ] && docker compose stop app
sup -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$PGDB' AND pid <> pg_backend_pid()" >/dev/null || true
sup -c "ALTER DATABASE $PGDB RENAME TO ${PGDB}_old_$TS"; sup -c "CREATE DATABASE $PGDB"; restore_into "$PGDB"
[ "$MODE" = docker ] && docker compose start app
echo "live database replaced in $(( $(date +%s) - T0 )) s; the previous one is kept as ${PGDB}_old_$TS (drop it when you are sure)."
