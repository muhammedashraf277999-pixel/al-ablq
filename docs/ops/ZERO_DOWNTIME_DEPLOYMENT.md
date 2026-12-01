# Zero / Minimum Downtime Deployment

## What the code already does
- **Graceful shutdown**: on SIGTERM the instance answers `/health/ready` = 503 for `DRAIN_WAIT_MS` (default 5 s) so the proxy stops sending new requests, then closes (running requests finish, limit `DRAIN_TIMEOUT_MS` 25 s), exits 0. Cluster mode forwards the signal to workers and does not respawn them. Verified manually: 200 → 503 → exit 0, no leftover processes.
- **Stateless processes**: sessions, rate limits, revocations in Redis; data in PostgreSQL → any instance can serve any request.
- **Health endpoints** for a load balancer: live / ready.

## Strategy evaluation
| Strategy | Fit | Cost | Verdict |
|---|---|---|---|
| Rolling (2+ instances behind Caddy/Nginx, restart one at a time) | needs ≥ 2 instances: `deploy/docker-compose.scale.yml` | no extra | **Recommended** |
| Blue/green | needs two full stacks and a switch | double infra during release | later, if needed |
| Canary | needs weighted routing | extra tooling | later |

## Expand-and-contract migrations (mandatory rule)
1. Expand: add nullable columns/tables/indexes (concurrently); old code keeps working.
2. Deploy code that writes both and reads the new.
3. Backfill in batches.
4. Contract (drop old) only in a later release, after the old code is gone and with approval.
Forbidden in one step: rename/drop column in use, add NOT NULL without default, long locks.

## Honest caveat
Zero downtime is only claimed after a test that sends constant traffic during a rolling restart and shows no failed requests. That test has **not** been run yet (needs the multi-instance compose on real hardware). Single-instance deployments will have a short gap.
