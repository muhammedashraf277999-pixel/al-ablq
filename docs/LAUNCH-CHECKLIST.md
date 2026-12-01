# Launch checklist (cloud service)

## Before the first customer
- [ ] Server: Linux VM, Docker, a domain with DNS A record, ports 80/443 open (the bundle's Caddy gets the TLS certificate). Run `deploy/install.sh`; keep the generated `.env` in a password manager, never in git.
- [ ] `APP_URL`, `BASE_DOMAIN`, `ALLOWED_ORIGINS` are your real https addresses; `ALLOW_TENANT_HEADER=false` (default in production).
- [ ] E-mail: set `SMTP_URL` (Resend / Postmark / SES / your SMTP) and `MAIL_FROM`; send a registration test and read the mail. Without it nobody can verify their e-mail.
- [ ] Developer account: `seed-platform-admin.ts`, keep the TOTP secret safe; open the Developer Studio through `ssh -L 3443:localhost:3443`.
- [ ] Plans and prices in Developer Studio > Plans; payment instructions and support contact in > Settings; decide trial days and whether registration is open.
- [ ] Backups: `deploy/backup.sh` on a cron + copy off the server; do one **restore test** on another machine.
- [ ] Legal: review the Terms / Privacy / Delete-account pages (they are drafts), add your company details.
- [ ] Monitoring: an uptime check on `https://YOUR-DOMAIN/health`, disk space alert, and read `docker compose logs` weekly.
- [ ] Upgrade path: keep the previous release folder; `upgrade` then check the build stamp; roll back by starting the old folder (the database only moves forward: take a backup before upgrading).

## Known limits to tell customers
- Payroll does not apply tax or insurance law; the finance forecast is an estimate, not a bank balance.
- The Master Node (local server) and the Windows installer need testing on a real PC before you sell them; the installer is unsigned until you buy a code-signing certificate.
- Android app: separate release (see `android/PLAY-CHECKLIST.md`).

## First hour after launch
- [ ] Register a test company with a real e-mail, buy a plan through the request flow, approve it in the Studio, invite a staff member, log time, issue an invoice, record a payment, sign out/in with "Remember this device".
- [ ] Watch the audit log and the e-mail queue for errors.
