import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generate } from 'otplib';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, signIn, start, tokenIn, uniq } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const bearer = (t: string) => ({ headers: { authorization: `Bearer ${t}` } });

describe('Android app API', () => {
  it('signs in with tokens in the body (no cookies), calls the API with a Bearer header, rotates the refresh token and detects reuse', async () => {
    const { t } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    await resetAuthState(app, t.id, t.ownerEmail);
    const m = new Client(app); const r = await m.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await generate({ secret: t.totp }), client: 'mobile', deviceName: 'Pixel 8' }, { csrf: false });
    expect(r.status).toBe(200); expect(r.body).toMatchObject({ expiresIn: 900 }); expect(r.body.accessToken).toBeTruthy(); expect(r.body.refreshToken).toBeTruthy(); expect(m.jar.size).toBe(0);
    expect((await m.get('/auth/me', bearer(r.body.accessToken))).status).toBe(200);
    expect((await m.put('/lists/project_phase', { items: [{ label: 'Mobile' }] }, bearer(r.body.accessToken))).status).toBe(200); // no CSRF needed for a Bearer
    expect((await m.get('/auth/me', bearer('x.y.z'))).status).toBe(401);
    expect((await m.post('/auth/refresh', { refreshToken: r.body.refreshToken })).status).toBe(401); // the body form needs client: mobile
    const n = await m.post('/auth/refresh', { client: 'mobile', refreshToken: r.body.refreshToken }); expect(n.status).toBe(200); expect(n.body.refreshToken).not.toBe(r.body.refreshToken);
    expect((await m.get('/lists', bearer(n.body.accessToken))).status).toBe(200);
    const stolen = await m.post('/auth/refresh', { client: 'mobile', refreshToken: r.body.refreshToken }); expect(stolen.status).toBe(401);        // old token replayed
    expect((await m.post('/auth/refresh', { client: 'mobile', refreshToken: n.body.refreshToken })).status).toBe(401);                             // the whole family is dead
  });

  it('logout revokes the refresh token; the version gate answers without sign-in', async () => {
    const { t } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    await resetAuthState(app, t.id, t.ownerEmail);
    const m = new Client(app); const r = await m.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await generate({ secret: t.totp }), client: 'mobile' }, { csrf: false });
    expect((await m.post('/auth/logout', { client: 'mobile', refreshToken: r.body.refreshToken })).status).toBe(204);
    expect((await m.post('/auth/refresh', { client: 'mobile', refreshToken: r.body.refreshToken })).status).toBe(401);
    expect((await new Client(app).get('/public/app-config')).body).toMatchObject({ apiVersion: 1, minAppVersion: 1 });
  });

  it('staff can delete their own account in the app: sign-in dies, details are erased, the owner cannot', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    expect((await c.post('/me/delete-account', { password: PW })).body.error.code).toBe('OWNER_CANNOT_DELETE');
    const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string; const roles = (await c.get('/admin/roles')).body.roles as any[];
    const email = `staff.${uniq('m')}@${t.slug}.test`; const k = new Client(app, t.slug);
    await k.post('/join/' + t.slug, { code, fullName: 'Sam Staff', email, password: PW }, { csrf: false });
    await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
    const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
    await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === 'Employee').id }, { headers: idem() });
    await signIn(k, t, email, PW, { totp: '' });
    expect((await k.post('/me/delete-account', { password: 'wrong-password-1' })).status).toBe(401);
    expect((await k.post('/me/delete-account', { password: PW })).status).toBe(200);
    expect((await k.get('/auth/me')).status).toBe(401);
    const row = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select(['full_name', 'email', 'status', 'phone_enc']).where('id', '=', id).executeTakeFirstOrThrow());
    expect(row).toMatchObject({ full_name: 'Deleted user', status: 'SUSPENDED', phone_enc: null }); expect(row.email).toContain('deleted.invalid');
    await resetAuthState(app, t.id, email); expect((await signIn(new Client(app, t.slug), t, email, PW, { totp: '' })).status).toBe(401);
  });
});

describe('find my company', () => {
  it('answers the same for any address, and mails the company list only when the account exists', async () => {
    const { t } = await newTenant(app, own); const c = new Client(app);
    const known = await c.post('/auth/find-company', { email: t.ownerEmail }); expect(known.status).toBe(202);
    const unknown = await c.post('/auth/find-company', { email: `nobody.${t.slug}@example.test` }); expect(unknown.status).toBe(202); expect(unknown.body).toEqual(known.body);
    await new Promise((r) => setTimeout(r, 500));
    const mail = await lastMail(own, t.ownerEmail, 'Your Muhandes Manager companies'); expect(mail).toContain(t.slug);
    expect((await own.query(`select count(*)::int c from email_outbox where to_email = $1 and subject = 'Your Muhandes Manager companies'`, [`nobody.${t.slug}@example.test`])).rows[0].c).toBe(0);
  });
});
