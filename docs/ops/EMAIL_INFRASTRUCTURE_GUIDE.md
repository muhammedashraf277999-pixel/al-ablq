# E-mail Infrastructure Guide

## Today (real)
All mail goes through `email_outbox` and one SMTP account (`SMTP_URL`). Worker retries; after 3 failures it is marked failing and alerts fire. Owner can pause/resume and retry failed (audited). Without `SMTP_URL`, mail only queues (development).

## Built (v58, Studio → Developer → Integrations)
- **Provider**: SMTP host/port/user/password saved encrypted (AES-256-GCM, never shown again); "Test connection" does a real SMTP handshake (and optional test message).
- **Sending domains**: add a domain, a real 2048-bit DKIM key is generated (private key sealed), Studio lists the TXT records (ownership, DKIM, SPF, DMARC); "Check DNS now" performs live lookups. VERIFIED = ownership + DKIM found. A company can have its own verified domain: its mail is sent from `no-reply@<its domain>` and DKIM-signed.
- **Suppression list**: addresses that hard-bounce or complain are never mailed again (manual block/allow too).
- **Webhooks** (`/api/webhooks/mail/events`, `/api/webhooks/mail/inbound`): HMAC-signed with a secret you create in Studio; bounces/complaints feed the suppression list; inbound messages are stored per verified domain and the company is decided by OUR domain record, with a per-domain cap and duplicate protection.
## Not built / not verified
Malware and spam scanning, mailbox (IMAP/POP) storage and quotas, DKIM-signed delivery against a real provider (signing code is in place but was not exercised against a live SMTP server), provider-specific webhook adapters (the body format is provider-neutral; a small adapter on your side or ours is needed per provider).
Recommended path: a transactional provider for outbound; a hosted mailbox provider for company mailboxes; do not run your own mail server first.

## What you must configure (once)
1. Choose provider and create an account (paid — needs your approval).
2. DNS for your sending domain: **SPF** (`v=spf1 include:<provider> -all`), **DKIM** (provider gives CNAME/TXT), **DMARC** (`_dmarc` TXT, start `p=none; rua=mailto:…`, then `quarantine`).
3. Put credentials only in the server environment (`SMTP_URL`), never in the browser.
4. Add the provider's bounce/complaint webhook to a new signed endpoint (to be built once the provider is chosen).

Credentials are never sent to clients; the API never returns `SMTP_URL`.

## Other paid / third-party services (all connected from Studio → Developer → Integrations → Connections)
Mobile push (Firebase service-account JSON pasted once, sealed, tested against Google), outgoing mail, sending domains, bounce/inbound webhooks. Off-site backup storage and hosting are paid with your providers and configured on the host (the Connections screen says exactly where); they are listed there so nothing paid is forgotten.
