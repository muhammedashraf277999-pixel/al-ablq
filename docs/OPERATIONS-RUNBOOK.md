# Operations runbook

Everything here was written from what the project contains. Items marked **(not verified here)** need a real server to prove; the development environment has no second host, no Docker daemon and no cloud.

## Environments
| | Command | Notes |
|---|---|---|
| Development | `cd server && npm run dev` (PostgreSQL + Redis locally) | `ALLOW_TENANT_HEADER=true` allowed only outside production |
| Local / single computer | `deploy/run-local.ps1` (Windows) or `run-local.sh` | `docker-compose.local.yml`, one process |
| Staging | copy `deploy/.env.example` to `.env` on a separate host with another `DOMAIN`, same compose file as production | never point staging at production data |
| Production, one server | `deploy/install.sh` | `docker-compose.yml`, `WORKERS=0` |
| Production, scalable | `docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --scale app=3` | **(not verified here)** one host is still a single point of failure |

Secrets live only in `.env` (created by `gen-env.mjs`, never in images). Health: `GET /health`. Upgrade: `deploy/upgrade.ps1` (pull the new package, rebuild, migrate, restart). Rollback: keep the previous release folder; `docker compose up -d` from it. Migrations only add (no destructive changes), so the previous version keeps working with the new schema; restoring a backup is the way back from a bad migration.

## Backups (measured)
`deploy/backup.sh` writes an AES-256 encrypted dump of the whole database (all companies) and the files volume, a checksum, rotates old copies (default 14 days, always the newest 3), optionally sends them off-site (`OFFSITE_CMD`), and **restores the copy into a scratch database to prove it works** (`VERIFY_RESTORE=1`). `deploy/restore.sh <file>` restores into a new database (touches nothing live); `--replace-live` with `I_UNDERSTAND=1` swaps it in and keeps the old database renamed. A damaged or modified file is refused by its checksum; a wrong key or truncated file fails and leaves nothing behind.
Tested here against a real PostgreSQL: dump + encrypt + restore-verify of a 266 KB dump took about one second; tamper and wrong-key cases were rejected. Run it nightly from cron/Task Scheduler; copy `backups/` and `backup.key` off the server (key and backups in different places).
A company's own data can also be downloaded by its owner (Settings > Data) and restored into a company; master nodes keep their own encrypted local copies.

**RPO** (data you can lose) = time since the last backup: 24 h with a nightly job. **RTO** (time to be back) = time to restore the dump + start the app: seconds for small data; it grows with the size of the database, so measure it on your real data with `restore.sh` into a scratch database and time it. Point-in-time recovery needs WAL archiving (pgBackRest or wal-g) which is **not configured**; until then RPO is the backup interval. Ask for it before you hold data you cannot afford to lose for a day.

## Incident procedures
- **App crash / bad deployment:** the primary process restarts a crashed worker; `docker compose ps`, `docker compose logs app --tail 200`; roll back to the previous release folder. Record it in Operations > Incidents.
- **Database down:** `docker compose ps db`; if the volume is intact `docker compose up -d db` and wait for healthy; if not, restore the newest verified backup with `restore.sh --replace-live`. Single-server RTO = restore time; with a replica (not configured) promote it.
- **One company's data damaged or deleted by mistake:** restore the newest backup into a **new** database with `restore.sh`, export that company's rows from it, and import through the owner's backup upload or SQL; do not replace the live database for one company.
- **Server lost:** new host, `install.sh`, put `.env` back (without the same JWT/KEK secrets the data is unreadable: keep `.env` safe), `restore.sh --replace-live` from off-site storage.
- **Network or cloud outage:** companies with a Master Node keep working on the office network through it (Android app and node) and sync when the cloud returns; browser users wait. Nothing is lost that was queued on phones or nodes.
- **Data corruption / ransomware:** isolate the host, do not overwrite backups, restore into a new database from an off-site copy made before the event, verify with the audit-chain check (Studio > a company > verify audit), then switch over. Keep at least one backup copy somewhere the server cannot delete (object storage with object lock).
- **Mobile sync failure:** phones keep the queue encrypted and retry; the server applies each operation id once. Failed operations after retries are shown to the user as rejected; nothing is silently overwritten.

## Monitoring
Studio > Operations (platform owner only) shows, from real measurements: server processes, request rate, latency percentiles, error and shed rates, CPU, memory, event loop, database pool and connections, replication (if configured), queue backlog, busiest companies, failed-sign-in bursts, mobile sessions, master-node backups, incidents and deployments. Centralised logging is **not** included: logs are JSON on each container's stdout (`docker compose logs`); ship them to Loki/ELK/CloudWatch with the Docker logging driver if you need search across hosts.
