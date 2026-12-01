import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { execSync } from 'node:child_process';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq, URL } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const plan = async (prices: any = { m3: 300000, m6: 550000, m12: 1000000, m24: 1800000 }) => (await P.post('/platform/plans', { code: 'lr-' + uniq('p'), name: 'Pro ' + uniq('n'), currency: 'EGP', prices, maxUsers: 9, features: { dashboard: true } })).body;

describe('customer licence requests', () => {
  it('a locked company can request; the operator approves at the quoted price; the owner is told and the company unlocks', async () => {
    const { t, c } = await newTenant(app, own); const p = await plan();
    expect((await c.get('/sync/changes')).status).toBe(402); // locked: no licence yet
    const offers = (await c.get('/license/offers')).body; expect(offers.plans.find((x: any) => x.id === p.id).prices).toMatchObject({ '3': 300000, '24': 1800000 });
    expect((await c.post('/license/requests', { planId: p.id, months: 36 })).body.error.code).toBe('DURATION_NOT_OFFERED');
    const made = await c.post('/license/requests', { planId: p.id, months: 24, paymentRef: 'InstaPay 998877' }); expect(made.status).toBe(201);
    expect((await c.post('/license/requests', { planId: p.id, months: 12 })).body.error.code).toBe('REQUEST_ALREADY_PENDING');
    await P.patch(`/platform/plans/${p.id}`, { prices: { m3: 999, m6: 999, m12: 999, m24: 999 } }); // price changes after the quote do not hurt the customer
    const list = (await P.get('/platform/license-requests')).body.requests; const row = list.find((r: any) => r.id === made.body.id); expect(row).toMatchObject({ status: 'PENDING', paymentRef: 'InstaPay 998877', priceMinor: 1800000, tenantSlug: t.slug });
    const ok = await P.post(`/platform/license-requests/${made.body.id}/approve`, {}); expect(ok.status).toBe(200);
    expect((await P.post(`/platform/license-requests/${made.body.id}/approve`, {})).status).toBe(409); // once
    const sub = (await sql<any>`select price_minor, months, payment_ref from subscriptions where tenant_id = ${t.id}`.execute(app.deps.db.platform)).rows[0]; expect(sub).toMatchObject({ price_minor: 1800000, months: 24, payment_ref: 'InstaPay 998877' });
    expect((await c.get('/sync/changes')).status).toBe(200); // unlocked
    expect((await c.get('/notifications')).body.notifications.some((n: any) => n.kind === 'license.approved')).toBe(true);
    expect((await c.get('/license/offers')).body.requests[0].status).toBe('APPROVED');
  });
  it('can be rejected or withdrawn, and only the owner of that company can do either', async () => {
    const a = await newTenant(app, own); const b = await newTenant(app, own); const p = await plan();
    const r1 = (await a.c.post('/license/requests', { planId: p.id, months: 3 })).body.id;
    expect((await b.c.post(`/license/requests/${r1}/cancel`)).status).toBe(404); // another company cannot touch it
    expect((await a.c.post(`/license/requests/${r1}/cancel`)).body.status).toBe('CANCELLED');
    const r2 = (await a.c.post('/license/requests', { planId: p.id, months: 6 })).body.id;
    expect((await P.post(`/platform/license-requests/${r2}/reject`, { note: 'Payment not received' })).status).toBe(200);
    const top = (await a.c.get('/license/offers')).body.requests[0]; expect(top).toMatchObject({ status: 'REJECTED', decisionNote: 'Payment not received' });
    expect((await new Client(app, a.t.slug).post('/license/requests', { planId: p.id, months: 3 }, { csrf: false })).status).toBe(401);
  });
  it('payment instructions come from the operator settings', async () => {
    const { c } = await newTenant(app, own);
    await P.patch('/platform/settings', { paymentInstructions: 'Bank transfer to account 123, then paste the reference.' });
    expect((await c.get('/license/offers')).body.paymentInstructions).toContain('account 123');
  });
});

describe('issue-license script', () => {
  it('issues and renews from the command line', async () => {
    const { t } = await newTenant(app, own); const p = await plan();
    const env = { ...process.env, PLATFORM_DATABASE_URL: URL('folio_platform', 'platform_dev_pw') };
    const run = (args: string) => execSync(`npx tsx scripts/issue-license.ts ${args}`, { env, encoding: 'utf8', cwd: process.cwd() });
    expect(run(`${t.slug} ${p.code} 12 "Cash 42"`)).toContain('Licence issued');
    expect(run(`${t.slug} ${p.code} 3`)).toContain('3 months');
    expect(Number((await sql<any>`select count(*) c from subscriptions where tenant_id = ${t.id}`.execute(app.deps.db.platform)).rows[0].c)).toBe(2);
    expect(() => run(`${t.slug} ${p.code} 36`)).toThrow(); expect(() => run(`nobody-here ${p.code} 12`)).toThrow();
    expect(run('--plans')).toContain(p.code);
  });
});

describe('licence centre (operator)', () => {
  const nodePlan = async () => (await P.post('/platform/plans', { code: 'nd-' + uniq('p'), name: 'Node', currency: 'EGP', prices: { m3: 100, m6: 190, m12: 360 }, maxUsers: 5, features: { masterNode: true, masterNodes: 2 } })).body;
  const FP = (c: string) => c.repeat(64).slice(0, 64); const PK = (c: string) => c.repeat(43).slice(0, 43);
  it('shows one company in depth, stops it immediately or at day end, extends it, changes seats and tells the owner', async () => {
    const { t, c } = await newTenant(app, own); const p = await plan();
    const sub = await activate(P, t.id, p.id, 6) as any;
    const detail = (await P.get(`/platform/tenants/${t.id}`)).body; expect(detail.tenant.owner.email).toBe(t.ownerEmail); expect(detail.subscriptions[0]).toMatchObject({ id: sub.id, current: true, months: 6, status: 'ACTIVE' }); expect(detail.license.state).toBe('ACTIVE');
    const before = new Date(detail.subscriptions[0].expiresAt).getTime();
    expect((await P.post(`/platform/subscriptions/${sub.id}/extend`, { days: 10, reason: 'x' })).status).toBe(400); // a reason is mandatory
    const ext = await P.post(`/platform/subscriptions/${sub.id}/extend`, { days: 10, reason: 'Goodwill after outage' }); expect(Math.round((new Date(ext.body.expiresAt).getTime() - before) / 86_400_000)).toBe(10);
    expect((await P.patch(`/platform/subscriptions/${sub.id}`, { maxUsers: 1, reason: 'Downgrade at request' })).body.maxUsers).toBe(1);
    expect((await c.post('/admin/users', { email: `x.${uniq('m')}@${t.slug}.test`, fullName: 'Extra Person', roleId: (await c.get('/admin/roles')).body.roles[0].id })).body.error.code).toBe('SEAT_LIMIT_REACHED');
    expect((await c.get('/sync/changes')).status).toBe(200);
    expect((await P.post(`/platform/subscriptions/${sub.id}/cancel`, { mode: 'END_TODAY', reason: 'Customer asked to stop' })).status).toBe(200);
    expect((await P.get(`/platform/tenants/${t.id}`)).body.license.state).toBe('READ_ONLY');
    const t2 = await newTenant(app, own); const sub2 = await activate(P, t2.t.id, p.id, 3) as any;
    expect((await P.post(`/platform/subscriptions/${sub2.id}/cancel`, { mode: 'LOCK_NOW', reason: 'Non-payment' })).status).toBe(200);
    expect((await t2.c.get('/sync/changes')).status).toBe(402); expect((await P.post(`/platform/subscriptions/${sub2.id}/cancel`, { mode: 'LOCK_NOW', reason: 'again' })).body.error.code).toBe('NOT_ACTIVE');
    expect((await t2.c.get('/notifications')).body.notifications.some((n: any) => n.kind === 'license.changed')).toBe(true);
    expect(JSON.stringify((await P.get(`/platform/tenants/${t2.t.id}`)).body.events)).toContain('subscription.cancelled');
    const ov = (await P.get('/platform/overview')).body; expect(ov.tenants).toBeGreaterThan(1); expect(ov.counts.LOCKED).toBeGreaterThanOrEqual(1);
  });
  it('lets the operator close and reopen new sign-ups', async () => {
    await P.patch('/platform/settings', { registrationOpen: false, supportContact: 'support@example.test' });
    const r = await new Client(app).post('/public/tenants', { companyName: 'Late Co', slug: uniq('late'), ownerName: 'Late Owner', ownerEmail: `o@${uniq('l')}.test`, password: PW }, { csrf: false }); expect(r.status).toBe(403); expect(r.body.error.code).toBe('REGISTRATION_CLOSED');
    expect((await new Client(app).get('/public/config')).body).toMatchObject({ registrationOpen: false, supportContact: 'support@example.test' });
    await P.patch('/platform/settings', { registrationOpen: true });
    expect((await new Client(app).post('/public/tenants', { companyName: 'Open Co', slug: uniq('open'), ownerName: 'Open Owner', ownerEmail: `o@${uniq('o')}.test`, password: PW }, { csrf: false })).status).toBe(201);
  });
  it('shows each company\'s Master Node fingerprint, refuses the same machine for two companies, and lets the operator revoke', async () => {
    const np = await nodePlan(); const a = await newTenant(app, own); const b = await newTenant(app, own); await activate(P, a.t.id, np.id); await activate(P, b.t.id, np.id);
    const enroll = async (co: any, fp: string, key: string) => { const code = (await co.c.post('/admin/nodes/enrollment-codes')).body.code; return new Client(app).post('/node/enroll', { code, name: 'Office PC', fingerprint: fp, publicKey: PK(key) }, { csrf: false }); };
    const r1 = await enroll(a, FP('a'), 'A'); expect(r1.status).toBe(201);
    expect((await enroll(b, FP('a'), 'B')).body.error.code).toBe('ALREADY_ENROLLED'); // one machine, one company
    const d = (await P.get(`/platform/tenants/${a.t.id}`)).body; expect(d.nodes[0]).toMatchObject({ id: r1.body.nodeId, status: 'PENDING', fingerprint: FP('a') });
    expect((await P.post(`/platform/nodes/${r1.body.nodeId}/revoke`, { reason: 'Machine was sold' })).body.status).toBe('REVOKED'); expect((await P.post(`/platform/nodes/${r1.body.nodeId}/revoke`, { reason: 'again' })).body.error.code).toBe('ALREADY_REVOKED');
    expect((await enroll(b, FP('a'), 'C')).status).toBe(201); // free again after revocation
  });
});

describe('developer controls', () => {
  it('announcement, feature flags and maintenance mode reach a company through /auth/me; maintenance blocks writes but not reads', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await plan()).id);
    await P.patch('/platform/settings', { announcementText: 'Planned upgrade tonight', announcementLevel: 'warn', flags: { payroll: false, payments: true } });
    const me = (await c.get('/auth/me')).body; expect(me.system.announcement).toEqual({ text: 'Planned upgrade tonight', level: 'warn' }); expect(me.system.flags).toMatchObject({ payroll: false });
    expect((await P.patch('/platform/settings', { flags: { nonsense: true } })).status).toBe(400);
    await P.patch('/platform/settings', { maintenanceOn: true, maintenanceMessage: 'Back at 10:00' });
    await new Promise((r) => setTimeout(r, 5200)); // platform settings are cached for 5 s
    expect((await c.get('/auth/me')).status).toBe(200); expect((await c.get('/lists')).status).toBe(200);
    const w = await c.put('/lists/project_phase', { items: [{ label: 'X' }] }); expect(w.status).toBe(503); expect(w.body.error.code).toBe('MAINTENANCE');
    await P.patch('/platform/settings', { maintenanceOn: false, announcementText: '', flags: {} });
    await new Promise((r) => setTimeout(r, 5200));
    expect((await c.put('/lists/project_phase', { items: [{ label: 'X' }] })).status).toBe(200); expect((await c.get('/auth/me')).body.system.announcement).toBeNull();
  }, 30_000);
});

describe('developer enables the Master Node for one company', () => {
  it('a plan without it disables enrolment; the Studio switch enables it and is audited; the trial inherits plan features', async () => {
    const { t, c } = await newTenant(app, own); const sub = await activate(P, t.id, (await plan()).id);
    expect((await c.get('/admin/nodes')).body.enabled).toBe(false); expect((await c.post('/admin/nodes/enrollment-codes')).body.error.code).toBe('FEATURE_NOT_IN_PLAN');
    expect((await P.post(`/platform/subscriptions/${sub.id}/features`, { masterNode: true })).status).toBe(400); // a reason is mandatory
    expect((await P.post(`/platform/subscriptions/${sub.id}/features`, { reason: 'pilot customer', masterNode: true, masterNodes: 2 })).body.features).toMatchObject({ masterNode: true, masterNodes: 2 });
    expect((await c.get('/admin/nodes')).body.enabled).toBe(true); expect((await c.post('/admin/nodes/enrollment-codes')).status).toBe(201);
    expect((await P.get(`/platform/tenants/${t.id}`)).body.events.map((e: any) => e.action)).toContain('subscription.features_changed');
    await P.patch('/platform/plans/' + (await P.get('/platform/plans')).body.plans[0].id, { features: { masterNode: true, masterNodes: 1 } });
    await P.patch('/platform/settings', { trialDays: 7 });
    try { const { c: c2 } = await newTenant(app, own); expect((await c2.get('/license')).body.license.features).toBeTruthy(); } finally { await P.patch('/platform/settings', { trialDays: 0 }); }
  });
});
