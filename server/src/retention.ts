// Keeps the operational tables from growing for ever. Deletes in small batches so it never holds a long lock, and only rows that are finished and old.
// Never touches audit_log (the tamper-evident chain), business records, or anything unread/unsent.
import { sql } from 'kysely';
import type { Deps } from './deps.js';

export const POLICY = { sentEmailDays: 30, deadEmailDays: 60, readNotificationDays: 90, errorEventDays: 30, resolvedErrorGroupDays: 90, resolvedAlertDays: 180, finishedDeliveryDays: 180, inboundDays: 180 } as const;
const BATCH = 5000;

export async function runRetention(d: Deps, now = new Date()) {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000); const out: Record<string, number> = {};
  const purge = async (db: any, label: string, table: string, where: any) => {
    let total = 0;
    for (let i = 0; i < 40; i++) {   // at most 200k rows per table per run; the next run continues
      const r = await sql`delete from ${sql.table(table)} where ctid in (select ctid from ${sql.table(table)} where ${where} limit ${BATCH})`.execute(db); const n = Number(r.numAffectedRows ?? 0); total += n; if (n < BATCH) break;
    }
    out[label] = (out[label] ?? 0) + total;
  };
  for (const db of await d.db.everyPlatform()) {
    try {
      await purge(db, 'emailSent', 'email_outbox', sql`sent_at is not null and sent_at < ${ago(POLICY.sentEmailDays)}`);
      await purge(db, 'emailDead', 'email_outbox', sql`sent_at is null and attempts >= 8 and created_at < ${ago(POLICY.deadEmailDays)}`);
      await purge(db, 'notificationsRead', 'notifications', sql`read_at is not null and read_at < ${ago(POLICY.readNotificationDays)}`);
    } catch (e) { out.errors = (out.errors ?? 0) + 1; }
  }
  const db = d.db.platform;
  await purge(db, 'errorEvents', 'error_events', sql`at < ${ago(POLICY.errorEventDays)}`);
  await purge(db, 'errorGroups', 'error_groups', sql`status in ('RESOLVED', 'IGNORED') and last_seen < ${ago(POLICY.resolvedErrorGroupDays)} and not exists (select 1 from error_events e where e.fingerprint = error_groups.fingerprint)`);
  await purge(db, 'alerts', 'alerts', sql`status = 'RESOLVED' and resolved_at < ${ago(POLICY.resolvedAlertDays)}`);
  await purge(db, 'announcementDeliveries', 'announcement_deliveries', sql`status in ('READ', 'ACKNOWLEDGED', 'FAILED') and announcement_id in (select id from announcements where coalesce(finished_at, created_at) < ${ago(POLICY.finishedDeliveryDays)})`);
  await purge(db, 'inbound', 'inbound_messages', sql`received_at < ${ago(POLICY.inboundDays)}`);
  return out;
}
