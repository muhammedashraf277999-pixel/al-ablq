# Notification System Guide

Announcements (Health → Announcements): kinds maintenance/update/feature/security/disruption/restored/policy/general; audience all, owners, specific companies, platform admins (e-mail only); channels in_app / email / push; AR and EN text; schedule + time zone; event time shown in that zone; expiry; "must acknowledge"; draft/send now/cancel/retry failed.

## Delivery statuses (never mixed)
PENDING (not tried) · SENT (in-app row written / push accepted / SMTP accepted) · READ (opened in the app) · ACKNOWLEDGED (pressed "I understand") · FAILED (reason kept; dead-letter after 5 attempts, backoff 2/4/8/16 min). DELIVERED exists for channels that confirm receipt; none do today, so it is not claimed.

## Safety
One delivery per person+channel (unique key); worker uses SKIP LOCKED (safe with several processes); batches 400 in-app / 100 e-mail / 100 push per 15 s tick; cancelled/expired are never sent; users only see their own rows (RLS).
Push needs FCM variables; without them push shows FAILED `PUSH_NOT_CONFIGURED`.
Maintenance windows (Studio → Developer → Integrations → Maintenance): schedule start/end with AR/EN message; changes pause automatically in the window (reading works), switched off at the end (manual maintenance is never touched); public status page `/status` and `/status.json`. Verified on a scratch database.
