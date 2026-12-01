import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generate } from 'otplib';
import { Client, PW, freshCode, lastMail, newTenant, owner, resetAuthState, signIn, start, tokenIn, uniq } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let t: any; let c: Client;
beforeAll(async () => { app = await start(); own = owner(); ({ t, c } = await newTenant(app, own)); });
afterAll(async () => { await app.close(); await own.end(); });

const setCookies = (r: any) => ([] as string[]).concat(r.headers['set-cookie'] ?? []);

describe('registration and login', () => {
  it('owner without 2FA is limited to enrolment until TOTP is enabled', async () => {
    const slug = uniq(); const k = new Client(app, slug); const email = `o@${slug}.test`;
    await k.post('/public/tenants', { companyName: 'Zed Co', slug, ownerName: 'Zed Owner', ownerEmail: email, password: PW });
    // email not verified yet: right password is still refused
    expect((await k.post('/auth/login', { tenant: slug, email, password: PW }, { csrf: false })).body.error.code).toBe('EMAIL_NOT_VERIFIED');
    await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
    const r = await k.post('/auth/login', { tenant: slug, email, password: PW }, { csrf: false });
    expect(r.body.scope).toBe('enroll_2fa');
    expect((await k.get('/admin/users')).body.error.code).toBe('TWO_FACTOR_REQUIRED');
    expect((await k.get('/auth/me')).status).toBe(200); // enrolment endpoints stay reachable
  });
  it('session cookies are __Host-, HttpOnly, Secure, SameSite=Strict; the csrf cookie is readable by JS', async () => {
    const k = new Client(app, t.slug);
    const r = await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await freshCode(app, t.totp) }, { csrf: false });
    const cs = setCookies(r);
    for (const n of ['__Host-at', '__Host-rt']) {
      const line = cs.find((x) => x.startsWith(n + '='))!;
      expect(line, n).toMatch(/HttpOnly/); expect(line).toMatch(/Secure/); expect(line).toMatch(/SameSite=Strict/); expect(line).toMatch(/Path=\//);
      expect(line).not.toMatch(/Domain=/);
    }
    expect(cs.find((x) => x.startsWith('__Host-csrf='))).not.toMatch(/HttpOnly/);
    expect(JSON.stringify(r.body)).not.toMatch(/eyJ/); // no JWT in the body, so nothing for localStorage
  });
  it('unknown tenant, unknown user and wrong password are indistinguishable', async () => {
    await resetAuthState(app, t.id, t.ownerEmail);
    const a = await new Client(app, t.slug).post('/auth/login', { tenant: t.slug, email: 'nobody@x.test', password: PW }, { csrf: false });
    const b = await new Client(app, t.slug).post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: 'Wrong-Passw0rd!x' }, { csrf: false });
    const d = await new Client(app, 'nope-tenant').post('/auth/login', { tenant: 'nope-tenant', email: t.ownerEmail, password: PW }, { csrf: false });
    for (const r of [a, b, d]) expect(r.body).toEqual({ error: { code: 'INVALID_CREDENTIALS', message: 'INVALID_CREDENTIALS' } });
    expect([a.status, b.status, d.status]).toEqual([401, 401, 401]);
  });
  it('locks the account after repeated failures, with backoff, and still answers generically', async () => {
    const { t: t2 } = await newTenant(app, own); const k = new Client(app, t2.slug);
    for (let i = 0; i < 5; i++) expect((await k.post('/auth/login', { tenant: t2.slug, email: t2.ownerEmail, password: 'Wrong-Passw0rd!x' }, { csrf: false })).status).toBe(401);
    const locked = await k.post('/auth/login', { tenant: t2.slug, email: t2.ownerEmail, password: PW, totp: await freshCode(app, t2.totp) }, { csrf: false });
    expect(locked.status).toBe(401); expect(locked.body.error.code).toBe('INVALID_CREDENTIALS'); // even the right password is refused while locked
    expect(await app.deps.redis.ttl(`lk:lf:p:${t2.id}:${t2.ownerEmail}:${k.ip}`)).toBeGreaterThan(0);
  });
  it('rejects unknown keys (mass assignment) and weak passwords', async () => {
    const slug = uniq();
    const r = await new Client(app).post('/public/tenants', { companyName: 'Mass Co', slug, ownerName: 'M M', ownerEmail: `m@${slug}.test`, password: PW, role: 'admin', tenant_id: t.id, plan_id: 'x' });
    expect(r.status).toBe(400); expect(r.body.error.code).toBe('VALIDATION');
    const w = await new Client(app).post('/public/tenants', { companyName: 'Weak Co', slug: uniq(), ownerName: 'W W', ownerEmail: 'w@w.test', password: 'short' });
    expect(w.body.error.code).toBe('PASSWORD_TOO_SHORT');
  });
});

describe('csrf and origin', () => {
  it('state-changing requests need the CSRF header', async () => {
    const k = new Client(app, t.slug); await signIn(k, t, t.ownerEmail, PW, t);
    expect((await k.post('/admin/join-links', { ttlDays: 3 }, { csrf: false })).body.error.code).toBe('CSRF');
    expect((await k.post('/admin/join-links', { ttlDays: 3 }, { headers: { 'x-csrf-token': 'forged' }, csrf: false })).body.error.code).toBe('CSRF');
  });
  it('a foreign Origin is refused', async () => {
    const k = new Client(app, t.slug); await signIn(k, t, t.ownerEmail, PW, t);
    expect((await k.post('/admin/join-links', { ttlDays: 3 }, { headers: { origin: 'https://evil.example' } })).body.error.code).toBe('ORIGIN_NOT_ALLOWED');
    expect((await k.post('/admin/join-links', { ttlDays: 3 }, { headers: { origin: 'http://localhost:5173' } })).status).toBe(402); // allowed origin passes (license locked: no plan yet)
  });
});

describe('refresh token rotation and theft detection', () => {
  it('rotates on every use and kills the whole family when an old token is replayed', async () => {
    const k = new Client(app, t.slug); await signIn(k, t, t.ownerEmail, PW, t);
    const rt1 = k.jar.get('__Host-rt')!;
    const r1 = await k.post('/auth/refresh'); expect(r1.status).toBe(200);
    const rt2 = k.jar.get('__Host-rt')!; expect(rt2).not.toBe(rt1);
    // attacker replays the stolen, already-rotated token (with the victim's csrf value)
    const thief = new Client(app, t.slug); thief.jar.set('__Host-rt', rt1); thief.jar.set('__Host-csrf', k.csrf!);
    const bad = await thief.post('/auth/refresh');
    expect(bad.status).toBe(401); expect(bad.body.error.code).toBe('SESSION_REVOKED');
    // the legitimate holder is cut off too: the family is dead, including the freshly issued token
    expect((await k.post('/auth/refresh')).status).toBe(401);
    expect((await k.get('/auth/me')).status).toBe(401);
    const logged = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('audit_log').select('action').where('action', '=', 'auth.refresh_reuse_detected').execute());
    expect(logged.length).toBeGreaterThan(0);
  });
  it('two parallel refreshes with the same token cannot both succeed', async () => {
    const k = new Client(app, t.slug); await signIn(k, t, t.ownerEmail, PW, t);
    const make = () => { const x = new Client(app, t.slug); x.jar = new Map(k.jar); return x; };
    const [x, y] = [make(), make()];
    const res = await Promise.all([x.post('/auth/refresh'), y.post('/auth/refresh')]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 401]);
    // Known, deliberate consequence: the loser is treated as theft and kills the family, so the WINNER is logged out too.
    // The web client must therefore refresh single-flight across tabs (UI slice), or this logs users out.
    const winner = res[0].status === 200 ? x : y;
    expect((await winner.post('/auth/refresh')).status).toBe(401);
    expect((await winner.get('/auth/me')).status).toBe(401);
  });
  it('logout revokes the session at once', async () => {
    const k = new Client(app, t.slug); await signIn(k, t, t.ownerEmail, PW, t);
    const access = k.jar.get('__Host-at')!;
    expect((await k.post('/auth/logout')).status).toBe(204);
    const replay = new Client(app, t.slug); replay.jar.set('__Host-at', access);
    expect((await replay.get('/auth/me')).body.error.code).toBe('SESSION_REVOKED');
  });
});

describe('two-factor', () => {
  beforeAll(() => resetAuthState(app, t.id, t.ownerEmail));
  it('requires the code once enabled, rejects a wrong code, and a code works only once', async () => {
    const k = new Client(app, t.slug);
    expect((await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW }, { csrf: false })).body.error.code).toBe('TOTP_REQUIRED');
    expect((await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: '000000' }, { csrf: false })).status).toBe(401);
    const code = await freshCode(app, t.totp);
    const ok = await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: code }, { csrf: false });
    expect(ok.status).toBe(200);
    const reuse = await new Client(app, t.slug).post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: code }, { csrf: false });
    expect(reuse.status).toBe(401); // same code, 90s replay window closed
  });
  it('the TOTP secret is encrypted at rest with the tenant key', async () => {
    const row = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('totp_secret_enc').where('is_owner', '=', true).executeTakeFirst());
    expect(row!.totp_secret_enc).toMatch(/^v1\./); expect(row!.totp_secret_enc).not.toContain(t.totp);
  });
});

describe('password reset', () => {
  it('always answers 202 and sends nothing for unknown accounts', async () => {
    const k = new Client(app, t.slug);
    const count = async () => (await app.deps.db.platform.selectFrom('email_outbox').select('id').where('to_email', '=', 'ghost@x.test').execute()).length;
    const before = await count();
    expect((await k.post('/auth/forgot-password', { tenant: t.slug, email: 'ghost@x.test' }, { csrf: false })).status).toBe(202);
    expect((await k.post('/auth/forgot-password', { tenant: 'no-such', email: 'ghost@x.test' }, { csrf: false })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 300));
    expect(await count()).toBe(before);
  });
  it('token is single use, kills every session, and does not bypass 2FA', async () => {
    const { t: t3 } = await newTenant(app, own); const live = new Client(app, t3.slug); await signIn(live, t3, t3.ownerEmail, PW, t3);
    const k = new Client(app, t3.slug);
    await k.post('/auth/forgot-password', { tenant: t3.slug, email: t3.ownerEmail }, { csrf: false });
    const token = tokenIn(await lastMail(own, t3.ownerEmail, 'Reset your password'));
    const NEW = 'Brand-New-Passw0rd!';
    expect((await k.post('/auth/reset-password', { token, password: 'weak' }, { csrf: false })).status).toBe(400);
    expect((await k.post('/auth/reset-password', { token, password: NEW }, { csrf: false })).status).toBe(200);
    expect((await k.post('/auth/reset-password', { token, password: NEW }, { csrf: false })).body.error.code).toBe('INVALID_TOKEN');
    expect((await live.get('/auth/me')).status).toBe(401); // the old session died instantly
    const noTotp = await new Client(app, t3.slug).post('/auth/login', { tenant: t3.slug, email: t3.ownerEmail, password: NEW }, { csrf: false });
    expect(noTotp.body.error.code).toBe('TOTP_REQUIRED');
    const ok = await new Client(app, t3.slug).post('/auth/login', { tenant: t3.slug, email: t3.ownerEmail, password: NEW, totp: await freshCode(app, t3.totp) }, { csrf: false });
    expect(ok.status).toBe(200);
    expect(await lastMail(own, t3.ownerEmail, 'Your password was changed')).toBeTruthy();
  });
  it('a reset token for one tenant is useless against another', async () => {
    const { t: t4 } = await newTenant(app, own);
    const k = new Client(app, t4.slug); await k.post('/auth/forgot-password', { tenant: t4.slug, email: t4.ownerEmail }, { csrf: false });
    const token = tokenIn(await lastMail(own, t4.ownerEmail, 'Reset your password'));
    const forged = token.replace(t4.id, t.id);
    expect((await k.post('/auth/reset-password', { token: forged, password: 'Brand-New-Passw0rd!' }, { csrf: false })).body.error.code).toBe('INVALID_TOKEN');
  });
});
