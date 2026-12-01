# Deployment and Rollback Guide

Status: **Deployment Center built** (Studio → Developer → Integrations → Releases): create a release per environment, approve with four mandatory checks (tests, verified backup, backward-compatible migrations, rollback plan), production only for a version already DEPLOYED on staging and approved by a second admin when more than one exists, runbook with exact commands, mark deployed, record rollback with reason. It records and gates; it does not execute deployments (no shell access by design). Server starts are also recorded automatically (Operations → deployments).

## Release steps (manual approval at each ✋)
1. Build on a staging copy; run `npx vitest run` and `server/e2e/run.ts`. ✋ owner approves the test report.
2. Take a backup: `deploy/backup.sh` (encrypted, verified restore). ✋
3. Apply migrations that are **backward compatible** (see ZERO_DOWNTIME_DEPLOYMENT.md). Migrations run on start.
4. Roll the new version (see below). Watch Operations for 15 minutes (error rate, p95).
5. Announce if users are affected.

## Rollback
- Code: redeploy the previous image/tarball (`deploy/upgrade.ps1` or your compose tag).
- Data: only expand-phase migrations are allowed in a release, so the old code still works with the new schema. Never roll the database back; restore from backup only for data loss (`deploy/restore.sh`), after approval.
- Decision rule: error rate or p95 clearly worse than before for 5 minutes → roll back first, investigate after.

## Not promised
No zero-downtime guarantee without a measured test; see the other guide.
