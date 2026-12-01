// Announcements: the platform owner writes one message and chooses who gets it, when, and on which channels. It is expanded into one delivery per person and channel,
// sent by a background worker in small batches with retry and backoff, and every step is tracked. Words are used exactly:
//   PENDING = not tried yet · SENT = handed to the channel (in-app row written, push accepted by Google, e-mail accepted by the mail server) · DELIVERED = reserved for channels that confirm receipt (none do today)
//   READ = the person opened it in the app · ACKNOWLEDGED = the person pressed "I understand" · FAILED = gave up (reason kept; "retry failed" tries again).
import { sql } from 'kysely';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import type { Guard } from './guard.js';
import type { Push } from './push.js';
import { audit } from './audit.js';
import { HttpError, notFound } from './errors.js';
import { parse, uuid } from './validators.js';

const tzOk = (z0: string) => { try { new Intl.DateTimeFormat('en', { timeZone: z0 }); return true; } catch { return false; } };
const audience = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }).strict(), z.object({ type: z.literal('owners') }).strict(), z.object({ type: z.literal('platform_admins') }).strict(),
  z.object({ type: z.literal('tenants'), tenantIds: z.array(uuid).min(1).max(500) }).strict(), z.object({ type: z.literal('users'), userIds: z.array(uuid).min(1).max(2000) }).strict(),
  z.object({ type: z.literal('roles'), roles: z.array(z.string().trim().min(1).max(60)).min(1).max(20), tenantIds: z.array(uuid).max(500).optional() }).strict(),
]);
const text = (n: number) => z.string().trim().min(1).max(n);
const createBody = z.object({
  kind: z.enum(['maintenance', 'update', 'feature', 'security', 'disruption', 'restored', 'policy', 'general']),
  titleAr: text(160).optional(), titleEn: text(160).optional(), bodyAr: text(4000).optional(), bodyEn: text(4000).optional(), audience, channels: z.array(z.enum(['in_app', 'email', 'push'])).min(1).max(3),
  priority: z.enum(['low', 'normal', 'high']).default('normal'), scheduledAt: z.string().datetime().optional(), tz: z.string().max(60).refine(tzOk, 'unknown time zone').default('UTC'),
  eventAt: z.string().datetime().optional(), expiresAt: z.string().datetime().optional(), requireAck: z.boolean().default(false), draft: z.boolean().default(false),
}).strict().refine((b) => b.titleAr || b.titleEn, 'a title is required').refine((b) => b.bodyAr || b.bodyEn, 'a message is required')
  .refine((b) => !b.expiresAt || !b.scheduledAt || Date.parse(b.expiresAt) > Date.parse(b.scheduledAt), 'expires before it is sent');
const idParam = z.object({ id: uuid }).strict();
const BATCH = { in_app: 400, email: 100, push: 100 } as const;     // per worker tick and channel: nobody's inbox, mail server or push quota is flooded

const when = (iso: string | null, tz: string) => (iso ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz }).format(new Date(iso)) + ` (${tz})` : null);
/** The text one person receives: both languages when both were written; the event time in the time zone the owner chose. */
export function render(a: any) {
  const t = [a.title_ar, a.title_en].filter(Boolean).join(' / '); const when1 = when(a.event_at ? new Date(a.event_at).toISOString() : null, a.tz);
  const body = [a.body_ar, a.body_en].filter(Boolean).join('\n\n') + (when1 ? `\n\n${a.body_ar && !a.body_en ? 'الموعد' : 'When'}: ${when1}${a.tz !== 'UTC' ? ` · UTC ${new Date(a.event_at).toISOString().slice(0, 16).replace('T', ' ')}` : ''}` : '');
  return { title: t, body };
}

function audienceWhere(au: z.infer<typeof audience>) {
  switch (au.type) {
    case 'all': return sql`true`; case 'owners': return sql`u.is_owner`; case 'tenants': return sql`u.tenant_id = any(${au.tenantIds}::uuid[])`; case 'users': return sql`u.id = any(${au.userIds}::uuid[])`;
    case 'roles': return sql`(${au.tenantIds?.length ? sql`u.tenant_id = any(${au.tenantIds}::uuid[])` : sql`true`}) and ((u.is_owner and 'owner' = any(${au.roles.map((r) => r.toLowerCase())}::text[])) or lower(r.name) = any(${au.roles.map((r) => r.toLowerCase())}::text[]))`;
    default: return sql`false`;
  }
}

/** One tick of the worker. Announcements live in the control database; each company's deliveries live in THAT company's own database, so one company's slow or broken database never delays another's. */
export async function processAnnouncements(d: Deps, push: Push) {
  const ctl = d.db.platform; const dbs = await d.db.everyPlatform(); const own = (k: any) => (k === ctl ? sql`t.db_name is null` : sql`true`);
  const per = async (fn: (k: any) => Promise<void>) => { for (const k of dbs) { try { await fn(k); } catch (e) { if (k === ctl) throw e; console.error('announcements: a company database failed, others continue:', (e as Error).message); } } };   // a failing company database is skipped, never fatal
  // 1) expand: one delivery per person and channel, written into the database that holds the person
  for (const a of (await sql<any>`select * from announcements where status = 'SCHEDULED' and scheduled_at <= now() order by scheduled_at limit 5 for update skip locked`.execute(ctl)).rows) {
    const claimed = await sql`update announcements set status = 'SENDING', started_at = now() where id = ${a.id} and status = 'SCHEDULED' returning id`.execute(ctl); if (!claimed.rows.length) continue;
    const au = a.audience as z.infer<typeof audience>;
    if (au.type === 'platform_admins') { const { title, body } = render(a); for (const x of (await sql<any>`select email from platform_admins where not disabled`.execute(ctl)).rows) await sql`insert into email_outbox (tenant_id, to_email, subject, body) values (null, ${x.email}, ${title}, ${body})`.execute(ctl); continue; }
    await per(async (k) => {
      const users = (await sql<any>`select u.id, u.tenant_id from users u join tenants t on t.id = u.tenant_id left join roles r on r.id = u.role_id and r.tenant_id = u.tenant_id where u.status = 'ACTIVE' and t.status = 'ACTIVE' and ${own(k)} and ${audienceWhere(au)}`.execute(k)).rows;
      for (let i = 0; i < users.length; i += 1000) { const chunk = users.slice(i, i + 1000);
        for (const ch of a.channels as string[]) await sql`insert into announcement_deliveries (announcement_id, tenant_id, user_id, channel, require_ack) select ${a.id}, t, u, ${ch}, ${a.require_ack && ch === 'in_app'} from unnest(${chunk.map((x: any) => x.tenant_id)}::uuid[], ${chunk.map((x: any) => x.id)}::uuid[]) as x(t, u) on conflict (announcement_id, user_id, channel) do nothing`.execute(k); }
    });
  }
  // 2) what nobody should receive any more (cancelled or expired)
  const dead = (await sql<any>`select id from announcements where status = 'CANCELLED' or expires_at < now()`.execute(ctl)).rows.map((x: any) => x.id);
  if (dead.length) await per(async (k) => { await sql`update announcement_deliveries set status = 'FAILED', last_error = 'EXPIRED' where status = 'PENDING' and announcement_id = any(${dead}::uuid[])`.execute(k); });
  // 3) send one batch per channel per company database
  const live = new Map<string, any>((await sql<any>`select * from announcements where status in ('SENDING', 'SENT')`.execute(ctl)).rows.map((a: any) => [a.id, a]));
  if (live.size) {
    const ids = [...live.keys()];
    await per(async (k) => {
      for (const ch of ['in_app', 'email', 'push'] as const) {
        const rows = (await sql<any>`select x.id, x.tenant_id, x.user_id, x.attempts, x.announcement_id as aid, u.email from announcement_deliveries x join users u on u.id = x.user_id and u.tenant_id = x.tenant_id
          where x.channel = ${ch} and x.status = 'PENDING' and x.email_outbox_id is null and x.next_attempt_at <= now() and x.announcement_id = any(${ids}::uuid[]) order by x.next_attempt_at limit ${BATCH[ch]} for update of x skip locked`.execute(k)).rows;
        for (const r of rows) {
          const a = live.get(r.aid); if (!a) continue; const { title, body } = render(a);
          try {
            if (ch === 'in_app') { await sql`insert into notifications (tenant_id, user_id, kind, title, body, link, announcement_id) values (${r.tenant_id}, ${r.user_id}, 'announcement', ${title}, ${body}, '/', ${r.aid})`.execute(k); await sql`update announcement_deliveries set status = 'SENT', sent_at = now(), attempts = attempts + 1 where id = ${r.id}`.execute(k); }
            else if (ch === 'email') { const id = (await sql<{ id: string }>`insert into email_outbox (tenant_id, to_email, subject, body) values (${r.tenant_id}, ${r.email}, ${title}, ${body}) returning id`.execute(k)).rows[0].id; await sql`update announcement_deliveries set email_outbox_id = ${id}, attempts = attempts + 1 where id = ${r.id}`.execute(k); }   // stays PENDING until the mail server accepts it (step 4)
            else { await push.refresh(); if (!push.enabled) { await sql`update announcement_deliveries set status = 'FAILED', last_error = 'PUSH_NOT_CONFIGURED', attempts = attempts + 1 where id = ${r.id}`.execute(k); continue; }
              const n = await push.send(r.tenant_id, [r.user_id], { kind: 'announcement', title, body, link: '/' } as any); await sql`update announcement_deliveries set status = ${n > 0 ? 'SENT' : 'FAILED'}, last_error = ${n > 0 ? null : 'NO_DEVICE'}, sent_at = ${n > 0 ? sql`now()` : null}, attempts = attempts + 1 where id = ${r.id}`.execute(k); }
          } catch (e: any) { const att = r.attempts + 1; await sql`update announcement_deliveries set attempts = ${att}, last_error = ${String(e?.name ?? 'ERROR').slice(0, 60)}, status = ${att >= 5 ? 'FAILED' : 'PENDING'}, next_attempt_at = now() + make_interval(mins => ${Math.min(2 ** att, 60)}) where id = ${r.id}`.execute(k); }   // 2, 4, 8, 16 minutes, then dead-lettered as FAILED
        }
      }
      // 4) e-mail: the mail server accepted it (SENT), or it keeps failing (FAILED); it stays PENDING while queued
      await sql`update announcement_deliveries x set status = 'SENT', sent_at = o.sent_at from email_outbox o where o.id = x.email_outbox_id and x.status = 'PENDING' and o.sent_at is not null`.execute(k);
      await sql`update announcement_deliveries x set status = 'FAILED', last_error = coalesce(left(o.last_error, 60), 'SMTP_FAILED') from email_outbox o where o.id = x.email_outbox_id and x.status = 'PENDING' and o.sent_at is null and o.attempts >= 3`.execute(k);
    });
  }
  // 5) finished: nothing pending in ANY company database
  const pending = new Set<string>(); let complete = true;
  for (const k of dbs) { try { for (const r of (await sql<any>`select distinct announcement_id from announcement_deliveries where status = 'PENDING'`.execute(k)).rows) pending.add(r.announcement_id); } catch { complete = false; } }
  if (complete) await sql`update announcements a set status = 'SENT', finished_at = now() where a.status = 'SENDING' and not (a.id = any(${[...pending]}::uuid[]))`.execute(ctl);
}

type PGuard = { preHandler: (req: FastifyRequest, r: FastifyReply) => Promise<void> };
export function platformAnnouncementRoutes(f: FastifyInstance, d: Deps, g: PGuard) {
  const db = d.db.platform; const who = (req: FastifyRequest) => req.platformAuth!.adminId;
  const log = (req: FastifyRequest, action: string, id: string | null, after?: unknown) => audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: who(req), action, entity: 'announcement', entityId: id ?? undefined, after, ip: req.ip });
  const everyDb = async <T>(fn: (k: typeof db) => Promise<T[]>) => (await d.db.fanOut(fn)).rows;   // bounded concurrency; an unreachable company database is skipped
  const count = async (au: z.infer<typeof audience>) => {
    if (au.type === 'platform_admins') return { users: Number((await sql<any>`select count(*)::int c from platform_admins where not disabled`.execute(db)).rows[0].c), companies: 0 };
    const rows = await everyDb((k) => sql<any>`select count(*)::int users, count(distinct u.tenant_id)::int companies from users u join tenants t on t.id = u.tenant_id left join roles r on r.id = u.role_id and r.tenant_id = u.tenant_id where u.status = 'ACTIVE' and t.status = 'ACTIVE' and ${k === db ? sql`t.db_name is null` : sql`true`} and ${audienceWhere(au)}`.execute(k).then((r) => r.rows));
    return { users: rows.reduce((a: number, r: any) => a + r.users, 0), companies: rows.reduce((a: number, r: any) => a + r.companies, 0) };
  };
  f.post('/platform/announcements/preview', g, async (req) => count(parse(z.object({ audience }).strict(), req.body).audience));
  f.post('/platform/announcements', g, async (req, reply) => {
    const b = parse(createBody, req.body); if (b.draft === false && !b.scheduledAt) b.scheduledAt = new Date().toISOString();
    const rec = await count(b.audience); if (rec.users === 0) throw new HttpError(400, 'NO_RECIPIENTS');
    const id = (await sql<{ id: string }>`insert into announcements (kind, title_ar, title_en, body_ar, body_en, audience, channels, priority, scheduled_at, tz, event_at, expires_at, require_ack, status, created_by)
      values (${b.kind}, ${b.titleAr ?? null}, ${b.titleEn ?? null}, ${b.bodyAr ?? null}, ${b.bodyEn ?? null}, ${JSON.stringify(b.audience)}::jsonb, ${b.channels}, ${b.priority}, ${b.scheduledAt ?? new Date(Date.now() + 86400000).toISOString()}, ${b.tz}, ${b.eventAt ?? null}, ${b.expiresAt ?? null}, ${b.requireAck}, ${b.draft ? 'DRAFT' : 'SCHEDULED'}, ${who(req)}) returning id`.execute(db)).rows[0].id;
    await log(req, 'announcement.created', id, { audience: b.audience.type, recipients: rec.users, channels: b.channels, draft: b.draft }); return reply.code(201).send({ id, recipients: rec });
  });
  const tally = async (ids: string[]) => { const m = new Map<string, Record<string, number>>(); for (const r of await everyDb((k) => sql<any>`select announcement_id, status, count(*)::int c from announcement_deliveries where announcement_id = any(${ids}::uuid[]) group by 1, 2`.execute(k).then((x) => x.rows))) { const o = m.get(r.announcement_id) ?? {}; o[r.status] = (o[r.status] ?? 0) + r.c; m.set(r.announcement_id, o); } return m; };
  f.get('/platform/announcements', g, async () => { const rows = (await sql<any>`select id, kind, title_ar, title_en, audience, channels, priority, scheduled_at, tz, event_at, expires_at, require_ack, status, created_at, started_at, finished_at from announcements order by created_at desc limit 50`.execute(db)).rows;
    const t = await tally(rows.map((r: any) => r.id)); return { announcements: rows.map((r: any) => ({ ...r, counts: t.get(r.id) ?? {} })) }; });
  f.get('/platform/announcements/:id', g, async (req) => {
    const { id } = parse(idParam, req.params); const a = (await sql<any>`select * from announcements where id = ${id}`.execute(db)).rows[0]; if (!a) throw notFound();
    const by = new Map<string, number>(); for (const r of await everyDb((k) => sql<any>`select channel, status, count(*)::int c from announcement_deliveries where announcement_id = ${id} group by 1, 2`.execute(k).then((x) => x.rows))) by.set(r.channel + '|' + r.status, (by.get(r.channel + '|' + r.status) ?? 0) + r.c);
    const fl = new Map<string, number>(); for (const r of await everyDb((k) => sql<any>`select channel, last_error, count(*)::int c from announcement_deliveries where announcement_id = ${id} and status = 'FAILED' group by 1, 2`.execute(k).then((x) => x.rows))) fl.set(r.channel + '|' + r.last_error, (fl.get(r.channel + '|' + r.last_error) ?? 0) + r.c);
    return { announcement: a, byChannel: [...by].map(([k, c]) => ({ channel: k.split('|')[0], status: k.split('|')[1], c })).sort((x, y) => (x.channel + x.status).localeCompare(y.channel + y.status)),
      failures: [...fl].map(([k, c]) => ({ channel: k.split('|')[0], last_error: k.split('|')[1], c })).sort((x, y) => y.c - x.c).slice(0, 10), preview: render(a) };
  });
  const mutate = (path: string, q: (id: string) => any, ok: string) => f.post(`/platform/announcements/:id/${path}`, g, async (req) => { const { id } = parse(idParam, req.params); const r = await q(id).execute(db); if (!r.rows.length) throw new HttpError(409, 'NOT_ALLOWED_IN_THIS_STATE'); await log(req, `announcement.${ok}`, id); return { id, status: ok }; });
  mutate('cancel', (id) => sql`update announcements set status = 'CANCELLED', finished_at = now() where id = ${id} and status in ('DRAFT', 'SCHEDULED', 'SENDING') returning id`, 'cancelled');
  mutate('send-now', (id) => sql`update announcements set status = 'SCHEDULED', scheduled_at = now() where id = ${id} and status in ('DRAFT', 'SCHEDULED') returning id`, 'sent_now');
  f.post('/platform/announcements/:id/retry-failed', g, async (req) => {
    const { id } = parse(idParam, req.params); let n = 0;
    for (const k of await d.db.everyPlatform()) { try { n += Number((await sql`update announcement_deliveries set status = 'PENDING', attempts = 0, last_error = null, next_attempt_at = now(), email_outbox_id = null where announcement_id = ${id} and status = 'FAILED' and coalesce(last_error, '') <> 'EXPIRED'`.execute(k)).numAffectedRows ?? 0); } catch { /* that company's database is unreachable right now; the others are retried */ } }
    await sql`update announcements set status = 'SENDING', finished_at = null where id = ${id} and status = 'SENT'`.execute(db); await log(req, 'announcement.retry_failed', id, { count: n }); return { retried: n };
  });
}

/** What a person sees: the announcements they must acknowledge, and the button to do it. (Reading is tracked through the notification bell.) */
export function announcementRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const g = { preHandler: guard({ allowReadOnly: true, allowLocked: true }) };
  f.get('/announcements/pending', g, async (req) => { const a = req.auth!; return d.db.withTenant(a.tenantId, async ({ trx }) => ({ announcements: (await sql<any>`select x.announcement_id as id, n.title, n.body, x.status, n.created_at from announcement_deliveries x join notifications n on n.announcement_id = x.announcement_id and n.user_id = x.user_id
    where x.user_id = ${a.userId} and x.channel = 'in_app' and x.require_ack and x.status in ('SENT', 'DELIVERED', 'READ') order by n.created_at desc limit 5`.execute(trx)).rows })); });
  f.post('/announcements/:id/ack', { ...g, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    const r = await d.db.withTenant(a.tenantId, ({ trx }) => sql`update announcement_deliveries set status = 'ACKNOWLEDGED', ack_at = now(), read_at = coalesce(read_at, now()) where announcement_id = ${id} and user_id = ${a.userId} and channel = 'in_app' and status in ('SENT', 'DELIVERED', 'READ') returning id`.execute(trx));
    if (!r.rows.length) throw notFound(); return { id, status: 'ACKNOWLEDGED' };
  });
}
