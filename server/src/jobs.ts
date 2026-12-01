import { sql } from 'kysely';
import type { Deps } from './deps.js';
import { audit } from './audit.js';

const DAY = 86_400_000;
export interface Sent { tenantId: string; kind: 'REMINDER' | 'EXPIRED' | 'LOCKED'; daysBefore: number; to: number }

/**
 * Licence reminders (30/15/3 by default, configurable) plus one notice when read-only starts and one when the system locks.
 * Idempotent: UNIQUE(tenant, expiry date, kind, days) means a second run, a crashed run or two schedulers never send twice.
 * If the job was down and several thresholds were crossed, only the most urgent mail goes out and the rest are marked sent.
 * A renewal moves the expiry date, so the next cycle of reminders starts fresh.
 */
export async function runLicenseReminders(d: Deps, now = new Date()): Promise<Sent[]> {
  const s = await d.db.platformSettings(); const db = d.db.platform; const sent: Sent[] = [];
  const tenants: any[] = [];   // every company, read from the database that holds it (shared database, or its own)
  tenants.push(...(await d.db.fanOut(async (k) => (await sql<any>`select t.id, t.name,
      (select max(expires_at) from subscriptions x where x.tenant_id = t.id and x.status = 'ACTIVE' and x.starts_at <= ${now}) as expires_at
    from tenants t where t.status = 'ACTIVE' and ${k === db ? sql`t.db_name is null` : sql`true`}`.execute(k)).rows.filter((t: any) => t.expires_at).map((t: any) => ({ ...t, k })), 4)).rows);   // every company database, a few at a time; an unreachable one is skipped

  for (const t of tenants) {
    const exp = new Date(t.expires_at); const expiresOn = exp.toISOString().slice(0, 10);
    const daysLeft = Math.ceil((exp.getTime() - now.getTime()) / DAY);
    const lockAt = new Date(exp.getTime() + s.readonlyGraceDays * DAY);

    let kind: Sent['kind']; let thresholds: number[];
    if (now < exp) { kind = 'REMINDER'; thresholds = [...s.reminderDays].sort((x, y) => x - y).filter((n) => daysLeft <= n); }
    else if (now < lockAt) { kind = 'EXPIRED'; thresholds = [0]; }
    else { kind = 'LOCKED'; thresholds = [0]; }
    if (thresholds.length === 0) continue;

    await (t.k as typeof db).transaction().execute(async (trx) => {
      const fresh: number[] = [];
      for (const n of thresholds) {
        const r = await sql`insert into license_notifications (tenant_id, expires_on, kind, days_before) values (${t.id}, ${expiresOn}, ${kind}, ${n})
          on conflict do nothing returning id`.execute(trx);
        if (r.rows.length) fresh.push(n);
      }
      if (fresh.length === 0) return;
      const urgent = Math.min(...fresh);
      const to = (await sql<{ email: string }>`select email from users where tenant_id = ${t.id} and status = 'ACTIVE' and email_verified_at is not null
        and (is_owner or role_id in (select id from roles where tenant_id = ${t.id} and permissions -> 'license' ? 'view'))`.execute(trx)).rows;
      const subject = kind === 'REMINDER' ? `Your subscription expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`
        : kind === 'EXPIRED' ? 'Your subscription has expired: the system is now read-only' : 'Your subscription has lapsed: the system is locked';
      const body = kind === 'REMINDER' ? `${t.name}: your subscription ends on ${expiresOn}. Renew before then to avoid interruption.`
        : kind === 'EXPIRED' ? `${t.name}: expired on ${expiresOn}. You can read and export data until ${lockAt.toISOString().slice(0, 10)}; renew to restore editing.`
        : `${t.name}: the system is locked. Only the owner can sign in to renew. Your data is kept.`;
      for (const u of to) await sql`insert into email_outbox (tenant_id, to_email, subject, body) values (${t.id}, ${u.email}, ${subject}, ${body})`.execute(trx);
      await audit(trx, t.id, { actorType: 'SYSTEM', action: `license.${kind.toLowerCase()}_notice`, after: { expiresOn, daysBefore: urgent, recipients: to.length } });
      sent.push({ tenantId: t.id, kind, daysBefore: urgent, to: to.length });
    });
  }
  return sent;
}

/** Retention. Never touches audit_log, journal tables or any business record. */
export async function cleanup(d: Deps, now = new Date()) {
  const db = d.db.platform; const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const n = async (q: any) => Number((await q.execute(db)).numAffectedRows ?? 0);
  return {
    refreshTokens: await n(sql`delete from refresh_tokens where expires_at < ${ago(30)} or revoked_at < ${ago(30)}`),
    oneTimeTokens: await n(sql`delete from one_time_tokens where expires_at < ${ago(7)}`),
    idempotencyKeys: await n(sql`delete from idempotency_keys where created_at < ${ago(30)}`),
  };
}

/** Runs both jobs under a Redis lock so several server instances never run them at once. */
export async function runScheduled(d: Deps) {
  if ((await d.redis.set('jobs:lock', '1', 'EX', 600, 'NX')) !== 'OK') return null;
  try { return { reminders: await runLicenseReminders(d), cleaned: await cleanup(d) }; }
  finally { await d.redis.del('jobs:lock'); }
}
