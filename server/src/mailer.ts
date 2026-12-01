import nodemailer from 'nodemailer';
import { mailConfig } from './mailconf.js';
import { open } from './secretbox.js';
import { sql } from 'kysely';
import type { Deps } from './deps.js';

export interface DeliverResult { sent: number; failed: number }
const MAX_ATTEMPTS = 8;

/**
 * Sends pending email_outbox rows over SMTP. Safe to run from several instances at once (FOR UPDATE SKIP LOCKED), retries
 * with exponential backoff (1, 2, 4... minutes), never logs a message body, and replaces the body once the mail is delivered.
 * Plain text only: no HTML, so user-supplied names can never inject markup into a mail.
 */
/** `onlyTo` (a Postgres regex on the recipient) exists for tests that share one database with many parallel files; production passes nothing. */
export async function deliverOutbox(d: Deps, now = new Date(), onlyTo?: string): Promise<DeliverResult> {
  const mc = await mailConfig(d); if (mc.source === 'none') return { sent: 0, failed: 0 };
  if ((await d.redis.get('email:paused')) === '1') return { sent: 0, failed: 0 };   // paused by the platform owner (Operations > actions)
  const transport = nodemailer.createTransport(mc.options);
  // verified sending domains: a company with its own verified domain sends from it; DKIM-signed whenever the From domain is one of ours
  const doms = (await sql<any>`select domain, company_id, purpose, selector, dkim_private_enc from mail_domains where status = 'VERIFIED'`.execute(d.db.platform)).rows;
  const suppressed = async (to: string) => (await sql`select 1 from mail_suppressions where email = ${to.toLowerCase()}`.execute(d.db.platform)).rows.length > 0;
  const fromFor = (tenantId: string | null) => {
    const own = tenantId ? doms.find((x: any) => x.company_id === tenantId) : undefined; const shared = doms.find((x: any) => x.purpose === 'transactional' && !x.company_id);
    const dom = own ?? shared; if (!dom) return { from: mc.from } as any;
    return { from: `${(mc.from.match(/^(.*?)\s*</)?.[1] ?? 'Muhandes Manager').replace(/["<>\r\n]/g, '')} <no-reply@${dom.domain}>`, dkim: { domainName: dom.domain, keySelector: dom.selector, privateKey: open(d.cfg.KEK_BASE64, 'dkim', dom.dkim_private_enc) } };
  };
  let sent = 0, failed = 0;
  try {
    // the control database every time; company databases only when they asked for attention (queued mail) or, as a safety net, in a full sweep once a minute: with a database per company a scan of all of them every 5 s would not scale
    const all: any[] = [d.db.platform];
    if (onlyTo || (await d.redis.set('mail:fullsweep', '1', 'EX', 60, 'NX')) === 'OK') all.push(...(await d.db.everyPlatform()).slice(1));
    else { const dirty = await d.redis.zrangebyscore('mail:dirty', 0, Date.now()); if (dirty.length) { await d.redis.zrem('mail:dirty', ...dirty); for (const t of dirty) { const k = await d.db.sweepFor(t); if (k) all.push(k); } } }
    for (const [n, kdb] of all.entries()) try { await kdb.transaction().execute(async (trx: any) => {
      const rows = (await sql<any>`select id, tenant_id, to_email, subject, body, attempts from email_outbox where sent_at is null and attempts < ${MAX_ATTEMPTS}
        and next_attempt_at <= ${now} ${onlyTo ? sql`and to_email ~ ${onlyTo}` : sql``} order by id limit 25 for update skip locked`.execute(trx)).rows;
      for (const r of rows) {
        try {
          if (await suppressed(r.to_email)) { await sql`update email_outbox set attempts = ${MAX_ATTEMPTS}, last_error = 'SUPPRESSED' where id = ${r.id}`.execute(trx); failed++; continue; }   // this address bounced or complained before: never try again
          const f = fromFor(r.tenant_id); await transport.sendMail({ from: f.from, to: r.to_email, subject: r.subject, text: r.body, ...(f.dkim ? { dkim: f.dkim } : {}) });
          await sql`update email_outbox set sent_at = ${now}, body = '[delivered]', last_error = null where id = ${r.id}`.execute(trx);
          sent++;
        } catch (e: any) {
          const wait = 2 ** r.attempts; // minutes
          await sql`update email_outbox set attempts = attempts + 1, last_error = ${String(e?.code ?? e?.name ?? 'ERROR').slice(0, 80)},
            next_attempt_at = ${new Date(now.getTime() + wait * 60_000)} where id = ${r.id}`.execute(trx);
          failed++;
        }
      }
    }); } catch (e) { if (n === 0) throw e; console.error('mail: a company database could not be read', (e as Error).message); }   // one unreachable company database must not stop mail for the others
  } finally { transport.close(); }
  return { sent, failed };
}
