import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generate } from 'otplib';
import { Client, PW, activate, idem, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, uniq } from './helpers.js';
import { computeLicense } from '../src/license.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client; let adminEmail: string; let adminSecret: string;
beforeAll(async () => { app = await start(); own = owner(); const a = await makePlatformAdmin(app, own); P = a.c; adminEmail = a.email; adminSecret = a.secret; });
afterAll(async () => { await app.close(); await own.end(); });

const DAY = 86_400_000;
const sub = (expiresInDays: number, extra = {}) => ({ expires_at: new Date(Date.now() + expiresInDays * DAY), max_users: 10, plan_name: 'Pro', features: {}, ...extra });
const S = { readonlyGraceDays: 7, reminderDays: [30, 15, 3] };

/** Writes a subscription with arbitrary dates through the platform role (the API only creates forward-looking ones). */
async function seedSub(tenantId: string, startDaysAgo: number, expiresInDays: number, maxUsers = 10) {
  await app.deps.db.platform.insertInto('subscriptions').values({ tenant_id: tenantId, kind: 'MANUAL', plan_name: 'Seeded', price_minor: 1, currency: 'EGP',
    max_users: maxUsers, months: 3, starts_at: new Date(Date.now() - startDaysAgo * DAY), expires_at: new Date(Date.now() + expiresInDays * DAY) }).execute();
}

describe('license lifecycle (pure)', () => {
  const now = new Date();
  it('ACTIVE far from expiry, EXPIRING inside the widest reminder window', () => {
    expect(computeLicense(sub(90), new Date(), S).state).toBe('ACTIVE');
    expect(computeLicense(sub(31), new Date(), S).state).toBe('ACTIVE');
    expect(computeLicense(sub(29.9), new Date(), S).state).toBe('EXPIRING');
    expect(computeLicense(sub(1), new Date(), S)).toMatchObject({ state: 'EXPIRING', daysLeft: 1 });
  });
  it('READ_ONLY for the grace window after expiry, then LOCKED', () => {
    expect(computeLicense(sub(-0.5), new Date(), S).state).toBe('READ_ONLY');
    expect(computeLicense(sub(-6.9), new Date(), S).state).toBe('READ_ONLY');
    expect(computeLicense(sub(-7.1), new Date(), S).state).toBe('LOCKED');
  });
  it('the grace window and reminders are configurable', () => {
    expect(computeLicense(sub(-10), new Date(), { ...S, readonlyGraceDays: 14 }).state).toBe('READ_ONLY');
    expect(computeLicense(sub(20), new Date(), { ...S, reminderDays: [10] }).state).toBe('ACTIVE');
  });
  it('no subscription means LOCKED with zero seats', () => {
    expect(computeLicense(null, new Date(), S)).toMatchObject({ state: 'LOCKED', maxUsers: 0 });
  });
});

describe('platform console security', () => {
  it('requires password AND a valid TOTP; a tenant session is not a platform session', async () => {
    const k = new Client(app);
    expect((await k.post('/platform/auth/login', { email: adminEmail, password: PW }, { csrf: false })).status).toBe(400); // totp is mandatory
    expect((await k.post('/platform/auth/login', { email: adminEmail, password: PW, totp: '000000' }, { csrf: false })).body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await k.post('/platform/auth/login', { email: adminEmail, password: 'Wrong-Passw0rd!x', totp: await generate({ secret: adminSecret }) }, { csrf: false })).status).toBe(401);
    expect((await k.get('/platform/tenants')).status).toBe(401);
    const { t, c } = await newTenant(app, own); // a fully signed-in tenant owner
    const forged = new Client(app); forged.jar = new Map(c.jar); forged.jar.set('__Host-pat', c.jar.get('__Host-at')!);
    expect((await forged.get('/platform/tenants')).status).toBe(401); // tenant JWT has a different key and audience
    expect(t.id).toBeTruthy();
  });
  it('writes need the CSRF header', async () => {
    const r = await P.post('/platform/plans', { code: uniq('csrf'), name: 'X', prices: { m3: 1, m6: 1, m12: 1 }, maxUsers: 5 }, { csrf: false });
    expect(r.body.error.code).toBe('CSRF');
  });
  it('plans and settings reject unknown keys, negatives and nonsense', async () => {
    expect((await P.post('/platform/plans', { code: uniq('bad'), name: 'X', prices: { m3: -1, m6: 1, m12: 1 }, maxUsers: 5 })).status).toBe(400);
    expect((await P.post('/platform/plans', { code: uniq('bad'), name: 'X', prices: { m3: 1, m6: 1, m12: 1 }, maxUsers: 5, isFree: true })).status).toBe(400);
    expect((await P.patch('/platform/settings', { trialDays: -3 })).status).toBe(400);
    expect((await P.patch('/platform/settings', { trialDays: 3, hax: 1 })).status).toBe(400);
    expect((await P.patch('/platform/settings', {})).status).toBe(400);
  });
  it('platform actions are recorded on the platform chain, and that chain verifies', async () => {
    const before = (await app.deps.db.platform.selectFrom('audit_log').select('id').where('tenant_id', 'is', null).where('action', '=', 'plan.created').execute()).length;
    await makePlan(P);
    const rows = await app.deps.db.platform.selectFrom('audit_log').select(['actor_type', 'actor_id', 'ip']).where('tenant_id', 'is', null).where('action', '=', 'plan.created').execute();
    expect(rows.length).toBe(before + 1);
    expect(rows[rows.length - 1]).toMatchObject({ actor_type: 'PLATFORM_ADMIN' });
    expect((await P.get('/platform/audit/verify')).body).toEqual({ brokenRows: 0 });
  });
});

describe('subscriptions', () => {
  it('a new company without trial is LOCKED: the owner can see the licence page but nothing else', async () => {
    const { c } = await newTenant(app, own);
    const lic = await c.get('/license'); expect(lic.status).toBe(200); expect(lic.body.license.state).toBe('LOCKED');
    expect((await c.get('/admin/users')).body.error.code).toBe('LICENSE_LOCKED');
    expect((await c.get('/auth/me')).status).toBe(200);
  });
  it('activation unlocks, copies the price at purchase, and replays idempotently', async () => {
    const { t, c } = await newTenant(app, own); const plan = await makePlan(P, { maxUsers: 3, price: 123400 });
    const h = idem(); const body = { planId: plan.id, months: 6 };
    const a = await P.post(`/platform/tenants/${t.id}/subscriptions`, body, { headers: h });
    const b = await P.post(`/platform/tenants/${t.id}/subscriptions`, body, { headers: h });
    expect(a.status).toBe(201); expect(b.body).toEqual(a.body); expect(a.body.priceMinor).toBe(550000);
    const rows = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('subscriptions').selectAll().execute());
    expect(rows).toHaveLength(1);
    expect((await c.get('/license')).body.license).toMatchObject({ state: 'ACTIVE', maxUsers: 3, planName: 'Pro' });
    expect((await c.get('/admin/users')).status).toBe(200);
    const ev = (await c.get('/admin/audit?limit=50')).body.events.find((e: any) => e.action === 'subscription.created');
    expect(ev).toMatchObject({ actor_type: 'PLATFORM_ADMIN' }); // the tenant can see who activated its licence
  });
  it('grandfathered pricing: editing a plan never touches existing subscriptions', async () => {
    const { t } = await newTenant(app, own); const plan = await makePlan(P, { maxUsers: 5, price: 300000 });
    await activate(P, t.id, plan.id, 3);
    expect((await P.patch(`/platform/plans/${plan.id}`, { prices: { m3: 999999, m6: 999999, m12: 999999 }, maxUsers: 500 })).status).toBe(200);
    const row = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('subscriptions').selectAll().executeTakeFirstOrThrow()));
    expect([Number(row.price_minor), row.max_users]).toEqual([300000, 5]);
    const { t: t2 } = await newTenant(app, own); const fresh = await activate(P, t2.id, plan.id, 3);
    expect(fresh.priceMinor).toBe(999999); // new customers get the new price
  });
  it('inactive plans are hidden from the pricing page and cannot be sold', async () => {
    const plan = await makePlan(P); const pub = new Client(app);
    expect((await pub.get('/public/plans')).body.plans.some((p: any) => p.code.startsWith('plan-'))).toBe(true);
    await P.patch(`/platform/plans/${plan.id}`, { active: false });
    const { t } = await newTenant(app, own);
    expect((await P.post(`/platform/tenants/${t.id}/subscriptions`, { planId: plan.id, months: 3 }, { headers: idem() })).body.error.code).toBe('PLAN_NOT_AVAILABLE');
  });
  it('PATCH changes only what it names (regression: Zod 4 applied defaults inside .partial())', async () => {
    const plan = await makePlan(P, { maxUsers: 7, price: 111100 });
    await P.patch(`/platform/plans/${plan.id}`, { active: false, sortOrder: 9, features: { dashboard: true, reports: true } });
    const r = await P.patch(`/platform/plans/${plan.id}`, { prices: { m3: 222200, m6: 333300, m12: 444400 } });
    expect(r.body).toMatchObject({ active: false, sortOrder: 9, maxUsers: 7, currency: 'EGP', features: { dashboard: true, reports: true } });
    expect((await P.patch(`/platform/plans/${plan.id}`, { name: 'Renamed' })).body).toMatchObject({ name: 'Renamed', active: false, sortOrder: 9, prices: { m3: 222200 } });
    expect((await new Client(app).get('/public/plans')).body.plans.some((p: any) => p.code === (r.body as any).code)).toBe(false); // a retired plan stays retired
  });
  it('only 3, 6 or 12 months', async () => {
    const { t } = await newTenant(app, own); const plan = await makePlan(P);
    expect((await P.post(`/platform/tenants/${t.id}/subscriptions`, { planId: plan.id, months: 5 }, { headers: idem() })).status).toBe(400);
  });
});

describe('expiry behaviour', () => {
  it('after expiry: READ_ONLY for 7 days (reads, logout and refresh still work, writes do not)', async () => {
    const { t, c } = await newTenant(app, own); await seedSub(t.id, 95, -2);
    expect((await c.get('/license')).body.license.state).toBe('READ_ONLY');
    expect((await c.get('/admin/users')).status).toBe(200);
    expect((await c.post('/admin/join-links', { ttlDays: 3 })).body.error.code).toBe('LICENSE_READ_ONLY');
    expect((await c.post('/auth/refresh')).status).toBe(200);
    expect((await c.post('/auth/logout')).status).toBe(204);
  });
  it('after the grace window the system is LOCKED; only the owner reaches the licence page', async () => {
    const { t, c } = await newTenant(app, own); await seedSub(t.id, 100, -10);
    expect((await c.get('/admin/users')).body.error.code).toBe('LICENSE_LOCKED');
    expect((await c.get('/license')).body.license.state).toBe('LOCKED');
    // switching the window from the console takes effect on the very next request
    expect((await P.patch('/platform/settings', { readonlyGraceDays: 30 })).status).toBe(200);
    expect((await c.get('/license')).body.license.state).toBe('READ_ONLY');
    await P.patch('/platform/settings', { readonlyGraceDays: 7 });
  });
  it('renewal starts at the previous expiry (no free days), unless the licence died long ago', async () => {
    const { t, c } = await newTenant(app, own); await seedSub(t.id, 95, -2);
    const plan = await makePlan(P); const prevExpiry = new Date(Date.now() - 2 * DAY);
    const r = await activate(P, t.id, plan.id, 3);
    expect(Math.abs(new Date(r.startsAt).getTime() - prevExpiry.getTime())).toBeLessThan(5000);
    expect((await c.get('/license')).body.license.state).toBe('ACTIVE'); // paying inside the window restores access at once
    const { t: dead } = await newTenant(app, own); await seedSub(dead.id, 800, -400);
    const r2 = await activate(P, dead.id, plan.id, 3);
    expect(Math.abs(new Date(r2.startsAt).getTime() - Date.now())).toBeLessThan(5000); // cannot sell an already-expired licence
  });
  it('reminders: EXPIRING shows from the widest configured window', async () => {
    const { t, c } = await newTenant(app, own); await seedSub(t.id, 60, 25);
    const lic = (await c.get('/license')).body; expect(lic.license.state).toBe('EXPIRING'); expect(lic.reminderDays).toEqual([30, 15, 3]);
  });
});

describe('trial and suspension', () => {
  it('no trial by default; setting trial_days gives new companies a time-boxed trial', async () => {
    expect((await new Client(app).get('/public/config')).body.trialDays).toBe(0);
    await P.patch('/platform/settings', { trialDays: 14 });
    try {
      const { c } = await newTenant(app, own);
      expect((await c.get('/license')).body.license).toMatchObject({ state: 'EXPIRING', planName: 'Trial' });
    } finally { await P.patch('/platform/settings', { trialDays: 0 }); }
    const { c: c2 } = await newTenant(app, own);
    expect((await c2.get('/license')).body.license.state).toBe('LOCKED');
  });
  it('suspending a company ends its live sessions and blocks login; reactivating restores it', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
    expect((await c.get('/admin/users')).status).toBe(200);
    expect((await P.post(`/platform/tenants/${t.id}/status`, { status: 'SUSPENDED' })).status).toBe(200);
    expect((await c.get('/admin/users')).body.error.code).toBe('TENANT_SUSPENDED');
    expect((await c.post('/auth/refresh')).body.error.code).toBe('TENANT_SUSPENDED');
    const fresh = new Client(app, t.slug);
    expect((await signIn(fresh, t, t.ownerEmail, PW, t)).status).toBe(401);
    expect((await P.post(`/platform/tenants/${t.id}/status`, { status: 'ACTIVE' })).status).toBe(200);
    expect((await signIn(new Client(app, t.slug), t, t.ownerEmail, PW, t)).status).toBe(200);
  });
  it('suspension survives a Redis wipe: the database is the source of truth', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
    await P.post(`/platform/tenants/${t.id}/status`, { status: 'SUSPENDED' });
    await app.deps.redis.flushall(); // simulates a Redis restart without persistence
    expect((await c.get('/admin/users')).body.error.code).toBe('TENANT_SUSPENDED');
    expect((await c.post('/auth/refresh')).body.error.code).toBe('TENANT_SUSPENDED');
    await P.post(`/platform/tenants/${t.id}/status`, { status: 'ACTIVE' });
    expect((await c.get('/admin/users')).status).toBe(200);
  });
  it('the tenant list reports each licence state for the console', async () => {
    const list = (await P.get('/platform/tenants')).body.tenants as any[];
    const states = new Set(list.map((x) => x.license.state));
    for (const st of ['ACTIVE', 'LOCKED', 'READ_ONLY']) expect(states.has(st), st).toBe(true);
    expect(list.every((x) => typeof x.activeUsers === 'number' && x.slug)).toBe(true);
  });
});

describe('trial abuse', () => {
  it('a second registration with the same person (plus-tag / Gmail dots) gets no new trial; unrelated people still do', async () => {
    await P.patch('/platform/settings', { trialDays: 14 });
    try {
      const reg = (email: string) => { const slug = uniq(); return new Client(app, slug).post('/public/tenants', { companyName: 'Trial ' + slug, slug, ownerName: 'Tina Trial', ownerEmail: email, password: PW }); };
      const tag = uniq('x'); const first = await reg(`j.doe${tag}@gmail.com`); expect(first.status).toBe(201); expect(first.body.trial).toBe(true);
      expect((await reg(`jdoe${tag}+again@gmail.com`)).body.trial).toBe(false);
      expect((await reg(`j.doe${tag}@googlemail.com`)).body.trial).toBe(false);
      expect((await reg(`someone.else${uniq('y')}@example.test`)).body.trial).toBe(true);
    } finally { await P.patch('/platform/settings', { trialDays: 0 }); }
  });
});
