#!/usr/bin/env bash
# Encrypted, verified, rotated backup of the whole database (all companies) and the files volume.
#   Docker (default when a "db" container is running):  ./backup.sh
#   Direct PostgreSQL (no Docker):                      PGHOST=... PGUSER=... PGPASSWORD=... PGDATABASE=folio BACKUP_MODE=direct ./backup.sh
# Settings (environment or ./backup.env):
#   BACKUP_DIR          where copies are written                         (default ./backups)
#   BACKUP_KEY_FILE     file holding the encryption passphrase, mode 600 (REQUIRED; create: openssl rand -base64 48 > backup.key; chmod 600 backup.key)
#   BACKUP_KEEP_DAYS    delete copies older than this, never the newest 3 (default 14)
#   VERIFY_RESTORE      1 = restore the copy into a scratch database and check it (default 1)
#   OFFSITE_CMD         command run with the encrypted file as its argument, e.g. 'rclone copy --immutable' (then add the target) or 'scp -q' wrappers; empty = none
#   FILES_VOLUME        docker volume with uploaded documents (default folio_files); FILES_DIR for direct mode
# Keep backup.key OFF the server too (a backup nobody can decrypt is worthless, and a key next to the backup protects nothing).
set -euo pipefail; cd "$(dirname "$0")"; umask 077
[ -f backup.env ] && set -a && . ./backup.env && set +a
BACKUP_DIR="${BACKUP_DIR:-./backups}"; KEEP="${BACKUP_KEEP_DAYS:-14}"; VERIFY="${VERIFY_RESTORE:-1}"; mkdir -p "$BACKUP_DIR"
KEY="${BACKUP_KEY_FILE:-}"; [ -n "$KEY" ] && [ -s "$KEY" ] || { echo "BACKUP_KEY_FILE must point to a non-empty key file (openssl rand -base64 48 > backup.key; chmod 600 backup.key)"; exit 2; }
MODE="${BACKUP_MODE:-}"; if [ -z "$MODE" ]; then if docker compose ps --status running db >/dev/null 2>&1 && [ -n "$(docker compose ps -q db 2>/dev/null)" ]; then MODE=docker; else MODE=direct; fi; fi
PGDB="${PGDATABASE:-folio}"
pgx() { if [ "$MODE" = docker ]; then docker compose exec -T db "$@"; else "$@"; fi; }          # run a PostgreSQL client tool
sup() { if [ "$MODE" = docker ]; then pgx psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qAt "$@"; else psql -d postgres -v ON_ERROR_STOP=1 -qAt "$@"; fi; }
TS="$(date -u +%Y%m%d-%H%M%S)"; OUT="$BACKUP_DIR/folio-$TS.dump.enc"; T0=$(date +%s)

echo "[$(date -u +%T)] dumping $PGDB ($MODE mode)"
if [ "$MODE" = docker ]; then pgx pg_dump -U postgres -Fc "$PGDB"; else pg_dump -Fc "$PGDB"; fi | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY" -out "$OUT"
SIZE=$(stat -c %s "$OUT"); SHA=$(sha256sum "$OUT" | cut -d' ' -f1); echo "$SHA  $(basename "$OUT")" > "$OUT.sha256"; T1=$(date +%s)
[ "$SIZE" -gt 1000 ] || { echo "backup is suspiciously small ($SIZE bytes): refusing to call it a backup"; rm -f "$OUT" "$OUT.sha256"; exit 3; }

if [ -n "${FILES_DIR:-}" ] && [ -d "${FILES_DIR}" ]; then tar czf - -C "$FILES_DIR" . | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY" -out "$BACKUP_DIR/files-$TS.tgz.enc"; echo "files volume copied"
elif [ "$MODE" = docker ]; then docker run --rm -v "${FILES_VOLUME:-folio_files}:/d:ro" alpine tar czf - -C /d . 2>/dev/null | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY" -out "$BACKUP_DIR/files-$TS.tgz.enc" || echo "note: files volume not copied"; fi

VERIFIED=false; TV=$T1
if [ "$VERIFY" = 1 ]; then   # a backup is only real once it has been restored somewhere
  SCRATCH="folio_verify_${TS//-/_}"; echo "[$(date -u +%T)] verifying: restoring into scratch database $SCRATCH"
  cleanup() { sup -c "DROP DATABASE IF EXISTS $SCRATCH WITH (FORCE)" >/dev/null 2>&1 || true; }; trap cleanup EXIT
  sup -c "CREATE DATABASE $SCRATCH"
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$KEY" -in "$OUT" | { if [ "$MODE" = docker ]; then pgx pg_restore -U postgres -d "$SCRATCH" --no-owner --no-privileges --exit-on-error; else pg_restore -d "$SCRATCH" --no-owner --no-privileges --exit-on-error; fi; }
  n() { if [ "$MODE" = docker ]; then pgx psql -U postgres -d "$1" -qAt -c "$2"; else psql -d "$1" -qAt -c "$2"; fi; }
  LIVE=$(n "$PGDB" "select count(*) from tenants"); COPY=$(n "$SCRATCH" "select count(*) from tenants"); UCOPY=$(n "$SCRATCH" "select count(*) from users"); ACOPY=$(n "$SCRATCH" "select count(*) from audit_log")
  echo "restored copy: $COPY companies, $UCOPY users, $ACOPY audit rows (live now: $LIVE companies)"
  [ "$COPY" -le "$LIVE" ] && [ "$COPY" -ge 0 ] || { echo "VERIFICATION FAILED: the copy has more companies than the live database"; exit 4; }
  VERIFIED=true; TV=$(date +%s); trap - EXIT; cleanup
fi

# One database per company: every company database gets its own encrypted copy, checked by listing it back (pg_restore --list), so ONE company can be restored without touching the others.
TENANT_FILES=""
for DB in $(sup -c "select datname from pg_database where datname ~ '^t_[0-9a-f]{32}\$' order by 1"); do
  TOUT="$BACKUP_DIR/tenant-$DB-$TS.dump.enc"
  if [ "$MODE" = docker ]; then pgx pg_dump -U postgres -Fc "$DB"; else pg_dump -Fc "$DB"; fi | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY" -out "$TOUT"
  TS_SIZE=$(stat -c %s "$TOUT"); [ "$TS_SIZE" -gt 1000 ] || { echo "company database $DB: backup is suspiciously small: refusing"; rm -f "$TOUT"; exit 5; }
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$KEY" -in "$TOUT" | { if [ "$MODE" = docker ]; then pgx pg_restore -l; else pg_restore -l; fi; } >/dev/null || { echo "company database $DB: the copy cannot be read back"; exit 6; }
  sha256sum "$TOUT" | sed "s#$BACKUP_DIR/##" > "$TOUT.sha256"; TENANT_FILES="$TENANT_FILES $TOUT $TOUT.sha256"
done
echo "company databases backed up: $(echo "$TENANT_FILES" | wc -w | awk '{print $1/2}')"

if [ -n "${OFFSITE_CMD:-}" ]; then echo "sending off-site"; for f in "$OUT" "$OUT.sha256" "$BACKUP_DIR"/files-$TS.tgz.enc $TENANT_FILES; do [ -f "$f" ] && $OFFSITE_CMD "$f"; done; fi

# keep the newest 3 whatever their age; delete the rest once they are older than KEEP days
ls -1t "$BACKUP_DIR"/folio-*.dump.enc 2>/dev/null | tail -n +4 | while read -r f; do [ -n "$(find "$f" -mtime +"$KEEP" 2>/dev/null)" ] && { rm -f "$f" "$f.sha256"; echo "removed old copy $(basename "$f")"; }; done
find "$BACKUP_DIR" -name 'files-*.tgz.enc' -mtime +"$KEEP" -delete 2>/dev/null || true
find "$BACKUP_DIR" -name 'tenant-t_*.dump.enc*' -mtime +"$KEEP" -delete 2>/dev/null || true
printf '{"at":"%s","file":"%s","bytes":%s,"sha256":"%s","verified":%s,"dumpSeconds":%s,"verifySeconds":%s}\n' "$(date -u +%FT%TZ)" "$(basename "$OUT")" "$SIZE" "$SHA" "$VERIFIED" "$((T1 - T0))" "$((TV - T1))" > "$BACKUP_DIR/last-backup.json"
echo "[$(date -u +%T)] done: $OUT ($SIZE bytes, verified=$VERIFIED, dump $((T1 - T0)) s)"
