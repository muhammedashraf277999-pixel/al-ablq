# Muhandes Manager

Multi-tenant SaaS for project-based service firms. Release 1, slices 1-4: secure core, business core, billing, and the web app (Arabic RTL / English LTR).

## What exists
Tenant isolation (PostgreSQL RLS, forced), auth (Argon2id + pepper, `__Host-` cookies, 15 min JWT, refresh rotation with
reuse detection, TOTP, lockout), employee onboarding (`PENDING_APPROVAL` queue, roles, granular permissions),
dynamic plans and subscriptions (grandfathered prices, seat limits, 7-day read-only window, then lock), super-admin API,
idempotent writes (UUIDv7 keys), per-tenant envelope encryption, immutable hash-chained audit log.

Business core (offline-first): clients, projects (state machine), time entries and expenses (submit/approve with
separation of duties), a double-entry ledger (append-only, balance enforced by the database at commit, reversal
instead of edit). All business writes go through ONE endpoint, `POST /sync` (batch of operations, each idempotent on
a client-generated UUIDv7 `opId`, versioned for conflict detection, authorised per operation); `GET /sync/changes`
is the delta pull (tombstones included).

Billing: invoices built from approved, not-yet-billed project time and expenses (or manual lines), gapless invoice numbers
(per company, year and prefix), ledger posting at issue (receivables / revenue / VAT), partial payments, credit notes (never
above what is still unpaid), void, receivables aging per currency. Issued invoices, their lines and payments are immutable at
the database level; totals are computed on the server and re-checked by the database. Needs a one-time account setup
(one click in the UI).

Web app (`web/`, React + Vite): sign-in with TOTP or recovery code, company registration, email verification, password reset,
employee join form + pending screen, mandatory 2FA enrolment (QR + recovery codes), dashboard, time entry and approvals,
clients and projects, team (join requests, members, invite links), subscription page, appearance settings (theme, accent,
density, language). Served by the API server on the same origin (`API_PREFIX=/api`, `WEB_DIST=web/dist`), strict CSP.
Offline-first (Time and Projects pages): cached records, the cached profile and a queue of pending operations are stored in
IndexedDB, sealed with AES-256-GCM under a non-extractable key; a service worker caches the static app shell only (never API
responses). Pending operations flush automatically when the connection returns (idempotent on their UUIDv7 id); stale edits
surface as conflicts the user resolves ("keep server" / "apply mine on top"); sign-out wipes the device (after a warning when
unsynced changes exist) and a different user signing in on the same device wipes the previous user's data. Other pages
(billing, team, licence) need a connection. Threat model: protects against casual inspection and copied files, not against
script running in the origin (CSP's job) or an attacker controlling the whole browser profile.

## What does NOT exist yet

Web/mobile/desktop UI, landing and pricing pages, Master Node + SQLCipher + LAN sync, offline sync of business data,
invoices and billing by progress, documents/file uploads, reports beyond project summary and trial balance, real SMTP/WhatsApp delivery, payment gateway, e-invoicing (ETA).

## Run
```bash
server/scripts/db-setup.sh folio_dev        # dev roles + databases + Redis (NOT for production)
cp .env.example server/.env                 # fill real values; generate secrets with: openssl rand -base64 48
cd server && npm i && npm run migrate
PLATFORM_ADMIN_EMAIL=you@example.com PLATFORM_ADMIN_PASSWORD='...' npx tsx scripts/seed-platform-admin.ts   # prints TOTP once
npm test                                    # 160 integration tests against real PostgreSQL + Redis
(cd ../web && npm i && npm run build)       # SPA -> web/dist
npx tsx e2e/run.ts                          # real-browser end-to-end run (Chromium); writes server/shots/*.png
npm start                                   # with API_PREFIX=/api and WEB_DIST=../web/dist the server also serves the SPA
```

## Production notes
- Run migrations as `folio_owner`; serve tenants as `folio_app` (NOSUPERUSER, NOBYPASSRLS); `folio_platform` only for the console.
- Put the KEK in a KMS. Set `trustProxy` to your proxy hop count, otherwise rate limits key on the proxy IP.
- Redis holds session/tenant revocation markers: run it with persistence.

## Known gaps and rules for the next slices
- Billing: no advance/deposit invoices, no refunds after full payment, one VAT rate per invoice, no ETA e-invoice submission,
  no PDF/print layout, no invoice numbering format per company, no UI for editing draft lines (API supports it).
- Migrations 001 and 002 are frozen; every schema change is a new numbered file. `test/rls.test.ts` fails if a new table with
  `tenant_id` lacks forced RLS or a tenant-leading index, or if a table without `tenant_id` is not on its allow-list.
- Refresh is single-use with theft detection: two parallel refreshes kill the session. The web client refreshes single-flight
  across tabs (navigator.locks); any other client must do the same.
- Mail: set `SMTP_URL` (and `MAIL_FROM`) to deliver for real. A worker sends `email_outbox` rows every 5 s with retries
  (1, 2, 4... minutes, 8 attempts) and overwrites each body once delivered. Without `SMTP_URL`, mail only accumulates in the table.
  There is no bounce/complaint handling, no WhatsApp channel, and no HTML templates.
- Custom domains are set by the platform operator after verifying ownership out of band (no automatic DNS proof, no automatic
  TLS certificate issuing: terminate TLS in your reverse proxy).
- Lockout is per (account, address) with a 30-failures/hour account-wide ceiling (15 min lock): a determined distributed attacker
  can still lock an account for 15 minutes. No CAPTCHA yet.
- Session cut-offs (password reset, suspension, 2FA reset) are stored in the database; logging out a single session still relies on
  Redis for the access token's remaining <= 15 minutes (the refresh token is revoked in the database immediately).
- No 2FA recovery for platform admins; no breached-password check; no MX/disposable-email check on addresses.
- `/sync/changes` pages with a (updated_at, id) cursor; clients must dedupe by id+version (the cursor deliberately lags by 60 s).
- A client id that collides with another company's id answers ID_TAKEN (1 bit of cross-tenant existence for a UUID the caller already knows).
- Ledger has no accounting periods/closing yet.
- Built since: Master Node (cloud side + `node/` agent with SQLCipher replica + Windows installer in `installer/`), attendance with
  geofencing (browser GPS can be spoofed; mitigations are accuracy cap, impossible-travel flag, server time, audit), documents
  (per-file encrypted, no per-file cap, plan quota `features.storageGb`, default 5 GB), tasks + notification centre, pricing/terms/privacy pages
  (terms and privacy are DRAFTS needing legal review), Docker bundles in `deploy/`.
- Uploaded files: incomplete uploads leave a DELETED row and no file; there is no virus scan and no malware sandbox.
- Not built: the web client talking to the LAN node (LAN mode), mobile/desktop apps, offline in billing/team/attendance/documents pages,
  WhatsApp, payment gateway, ETA e-invoicing, accounting periods, installer signing (needs your certificate), TPM/DPAPI sealing of the node key.


## Documentation index
- `docs/RELEASE-NOTES.md`: what each release contains and what is verified.
- `docs/LAUNCH-CHECKLIST.md`: go-live steps for the cloud service.
- `docs/DEPLOYMENT.md`: deployment, Developer Studio, support access, licence integrity, Android API.
- `android/README.md`, `android/PLAY-CHECKLIST.md`, `android/push/README.md`: the Android app, Google Play release, push notifications.
- Tests: `cd server && npx vitest run` (real Postgres + Redis) and `npx tsx e2e/run.ts` (full browser scenario). `test/redteam.test.ts` is the attack-and-fix suite (tenant isolation and employee limits on the newest features).
