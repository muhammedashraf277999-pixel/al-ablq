# Troubleshooting Guide

| Symptom | Look at first | Safe action | Call an engineer when |
|---|---|---|---|
| Site down | Operations → Server processes | none from UI; restart the service on the host | processes keep dying |
| Slow | Latency p95, DB connections, "waiting" in DB pool | wait; check `tenant_hot` alert | pool waiting > 0 for minutes |
| Users see "server busy" (503) | Shed count in Operations | wait; it protects the database | persistent |
| Users report an error | ask for the **error ID** → Health → Errors → search | mark RESOLVED after fix | new group growing |
| E-mails not arriving | E-mail queue, failing count | Retry failed e-mails; check SMTP_URL | failing > 3 attempts everywhere |
| Cannot sign in (one user) | Health → Security → locked | Unlock (needs full e-mail) | many accounts locked |
| Many failed sign-ins | Suspicious addresses | Unblock only if legitimate | same address, many accounts |
| Backup old | Operations → backups | run `deploy/backup.sh` | verification fails |

Rule: read, then act with the smallest action, then record it on the incident timeline.
