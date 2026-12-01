## v56
- Phone layout: company and account on one line, the tools in one scrollable row below (were three wrapped rows); help hidden on phones. Page spacing between headers, tab rows and cards unified. e2e (four sizes, Arabic and English) still passes.

## v55
- Operations Center (Studio > Operations, platform owner only): server processes (version, uptime, CPU, memory, event loop, in-flight, database pool, Redis latency), request rate, latency percentiles and distribution, error and shed rates, database size and connections, replication (when configured), email queue, companies and the busiest ones, failed-sign-in bursts, mobile sessions, master-node backups, slowest transactions, incidents (record and resolve) and deployment history. Each process publishes its own measurements to Redis every 5 s; nothing is simulated. Migration 027.
- Backups: `deploy/backup.sh` rewritten (AES-256, checksum, rotation, optional off-site hook, restore-verified) and `deploy/restore.sh` (new database or replace live, keeps the old one). Runbook: `docs/OPERATIONS-RUNBOOK.md`.
- Scalable profile `docker-compose.scale.yml` + `Caddyfile.scale` (not verified without Docker). CI audit job. Studio always renders left-to-right in English.

## v54
- Design system layer (`web/src/design.css`, see `docs/DESIGN-SYSTEM.md`): tokens for spacing, radius, type, motion, elevation and focus; refined buttons, fields, cards, tables, tabs, top bar, menus, dialogs, toasts and dashboard hero; responsive rules for phone, tablet, laptop and wide screens; reduced-motion and motion-off respected.
- e2e now opens the dashboard, projects, settings and finance at 390 / 820 / 1280 / 1920 px in Arabic and English and fails on any sideways overflow (it found and fixed four real overflow causes).
- Fix: the cached sign-in state could show a user an old access state right after their own change (for example "no permission" for up to 3 seconds after enabling 2FA). A per-company access epoch in Redis, bumped when a change is committed (and by platform changes), makes every process re-read at once.
- Docs: `ARCHITECTURE-DB-PER-TENANT.md` (design for one database per company, not built yet) and `ENTERPRISE-ROADMAP.md` (what is done, designed, not started).

## v53
- Speed: each request used to read the user's role, status, company status and licence in a database transaction of its own before doing its work. That read is now shared for `GUARD_CACHE_MS` (default 3000 ms) per user and process, and the four calls a page makes at once share one read. Database round trips per request: tasks 10 -> 4, /auth/me 11 -> 5, dashboard 20 -> 14. Cost: a role, status or licence change reaches a user's open session up to 3 s later; revoked sessions and suspended companies are still cut off at once (Redis). Set `GUARD_CACHE_MS=0` to switch it off. The company address (subdomain / custom domain) lookup uses the same cache.
- Overload protection: past `MAX_INFLIGHT` (800) requests being worked on in one process, new ones get `503 SERVER_BUSY` + `Retry-After: 1` at once instead of queueing; one company may hold at most `TENANT_MAX_INFLIGHT` (300), then it gets `429 TENANT_BUSY` while other companies are unaffected. The health check is exempt. A request that cannot get a database connection within 10 s fails instead of hanging.
- `scripts/profile.ts` shows database and Redis round trips per request.

## v52
- Multi-process server: `WORKERS` (cloud compose default 0 = one process per CPU core, up to 8; local compose default 1). The primary restarts a process that dies; only one process runs the background jobs. `DB_POOL_MAX` (default 20 per process). PostgreSQL now allows 400 connections and the password-hashing thread pool is 8.
- `loadtest.ts` takes a company count and `BASE_URL`: `npx tsx scripts/loadtest.ts 1000 20`.

## v51
- Capacity: new `LOGIN_RATE_MAX` (default 240/min per IP for staff sign-in and token refresh) and `RATE_MAX` (default 6000/min per IP for everything else). Before, 100 people behind one office address could only sign in 10 per minute and were blocked after 1200 requests a minute in total. Developer Studio sign-in keeps the strict `AUTH_RATE_MAX` (10). Password guessing is still stopped per account by the lockout.
- `server/scripts/loadtest.ts`: load test (`npx tsx scripts/loadtest.ts 100`).

## v50
- Android sign-in: no server address field. Scan the connection code, or import it from a file on the phone (an image of the QR code or a text file with the muhandes:// link); the address is shown as plain text and kept. The 6-digit code field appears only when the server asks for it. (Long-press the logo to type an address by hand.)
- Website Settings > Security > Connect the phone app: save the QR as an image or copy the link, so it can be sent to a phone and imported from its files.

## v49
- Local backups on every Master Node: once a day the node saves an encrypted copy of its replica (including operations not yet sent to the cloud) to `backups\` next to its data, deletes copies older than the retention, and reports the newest to the cloud. Retention (off, 7, 14, 30, 60, 90, 180, 365 days) is chosen by the owner when the node is added (Master Nodes page) and can be changed any time there or in Settings > Data; the node applies it within minutes. Migration 026.
- Node commands: `folio-node backups` lists copies, `folio-node restore <file>` puts one back (stop the service first; the replaced file is kept as `replica.db.before-restore`). Revoking a node destroys its backups with the replica.
- The backup is encrypted with the node's own key, which lives in the same data folder: it protects against corruption and mistakes, not against losing the whole PC (the cloud still holds the company data).

## v47
- Android: app PIN (4 or 6 digits, hashed inside the Keystore; slows down after 3 wrong tries; 8 wrong tries sign out), fingerprint button, offered after the first sign-in.
- Android: the 6-digit 2FA code is asked once. The server returns a rotating trusted-device token to the app (`deviceToken` in the mobile login), which the app keeps in the Keystore.
- Android: works when the server is down: last data is shown, time entries and task completions are queued encrypted on the phone and sent (once, by operation id) when the server is back. Clock in/out still needs the server.
- Android: animated logo splash, logo watermark behind every screen, animated tab transitions and staggered cards, new launcher icon.
- Office network mode: the Master Node now serves HTTPS with its own self-signed certificate and tells the cloud its address and the certificate hash (`POST /node/lan`, migration 025). The Android app learns both from the cloud (`GET /lan/nodes`), keeps an 8-hour pass (`/auth/lan-grant`) and, when the cloud is unreachable, switches to the node: it pins that exact certificate, sends time entries to it (the node forwards them to the cloud once) and reads projects and colleagues' entries. The node now filters what it serves by the user's permissions (own time/expenses only, no budgets without the money permission) and checks that the pass was issued for this node.
- Limits: the node must be reachable by IP on the same network (if its address changes while the cloud is down the phone cannot find it); the pass lasts 8 hours; clock in/out, task completion and finance need the cloud. Not tested on real hardware.

## v46
- Settings > Security > "Connect the phone app": a QR code with the site address and company code. The Android app has a "Scan QR code" button that fills the sign-in form (it never carries a password or session).
- Android: server address field on the sign-in screen, faster start-up, release-like test build, QR scanning (Google code scanner).

## v45
- Renamed to **Muhandes Manager / مهندس مانجر** across the product (UI, mail, TOTP issuer, installer text, docs). Internal identifiers (database roles, env names, Android package) are unchanged so upgrades keep working.
- New logo: a pointed arch in alternating ivory and gold courses (ablaq masonry), inline in the app so it never fails to load.
- Removed step-back (undo) button and Ctrl+Z.
- Animated welcome tour (progress bar, sliding steps, dots).
- Settings > Data: owner can erase chosen data sets (tasks, manual finance entries, notifications) after re-entering the password; audited (`POST /data/erase`, migration 024).
- Company name with "Switch company" beneath it sits on the left of the top bar.
- Login side panel rewritten with product facts and security badges.
- v44: completed tasks stay visible (dashboard and Android).

# Muhandes Manager server: release v35 (final candidate)

## Deploy
- **Your PC (Docker Desktop):** `deploy\run-local.ps1` (first time) or `deploy\upgrade.ps1` (copy your old `.env.local` first). Open http://localhost:3000, mail at http://localhost:8025, Developer Studio at http://localhost:3443.
- **Cloud server:** `deploy/install.sh yourdomain.com` on a Linux VM with Docker, then follow `docs/LAUNCH-CHECKLIST.md`.
- Migrations 001–021 run automatically. Take a backup (`deploy/backup.sh`) before upgrading a live server.

## What the server contains
Multi-tenant (Postgres row-level security, per-tenant encryption), Argon2id + TOTP, trusted-device and 30-day sessions, offline-first sync, projects / time / expenses / tasks / attendance (geofence), documents (encrypted), invoices + payments, payment schedules, price quotes and contracts, finance reports (periods, ageing, forecast), payroll, client statements, sample data, undo, roles and permissions, licensing (plans, requests, seats, trial anti-abuse), Developer Studio on its own port (licences, announcements, maintenance, support access by owner grant), Master Node (LAN server) with signed grants and clock guard, Android API (Bearer tokens, account deletion, version gate, push via FCM when configured).

## Verified in this release
- 233 automated server tests pass (real Postgres + Redis); the full browser scenario (registration, 2FA, licence, offline conflicts, finance, quotes, support access) passes in Chromium; Android core library 12 tests.
- Windows installer rebuilt with the current Master Node agent (unsigned).

## Not verified here (do before selling)
Docker image build and compose on a real machine, real SMTP delivery, backup restore, the Windows installer on a clean PC, the Android app in Android Studio, certificate pinning, and legal texts (Terms / Privacy / contract draft).

## v36
- Sidebar: one **Finance** entry; inside it tabs: Finance summary, Payments, Quotes, Invoices, Payroll (each tab appears only if you hold that permission and the developer has not hidden the module).
- Master Node: the page now explains why "Create code" is disabled (plan without the feature); the Developer Studio has a per-company **Master Node on/off** switch (audited, migration 022); a free trial inherits the plan's features.

## v37
- Sign-in / register pages redesigned: animated gradient hero with the product logo and three selling points, glass sign-in card, language switch, show/hide password, Caps-Lock warning, "Remember this device" as a proper switch with its explanation, and a separate two-step screen with six code boxes (paste/autofill supported, auto-submit).
- Logo: `web/public/logo.svg` (replace this file with your own logo, same name, then rebuild/upgrade). The browser icon is `web/public/icon.svg`.

## v38
- Sign-in: the e-mail field comes first. The company code is filled in automatically once this browser knows which company that e-mail belongs to, and the code field offers a drop-down of companies used on this device (stored only locally).
- New device: "Don't know your company code? E-mail it to me" calls `POST /auth/find-company`: always answers 202 (no way to tell whether an address exists) and mails the company list only to that address (max 3 per hour).

## v39
- Animations across the system: page transitions, staggered card entrance, numbers that count up (finance KPIs, receivables, licence days), growing chart bars and meters, pop-up dialogs/toasts, button/tab/menu feedback. Settings > Appearance > Animations turns them off; the operating system's "reduce motion" setting is honoured automatically.

## v40
- More motion: a thin progress bar at the top while the app talks to the server, the notification bell rings when something is unread, saved-toasts draw a check mark, empty lists show a softly floating illustration, the dashboard hero has slowly drifting glows, cards lift on hover. Same switch (Settings > Appearance > Animations) and "reduce motion" support.

## v41: SaaS shell
- Workspace card at the top of the sidebar: plan, status, seats used/limit, days left and an "Upgrade or renew" call to action for the owner.
- Account menu (top bar): profile e-mail, Settings, Subscription, Sign out. Notification centre (bell popover with mark-as-read and links), Help menu (shortcuts, replay the welcome tour, support contact), frosted sticky top bar.
- Setup checklist on the owner's dashboard (logo, first client, first project, invite team, log time / invoice, payment schedule) with progress; `GET /onboarding`; `/auth/me` now returns `usage.seats`.

## v42: security pass
- Dependency audit (server, web, node agent): 0 known vulnerabilities in production dependencies. Repository scanned for committed keys/secrets: none.
- New attack-and-fix suite `server/test/redteam.test.ts`: company B cannot read or change company A's quotes, client statements, payments, finance entries, support grants, push tokens or synced records, and a session of A is refused on B's host; a plain employee is refused every owner / finance / backup / support / platform endpoint. All pass without code changes. Note: deleting or collecting a payment that does not exist (or belongs to another company) answers 409 exactly like an already-collected one, so nothing about other companies is revealed.

## v43: company switcher (one person, several companies)
- Sidebar "Switch company": link another company account of yours (its code, e-mail, password and 2FA code are verified), then switch from the signed-in session. Each company keeps its own account, password and 2FA; an *identity* (migration 023) only ties your accounts together. Unlink any time.
- Security rules: switching needs a fresh 2FA code of the account you are in (valid 10 minutes); an account without 2FA can never be used to reach a 2FA-protected one; the old session is revoked on every switch; non-members get the same answer as non-existent companies; the target account's owner gets an e-mail when a link is made; self-deleting an account leaves the identity. Works on a shared host (the default Docker setup); a deployment that gives each company its own sub-domain needs a cross-host hand-over that is not built.
- Android core: `companies()` / `switchCompany()` and a switch list in More. Web fix: dialogs opened from the sidebar are now rendered above the page.

## v57 — Platform health, incidents, announcements, sign-in protection
New: error tracking + 13 alert rules + incident lifecycle (Studio → Health); safe owner actions; configurable sign-in protection with security dashboards and session management; announcements/notification center (AR/EN, audiences, schedule, retry, read/acknowledge tracking, in-app banner); `/health/live` and `/health/ready`; graceful shutdown with draining; 14 operations guides in `docs/ops/` incl. Arabic owner training.
Verified: 256/256 server tests, full browser e2e. NOT verified in a browser: the new Health tabs and Settings → Security sessions card (type-checked and built only). NOT built: deployment center, e-mail domains/inbound, activation workflow, cost view, per-company databases (awaiting approval).
Migration 028 is additive (new tables/columns); take a backup before upgrading.

## v58 — One database per company (foundation)
`TENANT_DB_MODE=per_company` provisions each new company its own PostgreSQL database; registry-based routing; migration runner (`scripts/migrate-all.ts`); licence activation, tenant list, licence reminders and e-mail worker work across databases. 258/258 server tests. Not yet: announcements/alerts/security dashboards across company databases, cross-company lookups, move tool — see docs/ARCHITECTURE-DB-PER-TENANT.md. Default mode is unchanged (`shared`). Migration 029 is additive.

## v59 — Developer integrations, Deployment Center, maintenance windows, usage, Windows office server
Studio → Developer → Integrations: mail provider (encrypted, real connection test), sending domains with real DKIM keys + live DNS checks, suppression list, HMAC-signed bounce and inbound webhooks, Deployment Center (checklist approval, staging-first, second approver, runbook, rollback record), scheduled maintenance windows + public `/status`, usage/quotas/cost (only from prices you enter). Windows office server package (`deploy/docker-compose.office.yml`, `deploy/windows/*`, `Setup.cmd`, `docs/WINDOWS-OFFICE-SERVER.md`). Migration 030 is additive. Found and fixed while testing: platform role could not delete from platform_settings.
Not verified: PowerShell scripts/Setup.cmd on real Windows, DKIM-signed send against a live SMTP server, new Studio screens in a browser.

## v60 — Paid services connected from Studio; Android 1.1.0
Firebase push can now be connected from Studio (service-account JSON, sealed, real token test) instead of server environment variables; Connections screen lists every service that needs an outside account, whether it is paid, and where it is set. Android app 1.1.0 (versionCode 2): announcements to acknowledge, signed-in devices list with sign-out, clearer messages for lockout/busy/maintenance, support reference for server errors. Core API tests 17/17 pass; the Android app module itself could not be compiled here (no Android SDK) — build it in Android Studio before release.

## v61 — Renamed to "Muhandes Manager" (مهندس مانجر), new logo
Product name changed everywhere users see it (web, e-mails, Android app name, Windows installer, docs). New mark: an "M" drawn as a measured line (teal) meeting a gold pin, on a gold baseline, navy background; web favicon/PWA icons, in-app logo, Android launcher icon (adaptive + themed) and in-app drawing all redrawn. Renamed: Windows scripts (`Install-MuhandesManager.ps1`, `MuhandesManager.ps1`, ...), install folder `C:\MuhandesManager`, DNS verification record `_muhandes-verify`, webhook header `x-muhandes-signature`, QR connect scheme `muhandes://connect`. Kept on purpose: Android package id `app.folio.mobile` (changing it would be a different app on Google Play), internal encryption labels, the GitHub repository name. The prebuilt `installer/FolioNode-Setup-0.1.0.exe` (Master Node) still carries the old name and must be rebuilt on a build machine.

## v62 — Scale and operations hardening
New: job leader election by a renewing Redis lock (works across containers/servers; hand-over on stop, take-over after a crash, steps down if Redis is unreachable); retention of finished operational rows (batched; audit_log and business data never touched); 24-hour minute-by-minute history with charts in Studio > Operations; per-company storage limit from Studio applied to uploads; docs/SCALING-AND-HA.md (what must be built on the infrastructure side). Migration 031 is additive.
**Measured (1000 companies in one database, 1 staff each = 1000 staff, every one from its own address; 4-core test machine that also ran PostgreSQL, Redis and the load generator, so pessimistic):**
- 1 server process: protection sheds beyond 800 requests in flight: 1000 logins at once 885 OK / 115 told "busy, retry"; page loads (4 calls each, 4000 simultaneous) mostly served, p50 0.4-0.9 s per call, mixed page load p50 2.9 s / p95 6.0 s with 92 of 1000 shed.
- 4 server processes (WORKERS=4): **0 errors in every phase**: 1000 logins at once p50 8.6 s (password hashing is CPU-bound), page calls p50 0.24-1.0 s, p95 <= 1.6 s, mixed 4-call page load p50 4.0 s / p95 4.8 s, time entries 1000 per round p50 0.7-1.1 s.
- 1000 staff behind ONE office address, 4000 simultaneous requests: 756 of 1000 served, 244 shed (cap 4 x 800 in flight); the others retry.
Not measured: sustained load for hours, failure of PostgreSQL/Redis during load, per-company-database mode at 1000 databases, mobile network latency. A real deployment spreads people over minutes, not one instant.

## v63 — A separate database for every company (production default), platform works across all of them
- New companies get their own PostgreSQL database by default in production (`TENANT_DB_MODE`, unset = per-company in production, shared in development/tests; needs CREATEDB for the owner role, set by `postgres-init.sh`; existing servers: `ALTER ROLE folio_owner CREATEDB;`). Existing companies stay in the shared database until moved.
- Companies cannot affect each other: separate data, a connection cap per database enforced by PostgreSQL (`TENANT_DB_CONN_LIMIT`), small per-company pools, per-company request caps, and every platform-wide job/view skips an unreachable company database instead of failing. Tested: a company at its connection limit is refused while others answer normally.
- Platform console across databases: company list, licence centre, subscriptions, licence requests, Master Nodes, 2FA reset, support sessions, status/domain, audit verification, usage/quotas, operations (incl. per-database size and connections), security dashboard, alerts, announcements, licence reminders, mail worker, retention.
- Lookups that start before the company is known: company switcher, "which company is my e-mail in", Master Node codes and node ids (directory in the control database), join links. Migration 032 (additive).
- Move tool `scripts/move-tenant.ts` (shared -> own database; paused company, per-table row counts, audit chain verified, automatic rollback), per-company backup/restore `scripts/tenant-backup.ts` (encrypted, verified, restores one company alone; tested incl. damaged-backup refusal), `deploy/backup.sh` and the Windows backup now copy every company database.
- Fixed while testing: platform-wide sweeps no longer keep a connection per company (they opened hundreds at once); an idle connection killed from outside (restore, failover) no longer crashes the server (`pool.on('error')`); mail worker scans company databases only when they have queued mail (+ full sweep each minute).
**Verified:** 7 new per-company integration tests + backup/restore test, and the default-mode suite. **Also run with a database per company** (`TEST_PER_COMPANY=1 npx vitest run --maxWorkers=3`): 234 of 277 pass; the 43 that differ were reviewed by category: they read or edit the shared database directly (licence/jobs/billing/rls/integrity/mail/approval/finance introspection) or test that two companies cannot reuse the same record id (they now simply can, because they are separate databases). They were not individually rewritten.
**Not done:** spreading companies over several PostgreSQL servers, live (no-pause) moves, a PgBouncer profile in compose, and purging a moved company's old rows from the shared database (documented, manual).

## v64 — Terms/privacy/pricing from Studio, Windows client exe
- **Legal documents** (terms of use, privacy policy, pricing notes) written by the platform owner in Studio > Developer > Legal, versioned (history kept), Arabic and English, plain text. The newest version is what the public pages `/terms`, `/privacy`, `/pricing`, every user's Settings > Legal & pricing and the Android app links show, so a change reaches everyone at once. Publishing can also notify every user (in-app announcement) and require "I understand", recorded per person. Pricing shows the live plan prices plus the owner's notes. Migration 033.
- **Windows client**: `client-windows/` builds one `MuhandesManager.exe` (Go, no dependencies): own window, tied to your server, opens and keeps working locally when the server is down, syncs when it returns. Verified in a real browser against a real server that is stopped and started (`scripts/client-e2e.ts`) and with Go tests; the exe itself was not run on Windows. See docs/WINDOWS-CLIENT.md.

## v65 — S3/R2 file storage (presigned URLs), subscription visibility, 1000-database load test
- **External file storage** (`storage-service/`, Python + boto3, any S3-compatible bucket such as Cloudflare R2). The server only authorises and signs; the browser PUTs/GETs straight to the bucket, so file bytes never pass through our server. Keys are `companies/<company_id>/<document_id>` built from validated UUIDs only; the company id comes from the signed-in session, never from the request. The bucket stays private: reads use 2-minute presigned GET links (`attachment`, `private, no-store`), uploads use 5-minute presigned PUTs with the content type and exact size signed. Node ↔ Python calls are HMAC-signed (±60 s). Enable with `STORAGE_SERVICE_URL`, `STORAGE_SERVICE_SECRET` (≥32 chars) and `STORAGE_PUBLIC_ORIGIN` (adds the bucket origin to CSP `connect-src`). Without them nothing changes (local encrypted disk). Migration 034 adds `documents.storage`.
- Flow: `POST /documents/presign` (permission, quota incl. uploads in flight, row UPLOADING) → browser PUT → `POST /documents/:id/complete` (HEAD check of existence and size, then READY) → `GET /documents/:id/download` (RLS ownership check, then 302 to a fresh link). Delete also removes the object.
- **Bucket setup you must do**: keep Block Public Access on; add a CORS rule allowing your app origin for PUT/GET with headers `content-type, content-length`. Run storage-service on a private network only (it holds the bucket key).
- **Verified**: 4 Python tests (moto), 5 Node tests (HMAC stub: isolation between companies, size/quota, delete, CSP), and a live Node → Python → moto round trip (PUT 200, HEAD size, GET content, anonymous GET 403, delete). **Not verified**: a real Cloudflare R2 account, files over 5 GB (needs multipart), automatic cleanup of abandoned UPLOADING rows/objects (set a bucket lifecycle rule), and files in the bucket are protected by the provider's encryption, not our per-file keys.
- **Subscription visibility**: subscription, expiry, duration and features are shown only to the owner and users holding `license:view`; others see nothing (server, web and Android).
- Per-company-database run of the whole suite (`TEST_PER_COMPANY=1`): 243 of 285 pass; the 41 that differ are the same categories as in v63 (tests that read or edit the shared database directly), unchanged in kind.
- **1000-database load test** (one machine, PgBouncer, not production hardware): all 1000 companies served all reads in 3 rounds, with 0–4% HTTP 500 at the spikes. The heaviest case, 1000 companies each making 4 calls at the same instant, gave only 170 of 1000 pages fully served (584×500, 246×503): the connection budget and PgBouncer `max_db_connections` limit, not data mixing. The "1000 staff behind one office address" step did not complete (the server connection closed; cause not yet investigated). Do not claim 1000 simultaneous companies is proven; steady use is.

## v66 — Windows client: icon, one Setup.exe, live local reports
- **Icon**: the program icon (6 sizes) is linked into `MuhandesManager.exe` (generated by `client-windows/tools/mksyso.py`, no external tool), so Explorer, taskbar and shortcuts show it.
- **`MuhandesManager-Setup.exe`** (NSIS, built by `client-windows/build.sh`): Arabic/English wizard with branded images, installs to Program Files, Start-menu + desktop shortcuts, Add/Remove Programs entry and uninstaller (company data in %APPDATA% is kept on purpose), closes a running copy before updating, checks for Microsoft Edge/Chrome (part of Windows 10/11) and offers Microsoft's download page if neither exists. The exe is static, so nothing else needs installing. Not code-signed (Windows SmartScreen will warn until you sign it). The installer itself was built but **not run on a real Windows machine**.
- **Premium setup screen** in the client (gradient, glass card, bilingual, offline note).
- **Reports and invoices without the server**: (1) *Live local report* (sidebar, Team): hours, approved hours, approved/pending expenses and budget use per project for any date range, computed on the device from the encrypted local copy plus queued changes, so it updates while you type; printable. (2) Invoices, statements, finance summaries/receivables/forecast, payroll and payslips are saved encrypted on the device whenever they are opened online and reopen offline with a "last saved copy from <date>" notice; they refresh when the server returns. **Not done on purpose**: creating or editing official invoices offline (numbers and totals must come from the server); entries without a prior online visit have nothing to show.
- **Verified**: Go tests, web type check, and the client e2e (new steps: payslips opened from the saved copy with the notice; live report shows the 45-minute entry entered offline; entry arrives exactly once). The whole vitest suites were not re-run (only web/client changed).

## v67 — Storage quotas by licence, bot protection and per-person rate limits
- **Quotas in the product (Node)**: allowance = the plan's `features.storageGb`, replaced by the company's own limit when the platform owner sets one in Studio (it can be higher or lower than the plan; before, only lower). Single-file limit = plan `features.maxFileMb` (default 1024 MB) or the company's override (migration 035, `PUT /platform/tenants/:id/quotas` now takes `maxFileMb`). Both enforced for S3 and local uploads; `FILE_TOO_LARGE` / `QUOTA_EXCEEDED` as HTTP 413. Quota decisions of one company are serialised with a PostgreSQL advisory lock, and uploads still in flight count, so simultaneous uploads cannot exceed the limit (tested with 6 parallel requests: exactly one fits). `GET /documents/usage` returns used bytes for everyone and limit, percent and per-file limit only to the owner / `license:view`. Usage is the sum of READY files (no separate counter, so it cannot drift).
- **FastAPI reference** in `storage-service/quota/` exactly as specified (License, Company with `used_storage_bytes` / `custom_storage_limit_bytes`, CompanyFile Pending/Active, key `company_<id>/<yyyy>/<mm>/<uuid>_<name>`, 15-minute download links, row-locked reservation, confirm by HEAD, delete refunds, super-admin endpoints). Tested on real PostgreSQL + moto (flow, isolation, race: 8 simultaneous → exactly 1, private bucket, admin upgrade). It is a standalone reference; the shipped product uses the Node implementation above.
- **Bot protection** (`BOT_PROTECTION`, `BOT_POW_BITS`, `BOT_RISK_FAILURES`): a signed, single-use, 5-minute proof-of-work puzzle (`GET /public/challenge`, header `x-challenge`) is required on company sign-up, join, forgot-password, find-company and resend-verification, and on sign-in after 3 failures from one address. The web app solves it automatically (~1 s). **Per-person limits** on top of the per-address ones: sign-in 20/min per e-mail+company, recovery e-mails 5 per 15 min, sign-up and join 3 per hour — many addresses cannot gang up on one account. 
- **Verified**: 3 anti-bot tests (missing/replayed/tampered/wrong puzzle, per-person limit across addresses, sign-in puzzle), documents quota tests, Python quota test. **Not verified**: the full suites after these last changes were run only for the touched areas; the Android app cannot solve the puzzle, so after 3 failed sign-ins from one address it gets 428 until the lock/window ends (add a solver in Kotlin if you want to avoid that). Proof-of-work slows bots but is not a CAPTCHA: a determined attacker with many machines still needs the per-person and lockout limits (which stay on).

## v68 — Quick sign-in with the device (passkeys), versions raised everywhere
- **Passkeys (WebAuthn)**: after adding a device once (Settings > Security > Quick sign-in), the person signs in with the device's own unlock — fingerprint, face, or Windows Hello PIN — with no e-mail or password typing (the company name is remembered). The private key never leaves the device; the server stores only the public key (migration 036, per company, row-level security). A passkey counts as two factors, so it replaces the password and the 6-digit code. A password reset or 2FA reset cancels passkeys made before it; each use is audited; counters are checked; sign-in options are rate-limited. Set `WEBAUTHN_RP_ID` when companies use sub-domains of one domain.
- **Windows client**: passkeys work inside the client window (Windows Hello); the local proxy forwards the window's real address in `X-Client-Origin` (the server accepts only `WEBAUTHN_ORIGINS`, default `http://localhost:47831`). Passkeys made in the client are valid in the client, those made on the web address are valid on the web.
- **Android**: already had a quick PIN + fingerprint lock after the first sign-in, with a 30-day rotating session; unchanged apart from the version (1.2.0, code 3). Android-native passkeys (Credential Manager) were not added.
- The sign-up / join / recovery screens now solve the bot puzzle before sending (no failed first request).
- **Verified**: full real-browser run (`SCREENS=1 e2e/run.ts`, console clean) including: add a passkey with a virtual fingerprint reader, sign out, sign in with it alone, audit row written. **Not verified**: a real fingerprint reader / Windows Hello / Edge inside the client; Android build (no Android SDK on this machine, so the APK was not rebuilt here).

## v69 — Fingerprint sign-in in the Android app, signed release build
- **Android fingerprint sign-in**: after a normal sign-in the app offers "Sign in with your fingerprint?". If accepted it creates an EC P-256 key inside the phone's secure hardware (usable only right after a fingerprint match, destroyed by Android if a new fingerprint is enrolled) and sends only the PUBLIC key to the server (`POST /auth/device-key/register`). Next time: a "Sign in with fingerprint" button on the sign-in screen; the server issues a one-time challenge, the phone signs it after the fingerprint prompt, the server verifies the signature and issues the normal mobile tokens (30-day rotating session). The key is listed in the web app (Settings > Security > Quick sign-in) where it can be removed; a password/2FA reset cancels keys made before it; every use is audited; wrong or reused challenges are refused.
- Server tests: valid sign-in, one-time challenge, another key's signature, signature for another challenge, only P-256 keys accepted, removal. Android: the project now **compiles** (first time), 29 unit tests in the core module pass including the new sign-in test.
- **Release build**: `assembleRelease` (R8 minified) signed with a freshly generated upload key. The key and its password are NOT in the repository (`keystore.properties` and `*.jks` are ignored). Keep them safe: losing them means you cannot update the same app on Play unless you use Play App Signing.
- **Not verified**: the fingerprint prompt and key creation on a real phone (needs hardware), the release build running after R8 shrinking on a device, installing over an older build (the release id is `app.folio.mobile`; the debug build uses `app.folio.mobile.debug`).
