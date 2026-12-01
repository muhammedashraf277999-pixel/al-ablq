#!/bin/sh
# Migrations run as the owner role; the serving process only ever gets the restricted roles.
i=0
until node --import tsx scripts/migrate.ts; do
  i=$((i + 1)); [ "$i" -ge 30 ] && { echo "migrations failed after 30 attempts"; exit 1; }
  echo "database not ready or migration failed (attempt $i/30), retrying in 3s"; sleep 3
done
export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-8}"   # password hashing runs on this pool; the default of 4 queues a burst of sign-ins
exec node --import tsx src/server.ts
