import { opsRoutes } from '../ops.js';
import { platformLegalRoutes } from '../legal.js';
import { integrationRoutes } from '../integrations.js';
import { devopsRoutes } from '../devops.js';
import { mailConfig } from '../mailconf.js';
import { platformHealthRoutes } from '../platform-health.js';
import { platformSecurityRoutes } from '../security.js';
import { platformAnnouncementRoutes } from '../announce.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { verify as totpVerify } from 'otplib';
import { type Deps, COOKIE } from '../deps.js';
import { HttpError, forbidden, notFound, unauthorized } from '../errors.js';
import { email, parse, uuid } from '../validators.js';
import { ENTER_KEY } from './support.js';
import { randomBytes } from 'node:crypto';
import { safeEqual } from '../crypto.js';
import { uuidv7 } from '../uuid7.js';
import { audit, queueMail } from '../audit.js';
import { jsonb } from '../db.js';
import { idempotencyKey, once } from '../idempotency.js';
import { computeLicense } from '../license.js';
import { csrfFor } from '../guard.js';
import { grantSubscription } from '../subscriptions.js';
import { notify } from '../notify.js';

const loginBody = z.object({ email, password: z.string().min(1).max(128), totp: z.string().regex(/^\d{6}$/) }).strict();
const money = z.number().int().min(0).max(1_000_000_000_00);
const features = z.record(z.string().max(40), z.union([z.boolean(), z.number(), z.string().max(80)]));
// Field schemas carry NO defaults. Zod 4 applies defaults inside .partial(), which would reset a plan's
// active/features/sortOrder on every PATCH, so defaults exist only on the create schema.
const planField = {
  name: z.string().trim().min(2).max(80), currency: z.string().regex(/^[A-Z]{3}$/),
  prices: z.object({ m3: money, m6: money, m12: money, m24: money.optional(), m36: money.optional() }).strict(), maxUsers: z.number().int().min(1).max(100000),
  features, active: z.boolean(), sortOrder: z.number().int().min(0).max(10000),
};
const planBody = z.object({
  code: z.string().regex(/^[a-z0-9_-]{2,40}$/), name: planField.name, currency: planField.currency.default('EGP'),
  prices: planField.prices, maxUsers: planField.maxUsers, features: planField.features.default({}),
  active: planField.active.default(true), sortOrder: planField.sortOrder.default(0),
}).strict();
const planPatch = z.object(planField).partial().strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');
const settingsBody = z.object({
  trialDays: z.number().int().min(0).max(365).optional(),
  readonlyGraceDays: z.number().int().min(0).max(90).optional(),
  reminderDays: z.array(z.number().int().min(1).max(365)).min(1).max(6).optional(),
  paymentInstructions: z.string().trim().max(2000).optional(),
  supportContact: z.string().trim().max(500).optional(),
  registrationOpen: z.boolean().optional(),
  // developer controls, pushed to every company within ~30 s (their open apps re-read /auth/me)
  announcementText: z.string().trim().max(500).optional(),
  announcementLevel: z.enum(['info', 'warn', 'bad']).optional(),
  maintenanceOn: z.boolean().optional(),
  maintenanceMessage: z.string().trim().max(300).optional(),
  flags: z.partialRecord(z.enum(['tasks', 'workload', 'attendance', 'documents', 'payments', 'finance', 'payroll']), z.boolean()).optional(),
}).strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');
const subBody = z.object({ planId: uuid, months: z.union([z.literal(3), z.literal(6), z.literal(12), z.literal(24), z.literal(36)]),
  kind: z.enum(['PAID', 'MANUAL']).default('MANUAL'), paymentRef: z.string().trim().max(120).optional() }).strict();
const idParam = z.object({ id: uuid }).strict();
const statusBody = z.object({ status: z.enum(['ACTIVE', 'SUSPENDED']) }).strict();

export async function platformRoutes(f: FastifyInstance, d: Deps) {
  const db = d.db.platform;
  const limit = { config: { rateLimit: { max: d.cfg.AUTH_RATE_MAX, timeWindow: '1 minute' } } };

  const platformGuard = async (req: FastifyRequest, _r: FastifyReply) => {
    const raw = req.cookies[COOKIE.pat];
    if (!raw) throw unauthorized();
    let c;
    try { c = await d.tokens.verifyPlatform(raw); } catch { throw unauthorized(); }
    if (await d.revocations.isRevoked({ sid: c.sid, userId: c.adminId, ims: c.ims })) throw unauthorized('SESSION_REVOKED');
    if (!['GET', 'HEAD'].includes(req.method)) {
      const h = req.headers['x-csrf-token'];
      if (typeof h !== 'string' || !safeEqual(h, csrfFor(d, c.sid))) throw forbidden('CSRF');
    }
    const a = await db.selectFrom('platform_admins').select(['id', 'disabled']).where('id', '=', c.adminId).executeTakeFirst();
    if (!a || a.disabled) throw forbidden('ACCOUNT_DISABLED');
    req.platformAuth = { adminId: c.adminId, sid: c.sid };
  };
  const g = { preHandler: platformGuard };
  opsRoutes(f, d, g);   // Operations Center (src/ops.ts)
  platformAnnouncementRoutes(f, d, g); integrationRoutes(f, d, g); devopsRoutes(f, d, g); platformLegalRoutes(f, d, g);   // announcements (src/announce.ts)
  platformSecurityRoutes(f, d, g);   // sign-in policy and the platform security dashboard (src/security.ts)
  platformHealthRoutes(f, d, g);   // alerts, errors, incidents, safe actions (src/platform-health.ts)

  f.post('/platform/auth/login', limit, async (req, reply) => {
    const b = parse(loginBody, req.body);
    const invalid = () => unauthorized('INVALID_CREDENTIALS');
    if (await d.loginGuard.ipBlocked(req.ip)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS');
    if (await d.loginGuard.locked('platform', b.email, req.ip)) { await d.passwords.burn(b.password); throw invalid(); }
    const a = await db.selectFrom('platform_admins').selectAll().where('email', '=', b.email).executeTakeFirst();
    const ok = a ? await d.passwords.verify(a.password_hash, b.password) : (await d.passwords.burn(b.password), false);
    let good = !!a && ok && !a.disabled;
    if (good) {
      const t = await totpVerify({ secret: d.keyring.decryptPlatform('totp', a!.totp_secret_enc), token: b.totp, epochTolerance: 30 });
      good = t.valid && (await d.redis.set(`totp:p:${a!.id}:${b.totp}`, '1', 'EX', 90, 'NX')) === 'OK';
    }
    if (!good) {
      await d.loginGuard.fail('platform', b.email, req.ip);
      await audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: a?.id, action: 'platform.login_failed', ip: req.ip });
      throw invalid();
    }
    await d.loginGuard.reset('platform', b.email, req.ip);
    const sid = uuidv7();
    reply.setCookie(COOKIE.pat, await d.tokens.signPlatform({ adminId: a!.id, sid }),
      { secure: true, sameSite: 'strict', path: '/', httpOnly: true, maxAge: 15 * 60 });
    await audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: a!.id, action: 'platform.login', ip: req.ip });
    return { csrfToken: csrfFor(d, sid) };
  });

  f.post('/platform/auth/logout', g, async (req, reply) => {
    await d.revocations.revokeSession(req.platformAuth!.sid);
    reply.clearCookie(COOKIE.pat, { path: '/', secure: true, sameSite: 'strict' });
    return reply.code(204).send();
  });

  // ---- dynamic plans: the only place prices exist ----
  const planRow = (p: any) => ({ id: p.id, code: p.code, name: p.name, currency: p.currency, maxUsers: p.max_users, features: p.features,
    prices: { m3: Number(p.price_3m_minor), m6: Number(p.price_6m_minor), m12: Number(p.price_12m_minor), m24: p.price_24m_minor == null ? null : Number(p.price_24m_minor), m36: p.price_36m_minor == null ? null : Number(p.price_36m_minor) }, active: p.active, sortOrder: p.sort_order, version: p.version });
  f.get('/platform/plans', g, async () => ({ plans: (await db.selectFrom('subscription_plans').selectAll().orderBy('sort_order').execute()).map(planRow) }));
  f.post('/platform/plans', g, async (req, reply) => {
    const b = parse(planBody, req.body);
    let p: any;
    try {
      p = await db.insertInto('subscription_plans').values({ code: b.code, name: b.name, currency: b.currency, price_3m_minor: b.prices.m3,
        price_6m_minor: b.prices.m6, price_12m_minor: b.prices.m12, price_24m_minor: b.prices.m24 ?? null, price_36m_minor: b.prices.m36 ?? null, max_users: b.maxUsers, features: JSON.stringify(b.features),
        active: b.active, sort_order: b.sortOrder }).returningAll().executeTakeFirstOrThrow();
    } catch (e: any) { if (e?.code === '23505') throw new HttpError(409, 'PLAN_CODE_TAKEN'); throw e; }
    await audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: req.platformAuth!.adminId, action: 'plan.created', entity: 'plan', entityId: p.id, after: b, ip: req.ip });
    return reply.code(201).send(planRow(p));
  });
  // A price change affects NEW subscriptions only: existing ones keep the price copied at purchase (grandfathered).
  f.patch('/platform/plans/:id', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(planPatch, req.body);
    const set: Record<string, unknown> = {};
    if (b.name !== undefined) set.name = b.name;
    if (b.currency !== undefined) set.currency = b.currency;
    if (b.prices) Object.assign(set, { price_3m_minor: b.prices.m3, price_6m_minor: b.prices.m6, price_12m_minor: b.prices.m12, price_24m_minor: b.prices.m24 ?? null, price_36m_minor: b.prices.m36 ?? null });
    if (b.maxUsers !== undefined) set.max_users = b.maxUsers;
    if (b.features !== undefined) set.features = JSON.stringify(b.features);
    if (b.active !== undefined) set.active = b.active;
    if (b.sortOrder !== undefined) set.sort_order = b.sortOrder;
    const p = await db.updateTable('subscription_plans').set(set).where('id', '=', id).returningAll().executeTakeFirst();
    if (!p) throw notFound();
    await audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: req.platformAuth!.adminId, action: 'plan.updated', entity: 'plan', entityId: id, after: b, ip: req.ip });
    return planRow(p);
  });

  // ---- platform settings (trial days, read-only window, reminder schedule) ----
  f.get('/platform/settings', g, async () => ({ ...(await d.db.platformSettings()), mailConfigured: (await mailConfig(d)).source !== 'none' }));
  f.patch('/platform/settings', g, async (req) => {
    const b = parse(settingsBody, req.body);
    const map: [keyof typeof b, string][] = [['trialDays', 'trial_days'], ['readonlyGraceDays', 'readonly_grace_days'], ['reminderDays', 'reminder_days'], ['paymentInstructions', 'payment_instructions'], ['supportContact', 'support_contact'], ['registrationOpen', 'registration_open'], ['announcementText', 'announcement_text'], ['announcementLevel', 'announcement_level'], ['maintenanceOn', 'maintenance_on'], ['maintenanceMessage', 'maintenance_message'], ['flags', 'feature_flags']];
    for (const [k, col] of map) {
      if (b[k] === undefined) continue;
      await sql`insert into platform_settings (key, value) values (${col}, ${jsonb(k === 'reminderDays' ? [...(b.reminderDays ?? [])].sort((x, y) => y - x) : b[k])})
        on conflict (key) do update set value = excluded.value`.execute(db);
    }
    d.db.invalidateSettings();
    await audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: req.platformAuth!.adminId, action: 'settings.updated', after: b, ip: req.ip });
    return d.db.platformSettings();
  });

  // ---- one database per company: platform code that touches a company's own rows goes to the database that holds them ----
  const locate = async (table: 'subscriptions' | 'license_requests' | 'master_nodes', id: string) => { for (const k of await d.db.everyPlatform()) { try { if ((await sql`select 1 from ${sql.table(table)} where id = ${id}`.execute(k)).rows.length) return k; } catch { /* a company database that cannot be reached is skipped */ } } throw notFound(); };
  const eachDb = async <T>(fn: (k: typeof db) => Promise<T[]>) => (await d.db.fanOut(fn)).rows;
  // ---- tenants and their subscriptions ----
  f.get('/platform/tenants', g, async () => {
    const s = await d.db.platformSettings();
    const rows = (await eachDb((k) => sql<any>`select t.id, t.slug, t.name, t.status, t.created_at,
      (select count(*) from users u where u.tenant_id = t.id and u.status = 'ACTIVE') as users,
      (select row_to_json(x) from (select expires_at, max_users, plan_name, features from subscriptions
        where tenant_id = t.id and status = 'ACTIVE' and starts_at <= now() order by expires_at desc limit 1) x) as sub
      from tenants t where ${k === db ? sql`t.db_name is null` : sql`true`} order by t.created_at desc`.execute(k).then((r) => r.rows))).sort((a: any, b: any) => +new Date(b.created_at) - +new Date(a.created_at));
    return { tenants: rows.map((r: any) => ({ id: r.id, slug: r.slug, name: r.name, status: r.status, createdAt: r.created_at,
      activeUsers: Number(r.users), license: computeLicense(r.sub ? { ...r.sub, expires_at: new Date(r.sub.expires_at) } : null, new Date(), s) })) };
  });

  // Manual activation/renewal (bank transfer, InstaPay, wallet) or after a gateway payment.
  // Renewal starts at the previous expiry, so paying late never gifts free days; a long-dead licence restarts from now.
  f.post('/platform/tenants/:id/subscriptions', g, async (req, reply) => {
    const { id } = parse(idParam, req.params); const b = parse(subBody, req.body);
    const key = idempotencyKey(req.headers['idempotency-key']);
    const adminId = req.platformAuth!.adminId;
    const tdb = await d.db.platformFor(id); const plan = (await sql<any>`select * from subscription_plans where id = ${b.planId} and active`.execute(db)).rows[0];   // plans live in the control database
    const out = await tdb.transaction().execute((trx) => once(trx, id, key, 'subscription:create', b, async () => {
      if (!(await sql`select id from tenants where id = ${id} for update`.execute(trx)).rows.length) throw notFound();
      if (!plan) throw new HttpError(400, 'PLAN_NOT_AVAILABLE');
      if (plan[`price_${b.months}m_minor`] == null) throw new HttpError(400, 'DURATION_NOT_OFFERED'); // 24/36 months exist only where the plan has a price
      const price = Number(plan[`price_${b.months}m_minor`]);
      const row = await grantSubscription(trx, { tenantId: id, plan, months: b.months, price, kind: b.kind, paymentRef: b.paymentRef, adminId, ip: req.ip });
      return { status: 201, body: { id: row.id, startsAt: row.starts_at, expiresAt: row.expires_at, priceMinor: price, currency: plan.currency } };
    }));
    return reply.code(out.status).header('Idempotent-Replayed', String(out.replayed)).send(out.body);
  });

  // ---- customer requests to subscribe/renew: the operator checks the payment, then approves ----
  const decideBody = z.object({ note: z.string().trim().max(500).optional(), paymentRef: z.string().trim().max(120).optional() }).strict();
  f.get('/platform/license-requests', g, async () => { const PLAN_NAMES = new Map<string, string>((await sql<any>`select id, name from subscription_plans`.execute(db)).rows.map((x: any) => [x.id, x.name])); return { requests: (await eachDb((k) => sql<any>`select r.id, r.status, r.months, r.price_minor, r.currency, r.payment_ref, r.note, r.created_at, r.decided_at, t.slug, t.name as tenant_name, r.plan_id
    from license_requests r join tenants t on t.id = r.tenant_id order by (r.status = 'PENDING') desc, r.created_at desc limit 200`.execute(k).then((r) => r.rows))).sort((a: any, b: any) => +new Date(b.created_at) - +new Date(a.created_at)).slice(0, 200)
    .map((r: any) => ({ id: r.id, status: r.status, months: r.months, priceMinor: Number(r.price_minor), currency: r.currency, paymentRef: r.payment_ref, note: r.note, createdAt: r.created_at, decidedAt: r.decided_at, tenantSlug: r.slug, tenantName: r.tenant_name, planName: PLAN_NAMES.get(r.plan_id) })) }; });
  const decide = (approve: boolean) => async (req: FastifyRequest) => {
    const { id } = parse(idParam, req.params); const b = parse(decideBody, req.body); const adminId = req.platformAuth!.adminId;
    const kdb = await locate('license_requests', id);
    return kdb.transaction().execute(async (trx) => {
      const r = (await sql<any>`select * from license_requests where id = ${id} for update`.execute(trx)).rows[0];
      if (!r) throw notFound(); if (r.status !== 'PENDING') throw new HttpError(409, 'NOT_PENDING');
      await sql`select id from tenants where id = ${r.tenant_id} for update`.execute(trx);
      if (approve) {
        const plan = (await sql<any>`select * from subscription_plans where id = ${r.plan_id}`.execute(db)).rows[0];
        await grantSubscription(trx, { tenantId: r.tenant_id, plan, months: r.months, price: Number(r.price_minor), kind: 'MANUAL', paymentRef: b.paymentRef ?? r.payment_ref, adminId, ip: req.ip }); // the price the customer was quoted, even if the plan changed since
      }
      await sql`update license_requests set status = ${approve ? 'APPROVED' : 'REJECTED'}, decided_at = now(), decision_note = ${b.note ?? null} where id = ${id}`.execute(trx);
      const owners = (await sql<any>`select id, email from users where tenant_id = ${r.tenant_id} and is_owner`.execute(trx)).rows;
      for (const o of owners) {
        await notify(trx, r.tenant_id, [o.id], { kind: approve ? 'license.approved' : 'license.rejected', title: approve ? 'Your subscription is active' : 'Your subscription request was declined', body: b.note, link: '/license' });
        await queueMail(trx, r.tenant_id, o.email, approve ? 'Your subscription is active' : 'Your subscription request was declined', approve ? 'Your payment was confirmed and the subscription is now active. Thank you.' : (b.note ?? 'Contact us for details.'));
      }
      await audit(trx, r.tenant_id, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: approve ? 'license.request_approved' : 'license.request_rejected', entity: 'license_request', entityId: id, ip: req.ip });
      return { id, status: approve ? 'APPROVED' : 'REJECTED' };
    });
  };
  f.post('/platform/license-requests/:id/approve', g, decide(true));
  f.post('/platform/license-requests/:id/reject', g, decide(false));

  // ---- licence centre: overview, one company in depth, stop / extend / re-seat a subscription, revoke a Master Node ----
  const subActionBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
  const cancelBody = subActionBody.extend({ mode: z.enum(['LOCK_NOW', 'END_TODAY']) }).strict();
  const extendBody = subActionBody.extend({ days: z.number().int().min(1).max(366) }).strict();
  const seatsBody = subActionBody.extend({ maxUsers: z.number().int().min(1).max(100000) }).strict();
  f.get('/platform/overview', g, async () => {
    const s = await d.db.platformSettings();
    const rows = await eachDb((k) => sql<any>`select t.id, t.slug, t.name, t.status, (select row_to_json(x) from (select expires_at, max_users, plan_name, features from subscriptions where tenant_id = t.id and status = 'ACTIVE' and starts_at <= now() order by expires_at desc limit 1) x) as sub from tenants t where ${k === db ? sql`t.db_name is null` : sql`true`}`.execute(k).then((r) => r.rows));
    const counts: Record<string, number> = { ACTIVE: 0, EXPIRING: 0, READ_ONLY: 0, LOCKED: 0, SUSPENDED: 0 }; const expiring: any[] = [];
    for (const r of rows) { const l = computeLicense(r.sub ? { ...r.sub, expires_at: new Date(r.sub.expires_at) } : null, new Date(), s); if (r.status === 'SUSPENDED') counts.SUSPENDED++; else counts[l.state] = (counts[l.state] ?? 0) + 1;
      if (r.status !== 'SUSPENDED' && (l.state === 'EXPIRING' || l.state === 'READ_ONLY')) expiring.push({ id: r.id, slug: r.slug, name: r.name, state: l.state, expiresAt: l.expiresAt, daysLeft: l.daysLeft }); }
    const moneyRows = await eachDb((k) => sql<any>`select currency, coalesce(sum(price_minor) filter (where created_at >= date_trunc('month', now())), 0) as month, coalesce(sum(price_minor) filter (where created_at >= date_trunc('year', now())), 0) as year from subscriptions where kind <> 'TRIAL' and status = 'ACTIVE' group by currency`.execute(k).then((r) => r.rows)); const byCur = new Map<string, any>(); for (const r of moneyRows) { const c = byCur.get(r.currency) ?? { currency: r.currency, month: 0, year: 0 }; c.month += Number(r.month); c.year += Number(r.year); byCur.set(r.currency, c); } const money = [...byCur.values()];
    const pending = (await eachDb((k) => sql<any>`select count(*)::int c from license_requests where status = 'PENDING'`.execute(k).then((r) => r.rows))).reduce((a: number, r: any) => a + r.c, 0);
    return { tenants: rows.length, counts, expiring: expiring.sort((x, y) => (x.daysLeft ?? 0) - (y.daysLeft ?? 0)).slice(0, 15), pendingRequests: pending, sales: money.map((m: any) => ({ currency: m.currency, monthMinor: Number(m.month), yearMinor: Number(m.year) })) };
  });
  f.get('/platform/tenants/:id', g, async (req) => {
    const { id } = parse(idParam, req.params); const s = await d.db.platformSettings();
    const t = (await sql<any>`select id, slug, name, status, created_at from tenants where id = ${id}`.execute(db)).rows[0]; if (!t) throw notFound();
    const td = await d.db.platformFor(id); const planNames = new Map<string, string>((await sql<any>`select id, name from subscription_plans`.execute(db)).rows.map((x: any) => [x.id, x.name]));
    const subs = (await sql<any>`select id, plan_name, kind, months, price_minor, currency, max_users, features, starts_at, expires_at, status, payment_ref, created_at from subscriptions where tenant_id = ${id} order by created_at desc limit 50`.execute(td)).rows;
    const active = subs.filter((x: any) => x.status === 'ACTIVE' && new Date(x.starts_at) <= new Date()).sort((x: any, y: any) => +new Date(y.expires_at) - +new Date(x.expires_at))[0];
    const people = (await sql<any>`select status, count(*) c from users where tenant_id = ${id} group by status`.execute(td)).rows; const ownerRow = (await sql<any>`select email, full_name from users where tenant_id = ${id} and is_owner`.execute(td)).rows[0];
    const nodes = (await sql<any>`select id, name, status, fingerprint_hash, agent_version, enrolled_at, approved_at, last_seen_at from master_nodes where tenant_id = ${id} order by enrolled_at desc`.execute(td)).rows;
    const requests = (await sql<any>`select r.id, r.status, r.months, r.price_minor, r.currency, r.payment_ref, r.created_at, r.plan_id from license_requests r where r.tenant_id = ${id} order by r.created_at desc limit 10`.execute(td)).rows;
    const events = (await sql<any>`select action, actor_type, created_at, after from audit_log where tenant_id = ${id} and (action like 'subscription.%' or action like 'license.%' or action like 'node.%' or action like 'tenant.%') order by created_at desc limit 20`.execute(td)).rows;
    const sg = (await sql<any>`select mode, expires_at from support_grants where tenant_id = ${id} and revoked_at is null and expires_at > now() order by created_at desc limit 1`.execute(td)).rows[0];
    return { support: sg ? { mode: sg.mode, expiresAt: sg.expires_at } : null, tenant: { id: t.id, slug: t.slug, name: t.name, status: t.status, createdAt: t.created_at, owner: ownerRow ? { email: ownerRow.email, name: ownerRow.full_name } : null },
      license: computeLicense(active ? { ...active, expires_at: new Date(active.expires_at), features: active.features ?? {} } : null, new Date(), s),
      users: Object.fromEntries(people.map((p: any) => [p.status, Number(p.c)])),
      subscriptions: subs.map((x: any) => ({ features: x.features ?? {}, id: x.id, planName: x.plan_name, kind: x.kind, months: x.months, priceMinor: Number(x.price_minor), currency: x.currency, maxUsers: x.max_users, startsAt: x.starts_at, expiresAt: x.expires_at, status: x.status, paymentRef: x.payment_ref, current: active?.id === x.id })),
      nodes: nodes.map((n: any) => ({ id: n.id, name: n.name, status: n.status, fingerprint: n.fingerprint_hash, agentVersion: n.agent_version, enrolledAt: n.enrolled_at, approvedAt: n.approved_at, lastSeenAt: n.last_seen_at })),
      requests: requests.map((r: any) => ({ id: r.id, status: r.status, months: r.months, priceMinor: Number(r.price_minor), currency: r.currency, paymentRef: r.payment_ref, createdAt: r.created_at, planName: planNames.get(r.plan_id) })),
      events: events.map((e: any) => ({ action: e.action, actor: e.actor_type, at: e.created_at })) };
  });
  const tellOwner = async (trx: any, tenantId: string, title: string, body: string) => { for (const o of (await sql<any>`select id, email from users where tenant_id = ${tenantId} and is_owner`.execute(trx)).rows) { await notify(trx, tenantId, [o.id], { kind: 'license.changed', title, body, link: '/license' }); await queueMail(trx, tenantId, o.email, title, body); } };
  // Developer support entry: needs the owner's active grant; returns a one-time link (60 s) that opens the company app with a support session.
  f.post('/platform/tenants/:id/support-session', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(subActionBody, req.body); const adminId = req.platformAuth!.adminId;
    const tdb = await d.db.platformFor(id); const g1 = (await sql<any>`select id, mode, expires_at from support_grants where tenant_id = ${id} and revoked_at is null and expires_at > now() order by created_at desc limit 1`.execute(tdb)).rows[0];
    if (!g1) throw new HttpError(409, 'NO_SUPPORT_GRANT');
    const token = randomBytes(32).toString('base64url'); await d.redis.set(ENTER_KEY(token), JSON.stringify({ adminId, tenantId: id, grantId: g1.id }), 'EX', 60);
    await audit(tdb, id, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'support.session_requested', entity: 'support_grant', entityId: g1.id, after: b, ip: req.ip });
    return { url: `${d.cfg.APP_URL}${d.cfg.API_PREFIX}/support/enter?token=${token}`, mode: g1.mode, expiresAt: g1.expires_at };
  });
  f.post('/platform/subscriptions/:id/cancel', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(cancelBody, req.body); const adminId = req.platformAuth!.adminId;
    return (await locate('subscriptions', id)).transaction().execute(async (trx) => {
      const r = (await sql<any>`select tenant_id, status from subscriptions where id = ${id} for update`.execute(trx)).rows[0]; if (!r) throw notFound(); if (r.status !== 'ACTIVE') throw new HttpError(409, 'NOT_ACTIVE');
      if (b.mode === 'LOCK_NOW') await sql`update subscriptions set status = 'CANCELLED' where id = ${id}`.execute(trx);
      else await sql`update subscriptions set expires_at = greatest(now(), starts_at + interval '1 millisecond') where id = ${id}`.execute(trx); // ends today: read-only for the grace period, then locked
      await tellOwner(trx, r.tenant_id, 'Your subscription was ended', b.mode === 'LOCK_NOW' ? 'Your subscription was cancelled and the system is locked. Contact us to restore it.' : 'Your subscription ended today. The system is read-only for the grace period, then it locks.');
      await audit(trx, r.tenant_id, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'subscription.cancelled', entity: 'subscription', entityId: id, after: b, ip: req.ip });
      return { id, mode: b.mode };
    });
  });
  f.post('/platform/subscriptions/:id/extend', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(extendBody, req.body); const adminId = req.platformAuth!.adminId;
    return (await locate('subscriptions', id)).transaction().execute(async (trx) => {
      const r = (await sql<any>`select tenant_id, status from subscriptions where id = ${id} for update`.execute(trx)).rows[0]; if (!r) throw notFound(); if (r.status !== 'ACTIVE') throw new HttpError(409, 'NOT_ACTIVE');
      const out = (await sql<any>`update subscriptions set expires_at = expires_at + make_interval(days => ${b.days}) where id = ${id} returning expires_at`.execute(trx)).rows[0];
      await tellOwner(trx, r.tenant_id, 'Your subscription was extended', `Your subscription was extended by ${b.days} days.`);
      await audit(trx, r.tenant_id, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'subscription.extended', entity: 'subscription', entityId: id, after: b, ip: req.ip });
      return { id, expiresAt: out.expires_at };
    });
  });
  f.patch('/platform/subscriptions/:id', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(seatsBody, req.body); const adminId = req.platformAuth!.adminId;
    return (await locate('subscriptions', id)).transaction().execute(async (trx) => {
      const r = (await sql<any>`select tenant_id, status, max_users from subscriptions where id = ${id} for update`.execute(trx)).rows[0]; if (!r) throw notFound(); if (r.status !== 'ACTIVE') throw new HttpError(409, 'NOT_ACTIVE');
      await sql`update subscriptions set max_users = ${b.maxUsers} where id = ${id}`.execute(trx);
      await audit(trx, r.tenant_id, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'subscription.seats_changed', entity: 'subscription', entityId: id, before: { maxUsers: r.max_users }, after: b, ip: req.ip });
      return { id, maxUsers: b.maxUsers };
    });
  });
  const featuresBody = subActionBody.extend({ masterNode: z.boolean(), masterNodes: z.number().int().min(1).max(20).optional() }).strict();
  f.post('/platform/subscriptions/:id/features', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(featuresBody, req.body); const adminId = req.platformAuth!.adminId;
    return (await locate('subscriptions', id)).transaction().execute(async (trx) => {
      const r = (await sql<any>`select tenant_id, status, features from subscriptions where id = ${id} for update`.execute(trx)).rows[0]; if (!r) throw notFound(); if (r.status !== 'ACTIVE') throw new HttpError(409, 'NOT_ACTIVE');
      const next = { ...(r.features ?? {}), masterNode: b.masterNode, ...(b.masterNode ? { masterNodes: b.masterNodes ?? Number(r.features?.masterNodes ?? 1) } : {}) };
      await sql`update subscriptions set features = ${JSON.stringify(next)}::jsonb where id = ${id}`.execute(trx);
      await audit(trx, r.tenant_id, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'subscription.features_changed', entity: 'subscription', entityId: id, before: r.features, after: { masterNode: b.masterNode, masterNodes: next.masterNodes }, ip: req.ip });
      return { id, features: next };
    });
  });
  f.post('/platform/nodes/:id/revoke', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(subActionBody, req.body); const adminId = req.platformAuth!.adminId;
    const kdb = await locate('master_nodes', id);
    return kdb.transaction().execute(async (trx) => {
      const n = (await sql<any>`select tenant_id, status from master_nodes where id = ${id} for update`.execute(trx)).rows[0]; if (!n) throw notFound(); if (n.status === 'REVOKED') throw new HttpError(409, 'ALREADY_REVOKED');
      await sql`update master_nodes set status = 'REVOKED', revoked_at = now() where id = ${id}`.execute(trx);
      await audit(trx, n.tenant_id, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'node.revoked_by_operator', entity: 'master_node', entityId: id, after: b, ip: req.ip });
      return { id, status: 'REVOKED' };
    });
  });

  f.post('/platform/tenants/:id/status', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(statusBody, req.body);
    const t = await db.updateTable('tenants').set({ status: b.status }).where('id', '=', id).returning(['id', 'status']).executeTakeFirst();
    if (!t) throw notFound();
    { const k = await d.db.platformFor(id); if (k !== db) await sql`update tenants set status = ${b.status} where id = ${id}`.execute(k); }   // the company's own database keeps a copy of the row
    if (b.status === 'SUSPENDED') await d.revocations.suspendTenant(id); else await d.revocations.unsuspendTenant(id);
    await audit(await d.db.platformFor(id), id, { actorType: 'PLATFORM_ADMIN', actorId: req.platformAuth!.adminId, action: `tenant.${b.status.toLowerCase()}`, entity: 'tenant', entityId: id, ip: req.ip });
    return t;
  });

  // Lost authenticator AND recovery codes. The operator verifies the person's identity off-system FIRST. Clears 2FA, cuts every
  // session, and the user must enrol again at next login (owners and 2FA roles are forced to). The user is told by email.
  f.post('/platform/tenants/:id/users/:userId/reset-2fa', g, async (req) => {
    const { id, userId } = parse(z.object({ id: uuid, userId: uuid }).strict(), req.params);
    const u = await (await d.db.platformFor(id)).transaction().execute(async (trx) => {
      const row = (await sql<any>`select email from users where id = ${userId} and tenant_id = ${id}`.execute(trx)).rows[0];
      if (!row) throw notFound();
      await sql`update users set totp_enabled = false, totp_secret_enc = null, tokens_valid_after = ${new Date()} where id = ${userId} and tenant_id = ${id}`.execute(trx);
      await sql`delete from recovery_codes where user_id = ${userId} and tenant_id = ${id}`.execute(trx);
      await sql`update refresh_tokens set revoked_at = now() where user_id = ${userId} and tenant_id = ${id} and revoked_at is null`.execute(trx);
      await sql`insert into email_outbox (tenant_id, to_email, subject, body) values (${id}, ${row.email}, 'Two-factor authentication was reset',
        'Your two-factor authentication was reset by platform support. You must set it up again at your next sign-in. If you did not ask for this, contact your administrator.')`.execute(trx);
      await audit(trx, id, { actorType: 'PLATFORM_ADMIN', actorId: req.platformAuth!.adminId, action: 'user.2fa_reset', entity: 'user', entityId: userId, ip: req.ip });
      return row;
    });
    await d.revocations.revokeUser(userId);
    return { status: 'RESET', email: u.email };
  });

  // Operator-set custom domain (no automatic DNS proof yet: the operator verifies ownership before setting it).
  const hostname = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  f.put('/platform/tenants/:id/domain', g, async (req) => {
    const { id } = parse(idParam, req.params);
    const { domain } = parse(z.object({ domain: z.string().trim().toLowerCase().nullable() }).strict(), req.body);
    const base = d.cfg.BASE_DOMAIN.toLowerCase();
    if (domain !== null && (!hostname.test(domain) || domain === base || domain.endsWith('.' + base))) throw new HttpError(400, 'INVALID_DOMAIN');
    let t: any;
    try { t = await db.updateTable('tenants').set({ custom_domain: domain }).where('id', '=', id).returning(['id', 'custom_domain']).executeTakeFirst(); }
    catch (e: any) { if (e?.code === '23505') throw new HttpError(409, 'DOMAIN_TAKEN'); throw e; }
    if (!t) throw notFound();
    { const k = await d.db.platformFor(id); if (k !== db) await sql`update tenants set custom_domain = ${domain} where id = ${id}`.execute(k); }
    await audit(await d.db.platformFor(id), id, { actorType: 'PLATFORM_ADMIN', actorId: req.platformAuth!.adminId, action: 'tenant.domain_set', entity: 'tenant', entityId: id, after: { domain }, ip: req.ip });
    return { id, domain: t.custom_domain };
  });

  f.get('/platform/audit/verify', g, async () => { // the platform's own chain (tenant_id NULL)
    const r = await sql<{ broken: string }>`select audit_verify(${null}::uuid) as broken`.execute(db);
    return { brokenRows: Number(r.rows[0].broken) };
  });

  f.get('/platform/tenants/:id/audit-verify', g, async (req) => {
    const { id } = parse(idParam, req.params);
    const r = await sql<{ broken: string }>`select audit_verify(${id}) as broken`.execute(await d.db.platformFor(id));   // the chain lives in the company's own database
    return { brokenRows: Number(r.rows[0].broken) };
  });
}
