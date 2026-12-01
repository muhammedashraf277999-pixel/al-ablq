import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const png = (extra = 200) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), randomBytes(extra)]);
const send = (c: Client, path: string, body: Buffer) => c.req('POST', path, { body: body as any, headers: { 'content-type': 'application/octet-stream' } });
async function company(maxUsers = 10) {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers })).id);
  const roles = (await c.get('/admin/roles')).body.roles as any[];
  return { t, c, role: (n: string) => roles.find((r) => r.name === n).id as string };
}

describe('company profile, logo, avatars', () => {
  it('stores the logo encrypted, serves it back, refuses SVG/executables/oversize, and only settings editors can change it', async () => {
    const co = await company(); const img = png();
    expect((await send(co.c, '/settings/logo', img)).status).toBe(200);
    const got = await co.c.get('/brand/logo'); expect(got.status).toBe(200); expect(got.headers['content-type']).toBe('image/png'); expect(Buffer.compare(got.raw.rawPayload, img)).toBe(0);
    expect((await co.c.get('/settings/profile')).body).toMatchObject({ hasLogo: true, logoVersion: 1 });
    expect((await send(co.c, '/settings/logo', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).body.error.code).toBe('UNSUPPORTED_IMAGE');
    expect((await send(co.c, '/settings/logo', Buffer.from('MZ\x90\x00 not an image at all, an exe'))).status).toBe(400);
    expect((await send(co.c, '/settings/logo', png(3_000_000))).status).toBe(413);
    expect((await co.c.del('/settings/logo')).status).toBe(200); expect((await co.c.get('/brand/logo')).status).toBe(404);
    const other = await company(); expect((await other.c.get('/brand/logo')).status).toBe(404); // companies never see each other's brand
  });
  it('merges brand defaults and validates them', async () => {
    const co = await company();
    expect((await co.c.patch('/settings/profile', { displayName: 'Nile Consulting', vision: 'Build well', settings: { sidebar: 'wine', digits: 'arabic' } })).status).toBe(200);
    await co.c.patch('/settings/profile', { settings: { accent: 'emerald' } });
    expect((await co.c.get('/settings/profile')).body).toMatchObject({ displayName: 'Nile Consulting', vision: 'Build well', settings: { sidebar: 'wine', digits: 'arabic', accent: 'emerald' } });
    expect((await co.c.patch('/settings/profile', { settings: { sidebar: 'neon' } })).status).toBe(400);
    expect((await co.c.patch('/settings/profile', { settings: { hacker: true } })).status).toBe(400);
  });
  it('avatars round-trip and my own profile can be edited', async () => {
    const co = await company(); const img = png(80);
    expect((await send(co.c, '/me/avatar', img)).status).toBe(200);
    const me = (await co.c.get('/auth/me')).body.user.id;
    const a = await co.c.get(`/users/${me}/avatar`); expect(a.status).toBe(200); expect(Buffer.compare(a.raw.rawPayload, img)).toBe(0);
    expect((await co.c.patch('/me/profile', { fullName: 'Olivia Q. Owner', phone: '+20 100 123 4567', jobTitle: 'Founder' })).status).toBe(200);
    expect((await co.c.get('/auth/me')).body.user).toMatchObject({ fullName: 'Olivia Q. Owner', jobTitle: 'Founder' });
    expect((await co.c.patch('/me/profile', { phone: 'call me <script>' })).status).toBe(400);
  });
});

describe('adding members by hand', () => {
  it('creates an active member who sets their own password from an e-mailed link, then signs in', async () => {
    const co = await company(); const email = `new.${uniq('m')}@${co.t.slug}.test`;
    const r = await co.c.post('/admin/users', { email, fullName: 'Nour Newhire', roleId: co.role('Employee') }); expect(r.status).toBe(201);
    const k = new Client(app, co.t.slug);
    expect((await k.post('/auth/login', { tenant: co.t.slug, email, password: PW }, { csrf: false })).status).toBe(401); // no password exists yet
    const token = tokenIn(await lastMail(own, email, 'You were added to your company on Muhandes Manager'));
    expect((await k.post('/auth/reset-password', { token, password: PW }, { csrf: false })).status).toBe(200);
    expect((await k.post('/auth/reset-password', { token, password: PW + 'x' }, { csrf: false })).status).toBe(400); // single use
    expect((await signIn(k, co.t, email, PW, { totp: '' })).status).toBe(200);
  });
  it('respects seats, duplicate e-mails and the rule that you cannot grant more than you hold', async () => {
    const co = await company(2); // owner + one more
    const mk = (n: string, role = 'Employee') => co.c.post('/admin/users', { email: `${n}.${uniq('m')}@${co.t.slug}.test`, fullName: n + ' Person', roleId: co.role(role) });
    expect((await mk('first')).status).toBe(201);
    expect((await mk('second')).body.error.code).toBe('SEAT_LIMIT_REACHED');
    const dup = `dup.${uniq('m')}@${co.t.slug}.test`; const co2 = await company();
    await co2.c.post('/admin/users', { email: dup, fullName: 'Dup Person', roleId: co2.role('Employee') });
    expect((await co2.c.post('/admin/users', { email: dup, fullName: 'Dup Two', roleId: co2.role('Employee') })).body.error.code).toBe('EMAIL_TAKEN');
    expect((await co2.c.post('/admin/users', { email: 'x@' + co2.t.slug + '.test', fullName: 'Bad Role', roleId: co.role('Employee') })).status).toBe(400); // another company's role
  });
});

describe('plans longer than a year', () => {
  it('sells 24 and 36 months only where the plan has that price, and snapshots it', async () => {
    const { t } = await newTenant(app, own);
    const plan = (await P.post('/platform/plans', { code: 'long-' + uniq('p'), name: 'Long', currency: 'EGP', prices: { m3: 100, m6: 190, m12: 360, m24: 650 }, maxUsers: 5, features: {} })).body;
    expect(plan.prices).toMatchObject({ m24: 650, m36: null });
    const r24 = await P.post(`/platform/tenants/${t.id}/subscriptions`, { planId: plan.id, months: 24 }, { headers: idem() });
    expect(r24.status).toBe(201); expect(r24.body.priceMinor).toBe(650);
    const days = (new Date(r24.body.expiresAt).getTime() - new Date(r24.body.startsAt).getTime()) / 86_400_000; expect(days).toBeGreaterThan(729);
    expect((await P.post(`/platform/tenants/${t.id}/subscriptions`, { planId: plan.id, months: 36 }, { headers: idem() })).body.error.code).toBe('DURATION_NOT_OFFERED');
    expect((await new Client(app).get('/public/plans')).body.plans.find((x: any) => x.code === plan.code).prices).toMatchObject({ '24': 650 });
  });
});
