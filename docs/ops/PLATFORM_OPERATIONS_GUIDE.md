# Platform Operations Guide

Who this is for: the platform owner (Studio user). Every screen named here exists in Studio → **Operations** or **Health**.

## What exists today (verified by tests unless marked)
| Area | Where | Notes |
|---|---|---|
| Live measurements | Operations | CPU, memory, event loop, DB connections, latency percentiles, error rate, e-mail queue, disk, backups. Empty box = not measured, never estimated. |
| Alerts (13 rules) | Health → Alerts | One open alert per rule; e-mail to platform admins once; auto-resolve. |
| Error tracking | Health → Errors | Grouped by fingerprint, secrets redacted, an error ID is shown to the user who hit it. |
| Incidents | Health → Incidents | 7 statuses, timeline, root cause / recovery / prevention, post-mortem required before CLOSED. |
| Safe actions | API `/platform/actions/*` | Retry failed e-mails, pause/resume e-mail. Each needs `confirm: true` and is audited. No shell, no raw SQL. |
| Sign-in protection | Health → Security | Configurable limits, locks, suspicious addresses, unlock. |
| Announcements | Health → Announcements | AR/EN, audience, schedule, channels, tracking. |
| Developer integrations | Developer → Integrations | Mail provider, sending domains + DNS check, webhooks, releases, maintenance windows, usage/quotas. |
| Graceful stop | server | SIGTERM → `/health/ready` returns 503 → running requests finish → exit 0 (tested by hand with 2 workers). |

## Not built yet (do not assume)
Blue/green or canary orchestration, automatic execution of deployments, spam/malware scanning, mailbox storage, announcements/alerts across per-company databases, automated company activation workflow (licence activation by Studio or signed grant exists). See the matching guides.

## Daily routine (5 minutes)
1. Operations: any red tile? Server processes ≥ 1, error rate 0 %, e-mail queue not growing.
2. Health → Alerts: nothing open, or each open one acknowledged with an owner.
3. Health → Errors: new groups in the last hour.
4. Operations → backups: newest copy is younger than your policy.

## Rules
- Never change production without a written approval from the owner (you) and a rollback step.
- Prefer the allow-listed actions; anything else goes to an engineer.
- Every action is in the audit log; read it after an incident.
