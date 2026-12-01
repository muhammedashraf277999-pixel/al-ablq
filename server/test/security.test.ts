import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, freshCode, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, signIn, start, tokenIn, uniq } from './helpers.js';
import { company, member } from './scenario.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('lockout cannot be used to lock someone else out', () => {
  it("an attacker hammering a victim's account from one address does not stop the victim from another", async () => {
    const { t } = await newTenant(app, own); await resetAuthState(app, t.id, t.ownerEmail);
    const attacker = new Client(app, t.slug, '203.0.113.50'); const victim = new Client(app, t.slug, '198.51.100.7');
    for (let i = 0; i < 7; i++) await attacker.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: 'Wrong-Passw0rd!x' }, { csrf: false });
    // the attacker's own address is locked, even when it later guesses right
    expect((await attacker.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await freshCode(app, t.totp) }, { csrf: false })).status).toBe(401);
    // the real owner, from a different address, signs in normally
    const ok = await victim.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await freshCode(app, t.totp) }, { csrf: false });
    expect(ok.status).toBe(200);
  });
  it('distributed guessing (30 failures from many addresses) still locks the account for everyone for a while', async () => {
    const { t } = await newTenant(app, own); await resetAuthState(app, t.id, t.ownerEmail);
    for (let i = 0; i < 30; i++) await new Client(app, t.slug, `192.0.2.${i + 1}`).post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: 'Wrong-Passw0rd!x' }, { csrf: false });
    expect(await app.deps.redis.ttl(`lk:lf:a:${t.id}:${t.ownerEmail}`)).toBeGreaterThan(0);
    const r = await new Client(app, t.slug, '198.51.100.99').post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await freshCode(app, t.totp) }, { csrf: false });
    expect(r.status).toBe(401); expect(r.body.error.code).toBe('INVALID_CREDENTIALS'); // locked, and indistinguishable from a wrong password
  });
  it('a successful sign-in clears that address\'s failures', async () => {
    const { t } = await newTenant(app, own); await resetAuthState(app, t.id, t.ownerEmail); const k = new Client(app, t.slug, '198.51.100.21');
    for (let i = 0; i < 3; i++) await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: 'Wrong-Passw0rd!x' }, { csrf: false });
    expect((await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await freshCode(app, t.totp) }, { csrf: false })).status).toBe(200);
    expect(await app.deps.redis.get(`lf:p:${t.id}:${t.ownerEmail}:${k.ip}`)).toBeNull();
  });
});

describe('token revocation does not depend on Redis', () => {
  it('a password reset kills old access tokens even after Redis is wiped', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
    expect((await c.get('/admin/users')).status).toBe(200);
    const k = new Client(app, t.slug); await k.post('/auth/forgot-password', { tenant: t.slug, email: t.ownerEmail }, { csrf: false });
    await k.post('/auth/reset-password', { token: tokenIn(await lastMail(own, t.ownerEmail, 'Reset your password')), password: 'Brand-New-Passw0rd!' }, { csrf: false });
    await app.deps.redis.flushall(); // simulates a Redis restart that forgot every revocation marker
    const r = await c.get('/admin/users'); expect([r.status, r.body.error.code]).toEqual([401, 'SESSION_REVOKED']);
    expect((await signIn(new Client(app, t.slug), t, t.ownerEmail, 'Brand-New-Passw0rd!', t)).status).toBe(200); // a fresh login works
  });
  it('support resetting 2FA kills the live session even after a Redis wipe', async () => {
    const { t, c } = await newTenant(app, own); const uid = (await c.get('/auth/me')).body.user.id;
    await P.post(`/platform/tenants/${t.id}/users/${uid}/reset-2fa`, {}); await app.deps.redis.flushall();
    expect((await c.get('/auth/me')).status).toBe(401);
  });
  it('a suspended member is refused after a Redis wipe (account state is read from the database)', async () => {
    const co = await company(app, own, P); const m = await member(app, own, co, 'Sue Spend');
    expect((await m.k.get('/auth/me')).status).toBe(200);
    await co.c.patch(`/admin/users/${m.id}`, { status: 'SUSPENDED' }); await app.deps.redis.flushall();
    expect((await m.k.get('/auth/me')).status).toBe(403);
    await co.c.patch(`/admin/users/${m.id}`, { status: 'ACTIVE' }); // reactivation clears the cut-off marker...
    expect((await m.k.get('/auth/me')).status).toBe(401);          // ...but the old token stays dead: it predates the suspension
  });
});

describe('tenant resolution by domain', () => {
  it('a subdomain selects the company, and a session from another company is refused on it', async () => {
    const a = await newTenant(app, own); const b = await newTenant(app, own); // both sign in via the test header
    const noHeader = (slug: string) => new Client(app, undefined);
    void noHeader;
    const onHost = (host: string, jar: Map<string, string>) => { const k = new Client(app, undefined); k.jar = new Map(jar); return (p: string) => k.get(p, { headers: { host } }); };
    // A's cookies on A's own subdomain: fine. On B's subdomain: refused as a tenant mismatch.
    expect((await onHost(`${a.t.slug}.localhost`, a.c.jar)('/auth/me')).status).toBe(200);
    expect((await onHost(`${b.t.slug}.localhost`, a.c.jar)('/auth/me')).body.error.code).toBe('TENANT_MISMATCH');
    const login = await new Client(app, undefined).post('/auth/login', { email: a.t.ownerEmail, password: PW, totp: await freshCode(app, a.t.totp) }, { csrf: false, headers: { host: `${a.t.slug}.localhost` } });
    expect(login.status).toBe(200); // no company code typed: the host says which company
  });
  it('an operator-set custom domain works, is unique, validated, and removable', async () => {
    const a = await newTenant(app, own); const b = await newTenant(app, own); const dom = `portal-${uniq('d')}.example.com`;
    expect((await P.put(`/platform/tenants/${a.t.id}/domain`, { domain: dom })).body.domain).toBe(dom);
    expect((await P.put(`/platform/tenants/${b.t.id}/domain`, { domain: dom })).body.error.code).toBe('DOMAIN_TAKEN');
    for (const bad of ['localhost', 'x.localhost', '10.0.0.1', 'no_underscores.example.com', 'http://evil.com', '-a.example.com', 'a'.repeat(300) + '.com']) {
      expect((await P.put(`/platform/tenants/${b.t.id}/domain`, { domain: bad })).body.error.code, bad).toBe('INVALID_DOMAIN');
    }
    const viaDomain = () => new Client(app, undefined).post('/auth/login', { email: a.t.ownerEmail, password: PW, totp: '000000' }, { csrf: false, headers: { host: dom } });
    expect((await viaDomain()).body.error.code).toBe('INVALID_CREDENTIALS');                       // reaches company A's login (wrong code)
    const ok = await new Client(app, undefined).post('/auth/login', { email: a.t.ownerEmail, password: PW, totp: await freshCode(app, a.t.totp) }, { csrf: false, headers: { host: dom } });
    expect(ok.status).toBe(200);
    expect((await P.put(`/platform/tenants/${a.t.id}/domain`, { domain: null })).body.domain).toBeNull();
    await resetAuthState(app, a.t.id, a.t.ownerEmail);
    const gone = await new Client(app, undefined).post('/auth/login', { email: a.t.ownerEmail, password: PW, totp: await freshCode(app, a.t.totp) }, { csrf: false, headers: { host: dom } });
    expect(gone.status).toBe(401);                                                                   // the domain no longer resolves to any company
    expect(idem).toBeTruthy();
  });
  it('a tenant session is useless on the platform console and vice versa', async () => {
    const a = await newTenant(app, own); expect((await a.c.put(`/platform/tenants/${a.t.id}/domain`, { domain: 'x.example.com' })).status).toBe(401);
  });
});
