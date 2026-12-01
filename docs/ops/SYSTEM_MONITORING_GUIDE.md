# System Monitoring Guide

## Data sources (all real)
- `GET /platform/ops` — aggregated from per-process snapshots every 5 s (Redis `ops:<host>:<pid>`), PostgreSQL `pg_stat_*`, `/proc`, the e-mail outbox, node backup records.
- `GET /health/live` — process answers. `GET /health/ready` — database + Redis only (503 while draining). E-mail/push are deliberately **not** in readiness, so a mail outage never removes servers from rotation.

## Alert rules (Health → Alerts → Rules; threshold, severity, on/off, e-mail)
no_instances, error_rate, latency_p95, cpu, memory, disk_free, db_connections, db_pool_waiting, email_backlog, email_stuck, failed_logins, backup_stale, tenant_hot. Evaluated every 30 s by the leader process.

## Reading latency
Histogram buckets (≤ ms): shown as upper bounds because only bucket counts are kept. p95 "≤ 250 ms" means 95 % of requests finished within 250 ms.

## Limits (honest)
- Metrics live in memory/Redis for about one minute; there is no long-term time series yet. For history add Prometheus/Grafana (not included).
- CPU/memory are per process; disk is the volume the app writes to.
- No uptime check from outside your network: use an external monitor on `/health/ready`.
