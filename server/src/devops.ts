// Deployment Center (release approval with a checklist), scheduled maintenance windows with a public status page, and per-company usage, quotas and cost visibility.
// The app never runs a deployment itself (no shell access by design): it records approvals and gives the exact commands for the operator to run.
import { sql } from 'kysely';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import { audit } from './audit.js';
import { HttpError, notFound } from './errors.js';
import { parse, uuid } from './validators.js';
import { VERSION } from './ops.js';

type PGuard = { preHandler: (req: FastifyRequest, r: FastifyReply) => Promise<void> };
const idParam = z.object({ id: uuid }).strict();
const CHECKS = ['testsPassed', 'backupTaken', 'migrationsBackwardCompatible', 'rollbackPlanWritten'] as const;

export function runbook(r: { version: string; environment: string }) {
  return [`# Release ${r.version} → ${r.environment}`, '', '1. Backup (encrypted, verified):', '   ./deploy/backup.sh', '2. Migrations (control database, then every company database):', '   npx tsx server/scripts/migrate-all.ts',
    '3. Rolling restart, one instance at a time (each drains: /health/ready turns 503, running requests finish):', '   docker compose up -d --no-deps --build app    # single instance: short gap; with 2+ instances use docker-compose.scale.yml and restart them one by one',
    '4. Watch Studio → Operations for 15 minutes: error rate and p95 must stay at the old level.', '5. If worse for 5 minutes: roll back the CODE (previous image/tarball). Do not roll the database back; migrations in a release are backward compatible.'].join('\n');
}

export function devopsRoutes(f: FastifyInstance, d: Deps, g: PGuard) {
  const db = d.db.platform; const who = (req: FastifyRequest) => req.platformAuth!.adminId;
  const log = (req: FastifyRequest, action: string, entity: string, id: string | null, after?: unknown) => audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: who(req), action, entity, entityId: id ?? undefined, after, ip: req.ip });

  // ---- releases ----
  const createBody = z.object({ version: z.string().trim().min(1).max(40).regex(/^[\w.+-]+$/), environment: z.enum(['staging', 'production']), notes: z.string().trim().max(4000).default('') }).strict();
  f.get('/platform/releases', g, async () => ({ current: VERSION, releases: (await sql<any>`select r.*, c.email created_by_email, a.email approved_by_email from releases r left join platform_admins c on c.id = r.created_by left join platform_admins a on a.id = r.approved_by order by r.created_at desc limit 50`.execute(db)).rows }));
  f.post('/platform/releases', g, async (req, reply) => {
    const b = parse(createBody, req.body);
    const id = (await sql<{ id: string }>`insert into releases (version, environment, notes, created_by) values (${b.version}, ${b.environment}, ${b.notes}, ${who(req)}) returning id`.execute(db)).rows[0].id; await log(req, 'release.created', 'release', id, b); return reply.code(201).send({ id });
  });
  f.get('/platform/releases/:id/runbook', g, async (req) => { const { id } = parse(idParam, req.params); const r = (await sql<any>`select version, environment from releases where id = ${id}`.execute(db)).rows[0]; if (!r) throw notFound(); return { runbook: runbook(r) }; });
  const approveBody = z.object({ checks: z.object({ testsPassed: z.literal(true), backupTaken: z.literal(true), migrationsBackwardCompatible: z.literal(true), rollbackPlanWritten: z.literal(true) }), confirm: z.literal(true) }).strict();
  f.post('/platform/releases/:id/approve', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(approveBody, req.body);   // every box must be ticked: a partial approval does not exist
    const r = (await sql<any>`select * from releases where id = ${id}`.execute(db)).rows[0]; if (!r) throw notFound(); if (r.status !== 'DRAFT') throw new HttpError(409, 'NOT_DRAFT');
    if (r.environment === 'production') {
      const staged = (await sql<any>`select 1 from releases where version = ${r.version} and environment = 'staging' and status = 'DEPLOYED'`.execute(db)).rows.length;
      if (!staged) throw new HttpError(409, 'STAGING_FIRST');                           // production only gets what already ran on staging
      const admins = Number((await sql<any>`select count(*) c from platform_admins where not disabled`.execute(db)).rows[0].c);
      if (admins > 1 && r.created_by === who(req)) throw new HttpError(409, 'SECOND_APPROVER_REQUIRED');   // four eyes whenever a second admin exists
    }
    await sql`update releases set status = 'APPROVED', checks = ${JSON.stringify(b.checks)}::jsonb, approved_by = ${who(req)}, approved_at = now() where id = ${id}`.execute(db);
    await log(req, 'release.approved', 'release', id, { version: r.version, environment: r.environment }); return { id, status: 'APPROVED' };
  });
  f.post('/platform/releases/:id/deployed', g, async (req) => {
    const { id } = parse(idParam, req.params); parse(z.object({ confirm: z.literal(true) }), req.body); const r = await sql`update releases set status = 'DEPLOYED', deployed_at = now() where id = ${id} and status = 'APPROVED' returning id`.execute(db);
    if (!r.rows.length) throw new HttpError(409, 'NOT_APPROVED'); await log(req, 'release.deployed', 'release', id); return { id, status: 'DEPLOYED' };
  });
  f.post('/platform/releases/:id/rollback', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(z.object({ reason: z.string().trim().min(3).max(500), confirm: z.literal(true) }).strict(), req.body);
    const r = await sql`update releases set status = 'ROLLED_BACK', rolled_back_at = now(), rollback_reason = ${b.reason} where id = ${id} and status = 'DEPLOYED' returning id`.execute(db);
    if (!r.rows.length) throw new HttpError(409, 'NOT_DEPLOYED'); await log(req, 'release.rolled_back', 'release', id, b); return { id, status: 'ROLLED_BACK', next: 'Redeploy the previous version with the same runbook; do not restore the database unless data was lost.' };
  });

  // ---- maintenance windows ----
  const winBody = z.object({ startsAt: z.string().datetime(), endsAt: z.string().datetime(), messageAr: z.string().trim().max(300).optional(), messageEn: z.string().trim().max(300).optional() }).strict()
    .refine((b) => Date.parse(b.endsAt) > Date.parse(b.startsAt) && Date.parse(b.endsAt) > Date.now(), 'window must end in the future, after it starts').refine((b) => b.messageAr || b.messageEn, 'a message is required');
  f.get('/platform/maintenance', g, async () => ({ windows: (await sql<any>`select * from maintenance_windows order by starts_at desc limit 30`.execute(db)).rows }));
  f.post('/platform/maintenance', g, async (req, reply) => {
    const b = parse(winBody, req.body); const id = (await sql<{ id: string }>`insert into maintenance_windows (starts_at, ends_at, message_ar, message_en, created_by) values (${b.startsAt}, ${b.endsAt}, ${b.messageAr ?? null}, ${b.messageEn ?? null}, ${who(req)}) returning id`.execute(db)).rows[0].id;
    await log(req, 'maintenance.scheduled', 'maintenance_window', id, b); return reply.code(201).send({ id });
  });
  f.post('/platform/maintenance/:id/cancel', g, async (req) => {
    const { id } = parse(idParam, req.params); const r = (await sql<any>`update maintenance_windows set status = 'CANCELLED' where id = ${id} and status in ('SCHEDULED', 'ACTIVE') returning status`.execute(db)).rows[0]; if (!r) throw new HttpError(409, 'NOT_ALLOWED_IN_THIS_STATE');
    await endIfOurs(d, id); await log(req, 'maintenance.cancelled', 'maintenance_window', id); return { id, status: 'CANCELLED' };
  });

  // ---- usage, quotas, costs ----
  const quotaBody = z.object({ maxStorageMb: z.number().int().min(1).max(10_000_000).nullable(), maxEmailsMonth: z.number().int().min(1).max(100_000_000).nullable(), maxFileMb: z.number().int().min(1).max(5_000_000).nullable().optional() }).strict();
  f.put('/platform/tenants/:id/quotas', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(quotaBody, req.body); if (!(await sql`select 1 from tenants where id = ${id}`.execute(db)).rows.length) throw notFound();
    await sql`insert into tenant_quotas (company_id, max_storage_mb, max_emails_month, max_file_mb) values (${id}, ${b.maxStorageMb}, ${b.maxEmailsMonth}, ${b.maxFileMb ?? null}) on conflict (company_id) do update set max_file_mb = excluded.max_file_mb, max_storage_mb = excluded.max_storage_mb, max_emails_month = excluded.max_emails_month, updated_at = now()`.execute(db);
    await log(req, 'quota.set', 'tenant', id, b); return { ok: true };
  });
  const costBody = z.object({ currency: z.string().trim().length(3).toUpperCase(), serverMonthly: z.number().min(0).max(1e9).optional(), storagePerGbMonth: z.number().min(0).max(1e6).optional(), emailPerThousand: z.number().min(0).max(1e6).optional() }).strict();
  f.put('/platform/costs', g, async (req) => { const b = parse(costBody, req.body); await sql`insert into integrations (key, config, updated_by) values ('costs', ${JSON.stringify(b)}::jsonb, ${who(req)}) on conflict (key) do update set config = excluded.config, updated_at = now()`.execute(db); await log(req, 'costs.set', 'integration', null, b); return { ok: true }; });
  f.get('/platform/usage', g, async () => {
    const costs = (await sql<any>`select config from integrations where key = 'costs'`.execute(db)).rows[0]?.config ?? null;
    const quotas = new Map((await sql<any>`select * from tenant_quotas`.execute(db)).rows.map((q: any) => [q.company_id, q]));
    const rows: any[] = [];
    rows.push(...(await d.db.fanOut(async (k) => { const own = k !== db; return (await sql<any>`select t.id, t.slug, t.name, t.db_name,
        (select count(*)::int from users u where u.tenant_id = t.id and u.status = 'ACTIVE') users,
        (select coalesce(sum(size_bytes), 0)::bigint from documents x where x.tenant_id = t.id) storage_bytes,
        (select count(*)::int from email_outbox e where e.tenant_id = t.id and e.sent_at is not null and e.sent_at > date_trunc('month', now())) emails_month
        from tenants t where t.status <> 'DELETED' and ${own ? sql`true` : sql`t.db_name is null`}`.execute(k)).rows; })).rows);   // every company database, bounded concurrency
    const dbSize = async (name: string) => Number((await sql<any>`select pg_database_size(${name}) s`.execute(db)).rows[0].s);
    const out = [];
    for (const r of rows) {
      const q: any = quotas.get(r.id); const storage = Number(r.storage_bytes);
      out.push({ id: r.id, slug: r.slug, name: r.name, users: r.users, storageMb: Math.round(storage / 1e5) / 10, emailsThisMonth: r.emails_month, databaseBytes: r.db_name ? await dbSize(r.db_name) : null,
        quota: q ? { maxStorageMb: q.max_storage_mb, maxEmailsMonth: q.max_emails_month, maxFileMb: q.max_file_mb ?? null } : null, over: { storage: !!q?.max_storage_mb && storage / 1e6 > q.max_storage_mb, emails: !!q?.max_emails_month && r.emails_month > q.max_emails_month },
        estimatedCost: costs ? Math.round(((storage / 1e9) * (costs.storagePerGbMonth ?? 0) + (r.emails_month / 1000) * (costs.emailPerThousand ?? 0)) * 100) / 100 : null });
    }
    // the cost figures come only from the unit prices YOU entered; none are assumed. Server cost is shared, so it is shown as a total and a per-company share.
    return { costs, companies: out, totals: { companies: out.length, storageMb: Math.round(out.reduce((a, x) => a + x.storageMb, 0)), emailsThisMonth: out.reduce((a, x) => a + x.emailsThisMonth, 0), serverMonthly: costs?.serverMonthly ?? null, serverSharePerCompany: costs?.serverMonthly && out.length ? Math.round((costs.serverMonthly / out.length) * 100) / 100 : null } };
  });
}

/** Runs every 30 s on the leader: opens a window when it starts, closes it when it ends. Only maintenance the window itself switched on is switched off again. */
export async function maintenanceTick(d: Deps) {
  const db = d.db.platform;
  const due = (await sql<any>`update maintenance_windows set status = 'ACTIVE' where status = 'SCHEDULED' and starts_at <= now() and ends_at > now() returning id, message_ar, message_en`.execute(db)).rows[0];
  if (due) {
    const m = await d.db.platformSettings(); if (!m.maintenance.on) {   // never override maintenance the owner switched on by hand
      const msg = [due.message_ar, due.message_en].filter(Boolean).join(' / ');
      await sql`insert into platform_settings (key, value) values ('maintenance_on', 'true'::jsonb), ('maintenance_message', ${JSON.stringify(msg)}::jsonb), ('maintenance_window', ${JSON.stringify(due.id)}::jsonb) on conflict (key) do update set value = excluded.value`.execute(db); d.db.invalidateSettings(); await d.redis.incr('ge:all');
    }
  }
  for (const w of (await sql<any>`update maintenance_windows set status = case when status = 'SCHEDULED' then 'DONE' else 'DONE' end where status in ('ACTIVE', 'SCHEDULED') and ends_at <= now() returning id`.execute(db)).rows) await endIfOurs(d, w.id);
}
async function endIfOurs(d: Deps, windowId: string) {
  const db = d.db.platform; const cur = (await sql<any>`select value from platform_settings where key = 'maintenance_window'`.execute(db)).rows[0]?.value;
  if (cur !== windowId) return;
  await sql`update platform_settings set value = 'false'::jsonb where key = 'maintenance_on'`.execute(db); await sql`update platform_settings set value = 'null'::jsonb where key = 'maintenance_window'`.execute(db); d.db.invalidateSettings(); await d.redis.incr('ge:all');
}

/** Public status page: no login, no internal detail. */
export function statusRoutes(f: FastifyInstance, d: Deps) {
  const data = async () => {
    const s = await d.db.platformSettings();
    const upcoming = (await sql<any>`select starts_at, ends_at, message_ar, message_en, status from maintenance_windows where status in ('SCHEDULED', 'ACTIVE') and ends_at > now() order by starts_at limit 5`.execute(d.db.platform)).rows;
    const open = Number((await sql<any>`select count(*) c from incidents where status not in ('RESOLVED', 'CLOSED') and severity in ('major', 'critical')`.execute(d.db.platform)).rows[0].c);
    return { status: s.maintenance.on ? 'maintenance' : open > 0 ? 'degraded' : 'operational', message: s.maintenance.on ? s.maintenance.message : '', upcoming: upcoming.map((u: any) => ({ startsAt: u.starts_at, endsAt: u.ends_at, messageAr: u.message_ar, messageEn: u.message_en, active: u.status === 'ACTIVE' })), at: new Date().toISOString() };
  };
  f.get('/status.json', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (_r, reply) => reply.header('cache-control', 'public, max-age=15').send(await data()));
  f.get('/status', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (_r, reply) => {
    const v = await data(); const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
    const label = { operational: 'All systems operational / كل الأنظمة تعمل', maintenance: 'Under maintenance / تحت الصيانة', degraded: 'Service degraded / أداء متأثر' }[v.status]!;
    return reply.type('text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'").header('cache-control', 'public, max-age=15').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Status</title><style>body{font:16px system-ui;max-width:560px;margin:40px auto;padding:0 16px}.s{padding:16px;border-radius:12px;background:${v.status === 'operational' ? '#e6f6ec' : v.status === 'maintenance' ? '#fff4d6' : '#fde4e4'}}</style><h1>Muhandes Manager</h1><div class="s"><b>${label}</b>${v.message ? `<p>${esc(v.message)}</p>` : ''}</div>${v.upcoming.length ? '<h3>Scheduled maintenance</h3>' + v.upcoming.map((u: any) => `<p>${esc(new Date(u.startsAt).toUTCString())} → ${esc(new Date(u.endsAt).toUTCString())}<br>${esc(u.messageEn ?? u.messageAr ?? '')} ${esc(u.messageAr ?? '')}</p>`).join('') : ''}`);
  });
}
