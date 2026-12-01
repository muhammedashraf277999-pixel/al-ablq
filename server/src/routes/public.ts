import { requireHuman, perIdentity, issueChallenge } from '../antibot.js';
import { captureError } from '../errtrack.js';
import type { FastifyInstance } from 'fastify';
import { provisionTenantDb } from '../provision.js';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { HttpError } from '../errors.js';
import { email, parse, slug, password } from '../validators.js';
import { passwordProblem } from '../password.js';
import { uuidv7 } from '../uuid7.js';
import { jsonb } from '../db.js';
import { audit, queueMail } from '../audit.js';
import { issueOneTime } from '../onetime.js';

const RESERVED = new Set(['www', 'api', 'app', 'admin', 'platform', 'mail', 'static', 'cdn', 'status', 'support', 'login', 'auth']);

const registerBody = z.object({
  companyName: z.string().trim().min(2).max(120),
  slug,
  ownerName: z.string().trim().min(2).max(120),
  ownerEmail: email,
  password,
}).strict();

export function defaultRoles() {
  return [
    { name: 'Admin', requires2fa: true, permissions: { users: ['view', 'create', 'edit'], roles: ['view'], audit: ['view'], license: ['view'],
      clients: ['view', 'create', 'edit', 'export'], projects: ['view', 'create', 'edit', 'export'], time: ['view', 'edit', 'export'], expenses: ['view', 'edit', 'export'], ledger: ['view'], billing: ['view'], attendance: ['view', 'edit'], documents: ['view', 'create', 'delete'], finance: ['view', 'create', 'edit', 'export'], payroll: ['view', 'create', 'edit'], payments: ['view', 'create', 'edit', 'delete', 'export'] } },
    { name: 'Project Manager', requires2fa: false, permissions: { clients: ['view', 'create', 'edit'], projects: ['view', 'create', 'edit'],
      time: ['view', 'create', 'edit'], expenses: ['view', 'create', 'edit'], documents: ['view', 'create'], payments: ['view'] } },
    { name: 'Accountant', requires2fa: true, permissions: { clients: ['view'], projects: ['view'], time: ['view'], expenses: ['view', 'edit'],
      ledger: ['view', 'create', 'export'], billing: ['view', 'create', 'edit', 'export'], audit: ['view'], documents: ['view'], payments: ['view', 'create', 'edit', 'export'] } },
    { name: 'Employee', requires2fa: false, permissions: { projects: ['view'], time: ['create'], expenses: ['create'], documents: ['view'] } },
  ];
}

export async function publicRoutes(f: FastifyInstance, d: Deps) {
  // Pricing page data: plans live in the database, never in code.
  f.get('/public/plans', async () => {
    const plans = await d.db.activePlans();
    return { plans: plans.map((p: any) => ({
      code: p.code, name: p.name, currency: p.currency, maxUsers: p.max_users, features: p.features,
      prices: { '3': Number(p.price_3m_minor), '6': Number(p.price_6m_minor), '12': Number(p.price_12m_minor), ...(p.price_24m_minor != null ? { '24': Number(p.price_24m_minor) } : {}), ...(p.price_36m_minor != null ? { '36': Number(p.price_36m_minor) } : {}) } })) };
  });
  f.get('/public/challenge', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (_r, reply) => reply.header('cache-control', 'no-store').send(issueChallenge(d)));
  f.get('/public/config', async () => { const s = await d.db.platformSettings(); return { trialDays: s.trialDays, registrationOpen: s.registrationOpen, supportContact: s.supportContact }; });

  f.post('/public/tenants', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req, reply) => {
    if (!(await d.db.platformSettings()).registrationOpen) throw new HttpError(403, 'REGISTRATION_CLOSED'); // the operator can pause new sign-ups
    const b = parse(registerBody, req.body);
    await requireHuman(d, req); await perIdentity(d, 'register', (b as any).ownerEmail ?? (b as any).email ?? b.slug, 3, 3600);
    if (RESERVED.has(b.slug)) throw new HttpError(400, 'SLUG_RESERVED');
    const problem = passwordProblem(b.password);
    if (problem) throw new HttpError(400, problem);

    const id = uuidv7();
    try {
      await d.db.platform.insertInto('tenants')
        .values({ id, slug: b.slug, name: b.companyName, wrapped_dek: d.keyring.newWrappedDek(id) }).execute();
    } catch (e: any) {
      if (e?.code === '23505') throw new HttpError(409, 'SLUG_TAKEN');
      throw e;
    }
    if (d.cfg.TENANT_DB_MODE === 'per_company') { try { await provisionTenantDb(d, id); } catch (e) { console.error('provision', e); captureError(d, e, req); throw new HttpError(503, 'PROVISIONING_FAILED'); } }   // the company's own database exists before anything is written for it
    const hash = await d.passwords.hash(b.password);
    await d.db.withTenant(id, async (ctx) => {
      for (const r of defaultRoles()) {
        await sql`insert into roles (tenant_id, name, permissions, requires_2fa, is_system)
          values (${id}, ${r.name}, ${jsonb(r.permissions)}, ${r.requires2fa}, true)`.execute(ctx.trx);
      }
      const u = (await sql<{ id: string }>`insert into users (tenant_id, email, full_name, password_hash, status, is_owner)
        values (${id}, ${b.ownerEmail}, ${b.ownerName}, ${hash}, 'ACTIVE', true) returning id`.execute(ctx.trx)).rows[0];
      const token = await issueOneTime(ctx, u.id, 'verify_email', 60 * 24);
      await queueMail(ctx.trx, id, b.ownerEmail, 'Verify your email', `${d.cfg.APP_URL}/verify-email?token=${token}`);
      await audit(ctx.trx, id, { actorType: 'USER', actorId: u.id, action: 'tenant.created', entity: 'tenant', entityId: id,
        after: { slug: b.slug, name: b.companyName }, ip: req.ip });
    });

    // Optional free trial: off unless the platform owner sets trial_days > 0.
    const { trialDays } = await d.db.platformSettings();
    // Anti-abuse: one trial per normalised e-mail, and at most 2 trials per address in 30 days.
    const [local, domain] = b.ownerEmail.toLowerCase().split('@'); const key = `${(domain === 'gmail.com' || domain === 'googlemail.com' ? local.replace(/\./g, '') : local).split('+')[0]}@${domain === 'googlemail.com' ? 'gmail.com' : domain}`;
    let trial = trialDays > 0 && (await sql<any>`insert into trial_claims (key) values (${key}) on conflict do nothing returning key`.execute(d.db.platform)).rows.length === 1;
    if (trial) { try { const n = await d.redis.incr(`trial:ip:${req.ip}`); if (n === 1) await d.redis.expire(`trial:ip:${req.ip}`, 30 * 86400); if (n > 2) trial = false; } catch { trial = false; } } // if the limiter is unavailable, fail closed: no trial
    if (trial) {
      const plan = (await d.db.activePlans())[0] as any;
      await (await d.db.platformFor(id)).insertInto('subscriptions').values({
        tenant_id: id, kind: 'TRIAL', plan_name: 'Trial', price_minor: 0, currency: plan?.currency ?? 'EGP',
        max_users: plan?.max_users ?? 15, features: JSON.stringify(plan?.features ?? {}), months: 0, starts_at: new Date(),
        expires_at: new Date(Date.now() + trialDays * 86_400_000) }).execute();
    }
    return reply.code(201).send({ tenant: b.slug, trial });
  });
}
