# Scaling to 1000+ companies and high availability

What the code does today, what it measured, and what must be built on the infrastructure side (these cannot be delivered as application code).

## One database per company (v63): how platform-wide work scales
Platform views and jobs gather from every company database with `fanOut` (at most 6 databases at a time, one connection each, released 2 s after use); an unreachable company database is skipped and counted, never fatal. Figures gathered from all databases are remembered for 15 s. The mail worker only visits companies that queued mail (hint in Redis) plus a full sweep every minute. Verified: the whole existing test suite also runs against per-company mode (see RELEASE-NOTES v63 for what differs and why).

## In the code (v62)
- **One background leader** chosen by a renewing Redis lock (`leader:jobs`, 20 s): works across containers and servers; a stopped leader hands over at once, a crashed one within ~20 s; if Redis is unreachable a process steps down (never two leaders). Tested.
- **Retention** (every 6 h, batches of 5000, never audit_log or business data): sent e-mail 30 d, dead e-mail 60 d, read notifications 90 d, error events 30 d, resolved error groups 90 d, resolved alerts 180 d, finished announcement deliveries 180 d, inbound mail 180 d. Tested.
- **History**: one sample per minute for 24 h (requests/s, p95, errors, CPU, memory, DB connections, mail backlog) in Redis; chart in Studio → Operations.
- **Per-company storage limit** set in Studio (Usage) now applies to uploads on top of the plan.
- Graceful stop, health endpoints, overload protection, per-company caps, cached access state (earlier versions).

## Measured
See the numbers in RELEASE-NOTES v62 (load run of 1000 companies). Anything not listed there was NOT measured.

## Infrastructure to put in place (owner decisions, paid)
1. **PostgreSQL high availability**: a streaming replica + automatic failover (Patroni, or a managed PostgreSQL with HA) and **WAL archiving for point-in-time recovery**. Without it a database server failure means restoring from the last nightly backup.
2. **Redis**: sessions, rate limits, revocations and the leader lock live here. Use a managed Redis with replica/failover (or Sentinel). While Redis is down nobody can sign in.
3. **Two or more app instances** behind the proxy (`deploy/docker-compose.scale.yml`) so a release or a crash does not drop the site; restart them one by one (each drains).
4. **PgBouncer** (transaction mode) in front of PostgreSQL once the total of `WORKERS × (DB_POOL_MAX + 5)` approaches `max_connections`, and always for per-company databases.
5. **Off-site backups** and a monthly restore drill (see BACKUP_AND_RESTORE_GUIDE).
6. **External monitoring** of `/health/ready` and the public `/status`, plus Prometheus/Grafana or a hosted APM for long-term history (the in-app history is 24 h).
7. **WAF / DDoS protection** in front (e.g. Cloudflare) and a periodic external penetration test.
8. **CI/CD**: build once, run the test suite, push an image, deploy the same image to staging then production (the Deployment Center records approvals; it does not execute).

## Limits to know
- The in-app e-mail sender is ~100 messages per 15 s per process tick; a very large announcement spreads over minutes. For heavy marketing-scale mail use a provider with its own queue and API.
- Per-company databases (`TENANT_DB_MODE=per_company`) still lack the fan-out listed in ARCHITECTURE-DB-PER-TENANT.md; shared mode (row-level security) is the supported production mode.
- audit_log grows for ever by design (tamper-evident chain); plan storage for it or archive by tenant offline.
