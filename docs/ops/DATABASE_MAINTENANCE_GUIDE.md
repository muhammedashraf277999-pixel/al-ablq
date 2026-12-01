# Database Maintenance Guide

- **Backups**: `deploy/backup.sh` (encrypted, rotated, optional restore verification into a scratch DB). Keep the key off the server.
- **Restore**: `deploy/restore.sh` after owner approval; practise on staging monthly.
- **Migrations**: `server/migrations/*.sql`, applied in order on start; each runs once. Follow expand-and-contract.
- **Roles**: `folio_app` (RLS enforced), `folio_platform` (platform tables), `folio_owner` (migrations only).
- **Connections**: `max_connections ≥ WORKERS × (DB_POOL_MAX + 5)`; watch Operations → DB connections / waiting.
- **Slow queries**: Operations → slow transactions (> 1 s). Fix with indexes via a new migration (`CREATE INDEX CONCURRENTLY`).
- **Bloat/vacuum**: autovacuum on; check `pg_stat_user_tables` quarterly.
- **One database per company (the default in production)**: each company has `t_<uuid>`; nothing a company does can touch another's data, and a company at its connection allowance (`TENANT_DB_CONN_LIMIT`) is refused by PostgreSQL itself while the others keep working.
  - *After every release:* `npx tsx server/scripts/migrate-all.ts` (control database first, then every company database; a FAILED line blocks the release; the others are unaffected).
  - *Move an existing company out of the shared database:* take a backup, then `npx tsx server/scripts/move-tenant.ts <company-code>` (company paused for the copy, row counts and audit chain verified, automatic rollback on any failure, old rows kept until you purge them).
  - *Backup / restore one company:* `deploy/backup.sh` backs up every company database separately; `server/scripts/tenant-backup.ts restore --slug <code> --file <backup> [--apply]` restores that company only (into a new database first; `--apply` swaps it in and keeps the old one).
  - *Capacity:* `max_connections` must cover servers x (DB_POOL_MAX + 5) plus the pools of companies active at the same moment (TENANT_DB_POOL_MAX each, idle connections close after 30 s). Put PgBouncer (transaction mode) in front once you have more than a few hundred active companies.
  - Platform-wide jobs (mail, reminders, dashboards) visit company databases with at most one short-lived connection each and bounded concurrency; mail queued by a company wakes the mail worker for that company within seconds, and a full sweep runs once a minute as a safety net.
