# Company Activation Workflow

## Today
`POST /public/tenants` creates the company + owner (pending e-mail verification). Owner verifies e-mail (single-use hashed token), starts a trial (one per identity, `trial_claims`). Licence activation by platform admin or signed licence grant is separate from e-mail verification and from user activation.

## Target workflow (planned)
pending registration → pending email verification → verified → provisioning → (provisioning failed ↺ retry) → active; also suspended / expired / cancelled.
- Provisioning = idempotent job: create tenant database (when per-company DBs are approved), run migrations, seed roles, create owner, record each step; safe to re-run.
- Activation token: random 256-bit, stored hashed, single-use, expiring; never logged.
- E-mail verified ≠ licence active ≠ user active: three separate flags.

Status: statuses partly exist (`tenants.status`); the provisioning job and token-based activation page are **not built** pending the DB-per-company decision.
