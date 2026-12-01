# Cost Management Guide

No prices are invented here. Studio → Developer → Integrations → Usage shows per company: active users, document storage, e-mails this month, database size (per-company databases), quotas (storage MB, e-mails/month; exceeding turns the number red, nothing is blocked automatically) and an estimated cost computed ONLY from the unit prices you enter (server per month, storage per GB, e-mail per 1000). With no prices entered, no cost is shown.
To budget: (1) read your real invoices (VPS, database, e-mail provider, push, backups storage, domain); (2) divide by active companies; (3) watch the growth drivers: database size, document storage, e-mails sent, push volume.
Infrastructure profiles to evaluate (measure before buying): single VPS (current), VPS + managed PostgreSQL, 2 app instances + managed PostgreSQL + Redis. Any paid change needs owner approval.
