import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq, type Tenant } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

/** A licensed company with a join link. */
async function company(maxUsers = 10) {
  const { t, c } = await newTenant(app, own);
  await activate(P, t.id, (await makePlan(P, { maxUsers })).id);
  const link = (await c.post('/admin/join-links', { ttlDays: 7 })).body;
  const roles = (await c.get('/admin/roles')).body.roles as any[];
  const role = (n: string) => roles.find((r) => r.name === n).id as string;
  return { t, c, code: link.code as string, role };
}
async function join(t: Tenant, code: string, name: string, extra: object = {}) {
  const email = `${name.toLowerCase().replace(/\W/g, '')}.${uniq('e')}@${t.slug}.test`;
  const k = new Client(app, t.slug);
  const r = await k.post('/join/' + t.slug, { code, fullName: name, email, password: PW, ...extra }, { csrf: false });
  return { k, r, email };
}
async function joinVerified(t: Tenant, code: string, name: string, extra: object = {}) {
  const j = await join(t, code, name, extra);
  await j.k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, j.email, 'Verify your email')) });
  const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', j.email).executeTakeFirstOrThrow())).id as string;
  return { ...j, id };
}

describe('joining', () => {
  it('rejects a bad code and any unknown field (role, tenant_id, status)', async () => {
    const { t, code } = await company();
    expect((await join(t, 'x'.repeat(40), 'Eve Bad')).r.body.error.code).toBe('INVALID_JOIN_LINK');
    for (const extra of [{ role: 'admin' }, { tenant_id: t.id }, { status: 'ACTIVE' }, { roleId: t.id }]) {
      const r = (await join(t, code, 'Eve Mass', extra)).r; expect(r.status, JSON.stringify(extra)).toBe(400); expect(r.body.error.code).toBe('VALIDATION');
    }
  });
  it('creates PENDING_APPROVAL; nothing works until verified and approved', async () => {
    const { t, c, code } = await company();
    const j = await join(t, code, 'Pat Pending', { phone: '+20 100 123 4567', jobTitle: 'Engineer' });
    expect(j.r.status).toBe(202);
    expect((await j.k.post('/auth/login', { tenant: t.slug, email: j.email, password: PW }, { csrf: false })).body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect((await c.get('/admin/join-requests')).body.requests).toHaveLength(0); // unverified emails never reach the admin queue
    await j.k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, j.email, 'Verify your email')) });
    const list = (await c.get('/admin/join-requests')).body.requests;
    expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ fullName: 'Pat Pending', phone: '+20 100 123 4567', jobTitle: 'Engineer' });
    expect((await j.k.post('/auth/login', { tenant: t.slug, email: j.email, password: PW }, { csrf: false })).body.error.code).toBe('PENDING_APPROVAL');
    expect((await j.k.get('/auth/me')).status).toBe(401); // no session was issued
    const raw = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('phone_enc').where('email', '=', j.email).executeTakeFirst());
    expect(raw!.phone_enc).toMatch(/^v1\./); expect(raw!.phone_enc).not.toContain('100 123');
  });
  it('a duplicate email gets the same answer and no second account', async () => {
    const { t, code } = await company(); const a = await join(t, code, 'Dup One');
    const again = await new Client(app, t.slug).post('/join/' + t.slug, { code, fullName: 'Dup Two', email: a.email, password: PW }, { csrf: false });
    expect(again.status).toBe(202);
    const n = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', a.email).execute());
    expect(n).toHaveLength(1);
  });
});

describe('approval, roles and idempotency', () => {
  it('approve needs an Idempotency-Key and a role; replaying returns the same result without a second effect', async () => {
    const { t, c, code, role } = await company(); const u = await joinVerified(t, code, 'Ann Approved');
    const body = { decision: 'approve', roleId: role('Employee'), note: 'welcome' };
    expect((await c.post(`/admin/users/${u.id}/decision`, body)).body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await c.post(`/admin/users/${u.id}/decision`, { decision: 'approve' }, { headers: idem() })).body.error.code).toBe('ROLE_REQUIRED');
    const h = idem();
    const first = await c.post(`/admin/users/${u.id}/decision`, body, { headers: h });
    const second = await c.post(`/admin/users/${u.id}/decision`, body, { headers: h });
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.body).toEqual(first.body); expect(second.headers['idempotent-replayed']).toBe('true');
    const mails = await app.deps.db.platform.selectFrom('email_outbox').select('id').where('to_email', '=', u.email).where('subject', '=', 'Your account was approved').execute();
    expect(mails).toHaveLength(1);
    const audits = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('audit_log').select('id').where('action', '=', 'user.approve').where('entity_id', '=', u.id).execute());
    expect(audits).toHaveLength(1);
    // same key, different payload: refused, never silently applied
    expect((await c.post(`/admin/users/${u.id}/decision`, { ...body, note: 'other' }, { headers: h })).status).toBe(422);
    // an approved user can now sign in
    expect((await signIn(u.k, t, u.email, PW, { totp: '' })).status).toBe(200);
    // a second approval with a fresh key is a conflict, not a duplicate
    expect((await c.post(`/admin/users/${u.id}/decision`, body, { headers: idem() })).body.error.code).toBe('NOT_PENDING');
  });
  it('parallel replays of one key execute once', async () => {
    const { t, c, code, role } = await company(); const u = await joinVerified(t, code, 'Par Allel');
    const h = idem(); const body = { decision: 'approve', roleId: role('Employee') };
    const res = await Promise.all(Array.from({ length: 6 }, () => { const k = new Client(app, t.slug); k.jar = new Map(c.jar); return k.post(`/admin/users/${u.id}/decision`, body, { headers: h }); }));
    expect(res.every((r) => r.status === 200)).toBe(true);
    const audits = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('audit_log').select('id').where('action', '=', 'user.approve').where('entity_id', '=', u.id).execute());
    expect(audits).toHaveLength(1);
  });
  it('seat limit holds under 20 parallel approvals', async () => {
    const { t, c, code, role } = await company(4); // owner + 3 seats
    const users = []; for (let i = 0; i < 20; i++) users.push(await joinVerified(t, code, 'Seat Person ' + String.fromCharCode(65 + i)));
    const clones = () => { const k = new Client(app, t.slug); k.jar = new Map(c.jar); return k; };
    const res = await Promise.all(users.map((u) => clones().post(`/admin/users/${u.id}/decision`, { decision: 'approve', roleId: role('Employee') }, { headers: idem() })));
    const codes = res.map((r) => r.status === 200 ? 200 : r.body.error.code);
    expect(codes.filter((x) => x === 200)).toHaveLength(3);
    expect(codes.filter((x) => x === 'SEAT_LIMIT_REACHED')).toHaveLength(17);
    const active = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('status', '=', 'ACTIVE').execute());
    expect(active).toHaveLength(4);
  });
  it('an admin cannot grant permissions they do not hold', async () => {
    const { t, c, code, role } = await company();
    const adm = await joinVerified(t, code, 'Ad Min'); const emp = await joinVerified(t, code, 'Em Ployee');
    await c.post(`/admin/users/${adm.id}/decision`, { decision: 'approve', roleId: role('Admin') }, { headers: idem() });
    const aud = await c.post('/admin/roles', { name: 'Auditor', permissions: { audit: ['view', 'export'] } }, { headers: idem() });
    expect(aud.status).toBe(201);
    const a = new Client(app, t.slug); const holder = { totp: '' }; await signIn(a, t, adm.email, PW, holder); // Admin role forces 2FA enrolment
    expect((await a.get('/admin/users')).status).toBe(200);
    const r = await a.post(`/admin/users/${emp.id}/decision`, { decision: 'approve', roleId: aud.body.id }, { headers: idem() });
    expect(r.status).toBe(403); expect(r.body.error.code).toBe('CANNOT_GRANT_ABOVE_OWN'); // Auditor includes audit:export, which Admin lacks
    expect((await a.post('/admin/roles', { name: 'X', permissions: {} }, { headers: idem() })).body.error.code).toBe('PERMISSION_DENIED');
  });
  it('role changes apply to a live session at once, and 2FA-forcing roles bite immediately', async () => {
    const { t, c, code, role } = await company();
    const u = await joinVerified(t, code, 'Live Session');
    await c.post(`/admin/users/${u.id}/decision`, { decision: 'approve', roleId: role('Employee') }, { headers: idem() });
    await signIn(u.k, t, u.email, PW, { totp: '' });
    expect((await u.k.get('/admin/users')).body.error.code).toBe('PERMISSION_DENIED');
    const viewer = (await c.post('/admin/roles', { name: 'Viewer', permissions: { users: ['view'] } }, { headers: idem() })).body.id;
    expect((await c.patch(`/admin/users/${u.id}`, { roleId: viewer })).status).toBe(200);
    expect((await u.k.get('/admin/users')).status).toBe(200); // same session, new permissions
    expect((await c.patch(`/admin/users/${u.id}`, { roleId: role('Admin') })).status).toBe(200);
    expect((await u.k.get('/admin/users')).body.error.code).toBe('TWO_FACTOR_REQUIRED'); // Admin requires 2FA, which this user never set up
  });
  it('suspension cuts a live session instantly and blocks login', async () => {
    const { t, c, code, role } = await company();
    const u = await joinVerified(t, code, 'Sus Pend');
    await c.post(`/admin/users/${u.id}/decision`, { decision: 'approve', roleId: role('Employee') }, { headers: idem() });
    await signIn(u.k, t, u.email, PW, { totp: '' });
    expect((await u.k.get('/auth/me')).status).toBe(200);
    expect((await c.patch(`/admin/users/${u.id}`, { status: 'SUSPENDED' })).status).toBe(200);
    expect((await u.k.get('/auth/me')).body.error.code).toBe('SESSION_REVOKED'); // Redis blacklist, no waiting for expiry
    expect((await u.k.post('/auth/refresh')).status).toBe(401);
    expect((await new Client(app, t.slug).post('/auth/login', { tenant: t.slug, email: u.email, password: PW }, { csrf: false })).body.error.code).toBe('ACCOUNT_DISABLED');
  });
  it('the owner and yourself are protected', async () => {
    const { t, c } = await company();
    const me = (await c.get('/auth/me')).body.user.id;
    expect((await c.patch(`/admin/users/${me}`, { status: 'SUSPENDED' })).body.error.code).toBe('CANNOT_EDIT_SELF');
  });
});

describe('tenant separation over HTTP', () => {
  it("B's owner cannot see or decide on A's users; A's session is useless on B's host", async () => {
    const A = await company(); const B = await company();
    const u = await joinVerified(A.t, A.code, 'Cross Tenant');
    expect((await B.c.get('/admin/users')).body.users.every((x: any) => x.email.endsWith(`@${B.t.slug}.test`))).toBe(true);
    expect((await B.c.post(`/admin/users/${u.id}/decision`, { decision: 'approve', roleId: B.role('Employee') }, { headers: idem() })).status).toBe(404);
    expect((await B.c.patch(`/admin/users/${u.id}`, { status: 'SUSPENDED' })).status).toBe(404);
    expect((await A.c.get('/admin/users', { tenant: B.t.slug })).body.error.code).toBe('TENANT_MISMATCH');
    // A's role id cannot be assigned inside B
    const stillPending = await A.c.get('/admin/join-requests'); expect(stillPending.body.requests).toHaveLength(1);
    expect((await B.c.post(`/admin/users/${u.id}/decision`, { decision: 'approve', roleId: A.role('Employee') }, { headers: idem() })).status).toBe(404);
  });
  it('audit trail records who did what, with no secrets', async () => {
    const { t, c, code, role } = await company(); const u = await joinVerified(t, code, 'Audit Me');
    await c.post(`/admin/users/${u.id}/decision`, { decision: 'approve', roleId: role('Employee') }, { headers: idem() });
    const ev = (await c.get('/admin/audit?limit=100')).body.events as any[];
    const e = ev.find((x) => x.action === 'user.approve');
    expect(e).toMatchObject({ actor_type: 'USER', entity: 'user', entity_id: u.id }); expect(e.ip).toBeTruthy();
    const blob = JSON.stringify(ev); expect(blob).not.toMatch(/password|argon2|totp_secret|token=/i);
  });
});
