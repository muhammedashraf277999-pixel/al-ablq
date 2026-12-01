# One database per company: design and status

## Status (v63): every company has its own database; the platform works across them
**Default in production:** a new company gets its own PostgreSQL database `t_<uuid>` (`TENANT_DB_MODE`, unset = per-company in production, shared in development). Companies created earlier stay in the shared database until you move them (`scripts/move-tenant.ts`). Nothing in one company's database can be read or slowed by another company.

### How companies are kept from affecting each other
- **Data**: separate database per company; row-level security stays on inside it as a second lock; a company's session is useless in another company's database (tested).
- **Connections**: a connection cap per database (`TENANT_DB_CONN_LIMIT`, enforced by PostgreSQL itself) and a small pool per company per server process (`TENANT_DB_POOL_MAX`). Tested: a company at its limit is refused by PostgreSQL while other companies keep answering normally.
- **Requests**: per-company in-flight cap and overload protection (earlier versions); one failing or unreachable company database is skipped by every platform-wide job and view, never fatal for the others.
- **Backups/restores** are per company (`scripts/tenant-backup.ts`), so restoring one company touches no other.
- **Migrations** run database by database (`scripts/migrate-all.ts`); a failing one is reported and blocks the release, the others are not affected.

### What is built and tested
- Provisioning on sign-up (create, limit, migrate, register; half-created companies stay invisible and fail closed with `COMPANY_UNAVAILABLE`).
- Routing by registry (cached 10 s); pools per database (LRU of 200 handles, idle connections close after 30 s).
- Platform console across databases: company list, licence centre, subscriptions (create/extend/cancel/seats/features), licence requests, Master Nodes, 2FA reset, support sessions, status, custom domain, audit verification, usage and quotas, operations (queues, sign-in security, devices, per-database size and connections), security dashboard, alerts, announcements (delivery tracking, acknowledgement, retry), licence reminders, mail delivery worker, retention.
- People and lookups that start before a company is known: company switcher (links in the control database, roles read from each company's database), "which company is my e-mail in" (looks in every database, rate-limited), Master Node enrolment codes and node ids (directory in the control database), join links.
- Move tool: shared database to its own database (paused company, row-count comparison per table, audit chain verification, full rollback on failure; the old rows stay in the shared database until you purge them with a superuser).
- The whole existing test suite also runs against per-company mode (`TEST_PER_COMPANY=1 npx vitest run`).

### Operating notes
- The role used for provisioning needs CREATEDB (`ALTER ROLE folio_owner CREATEDB;` on an existing server; new installs get it from `deploy/postgres-init.sh`).
- PostgreSQL `max_connections` must cover: servers x (DB_POOL_MAX + 5) + (companies active at the same moment x pool per company). With hundreds of active companies put PgBouncer (transaction mode) in front.
- Purging a moved company's old rows from the shared database: as a PostgreSQL superuser, `DELETE FROM <table> WHERE tenant_id = '<id>'` for each tenant table (audit_log last, after disabling its append-only trigger), only after you have verified the new database and have a backup.
- Not done: spreading companies over several PostgreSQL servers (`tenants.db_name` already identifies the database; a `db_host` would route to another server), and live (no-pause) moves.

## Original design (reference)


**Today:** one PostgreSQL database for all companies. Isolation is enforced by row-level security (RLS): every tenant table has `tenant_id`, the app role cannot bypass RLS, and 246+ automated tests check it. Measured: 1000 staff of 20 companies at once, no failures.

**Requested:** a separate physical database per company, up to 1000 companies, several database clusters, a central registry, moving a company between clusters, per-company limits.

## Design
- **Control plane** (one small database): `tenants` (id, slug, status, cluster, database name, region, limits, schema version), plans, subscriptions, platform admins, identities (company switching), support grants, trial claims, the node enrolment tables. Everything that must be read before a company is known.
- **Tenant databases** (`t_<uuid>` on a cluster): all business tables of one company: users, roles, clients, projects, time, payments, documents metadata, audit log, outbox. RLS stays in place as a second lock (defence in depth); `tenant_id` columns stay so data can still be exported, moved and tested.
- **Routing:** a request resolves the company from the signed token or the verified host name, looks it up in the registry (cached 10 s, invalidated on move), and takes a connection from that cluster's pool. The client's claimed company is never trusted: the token's company must equal the registry's.
- **Connections:** 1000 databases cannot each hold a pool. Use PgBouncer in transaction mode per cluster, one pooled user per cluster, `SET LOCAL` per transaction; per-company concurrency caps already exist (`TENANT_MAX_INFLIGHT`).
- **Provisioning:** create database from a template (`CREATE DATABASE ... TEMPLATE t_template`), run migrations, create the owner, register. Idempotent and resumable; a half-provisioned company stays `PROVISIONING` and invisible.
- **Migrations:** a runner applies each migration to the control plane and then to every tenant database (batched, N at a time, recorded per database); the app refuses a database whose schema version is behind its code, and rolls forward company by company.
- **Moving a company:** freeze writes (status `MOVING`), `pg_dump` / restore (or logical replication for large ones) to the target cluster, verify row counts and checksums, flip the registry entry, unfreeze, keep the old copy read-only for a retention window.
- **Backups:** per-database logical backups (encrypted, off-site) plus WAL archiving per cluster for point-in-time recovery; restore of one company without touching others.
- **Background jobs, files, caches, notifications:** keyed by company id; the registry decides which cluster a job connects to.
- **Cross-company tests:** every route is exercised with company A's token against company B's identifiers and databases; a test connects as company A's pooled role and proves it cannot read B's database.

## Threat model (short)
Cross-company access through a forged or swapped company id (mitigated: token + registry check); a compromised pooled credential (mitigated: one credential per cluster, no superuser in the app, RLS second lock); a failed migration leaving mixed schemas (mitigated: per-database version gate and roll-forward); a stuck move losing writes (mitigated: write freeze and checksums before the flip); noisy neighbour (mitigated: per-company limits and separate databases).

## Cost and risk (honest)
This is a rewrite of the data layer (`withTenant`, every migration, the jobs and the sign-in lookup) plus new tooling. It is weeks of work, not a configuration change, and the current RLS design already provides logical isolation. Separate databases add real benefits (independent backups and restores, moving a company, hard noisy-neighbour boundaries) and real costs (1000 databases to migrate and monitor, connection pooling, more complex sign-in).

## Plan
1. Control-plane schema and registry + `resolveTenant` through it (single cluster, behaviour unchanged). 2. Tenant-database provisioning and the migration runner. 3. Routing layer and PgBouncer profile; all existing tests run against per-tenant databases. 4. Move tool and per-company backup/restore. 5. Multi-cluster operations, monitoring, load test at 1000 companies on real servers. Needed from the owner before step 1: how many clusters/servers, which cloud or hosting, and whether existing customer data must be migrated in place.
