# Authentication Security Guide

- Passwords: Argon2id + pepper; sessions: HttpOnly Secure SameSite cookies, rotating refresh tokens with theft detection; CSRF token; TOTP 2FA (mandatory for owners/privileged), recovery codes, trusted devices.
- **Login protection** (policy editable in Health → Security, bounded by validation): per account+address failures (default 5 / 15 min) → lock with progressive delay (60 s doubling to 1 h); per account across addresses (30) and per address (50) limits; generic error messages (no account enumeration); lock notice e-mail once per hour; every lock audited.
- **Sessions**: users see and revoke their sessions (Settings → Security); owners can revoke a user everywhere; revocation kills the access token immediately (Redis).
- **Dashboards**: platform (all companies, masked e-mails) and owner (own company, 7 days).
- Not built: impossible-travel/geo anomaly detection, CAPTCHA, hardware keys.

## Who may see the subscription
The plan name, expiry date, remaining days, duration, seat usage, features and storage allowance are shown only to the **owner** and to people whose role holds the **licence permission** (`license: view`). Everyone else gets no such data from the server (not merely hidden on screen): `/auth/me` returns only whether the system is usable (`state`), `GET /license` answers 403, the audit trail hides `subscription.*` and `license.*` events, and the documents screen shows used space without the plan's allowance. Reminder notifications and e-mails already went only to the owner and licence viewers. People who are blocked by a paused or read-only system see a generic message ("contact your company administrator") without dates. Tested in `test/subscription-visibility.test.ts` (owner, licence-permission role, ordinary staff, auditor).
