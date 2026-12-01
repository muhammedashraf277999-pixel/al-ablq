import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import { generate } from 'otplib';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, signIn, start, tokenIn, uniq } from './helpers.js';
import { cleanup, runLicenseReminders } from '../src/jobs.js';
import { sha256 } from '../src/crypto.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const DAY = 86_400_000;
const su = (sql: string) => { const r = spawnSync('su', ['postgres', '-c', `psql -q -d folio_test -c "${sql}"`], { encoding: 'utf8' }); return r.stdout + r.stderr; };
const mails = (to: string, subject?: string) => app.deps.db.platform.selectFrom('email_outbox').select(['subject', 'body']).where('to_email', '=', to)
  .$if(!!subject, (q) => q.where('subject', 'like', subject + '%')).execute();
async function expiring(inDays: number, o: { members?: boolean } = {}) {
  const { t, c } = await newTenant(app, own);
  await app.deps.db.platform.insertInto('subscriptions').values({ tenant_id: t.id, kind: 'MANUAL', plan_name: 'Pro', price_minor: 1, currency: 'EGP', max_users: 10, months: 3,
    starts_at: new Date(Date.now() - 80 * DAY), expires_at: new Date(Date.now() + inDays * DAY) }).execute();
  return { t, c };
}
const mine = (sent: any[], id: string) => sent.filter((s) => s.tenantId === id);

describe('licence reminders', () => {
  it('sends 30 / 15 / 3 once each as the expiry approaches, and never twice', async () => {
    const { t } = await expiring(29.5);
    expect(mine(await runLicenseReminders(app.deps), t.id)).toEqual([{ tenantId: t.id, kind: 'REMINDER', daysBefore: 30, to: 1 }]);
    expect(mine(await runLicenseReminders(app.deps), t.id)).toEqual([]);                       // same day again: nothing
    const later = (n: number) => runLicenseReminders(app.deps, new Date(Date.now() + n * DAY));
    expect(mine(await later(15), t.id)[0]).toMatchObject({ kind: 'REMINDER', daysBefore: 15 }); // ~14.5 days left
    expect(mine(await later(15), t.id)).toEqual([]);
    expect(mine(await later(27), t.id)[0]).toMatchObject({ kind: 'REMINDER', daysBefore: 3 });  // ~2.5 days left
    const subjects = (await mails(t.ownerEmail, 'Your subscription expires')).map((m) => m.subject);
    expect(subjects).toHaveLength(3);
  });
  it('after downtime it sends only the most urgent reminder and marks the missed ones as sent', async () => {
    const { t } = await expiring(2);
    expect(mine(await runLicenseReminders(app.deps), t.id)).toEqual([{ tenantId: t.id, kind: 'REMINDER', daysBefore: 3, to: 1 }]);
    expect(mine(await runLicenseReminders(app.deps, new Date(Date.now() + DAY)), t.id)).toEqual([]);
    expect(await mails(t.ownerEmail, 'Your subscription expires')).toHaveLength(1);
  });
  it('two schedulers running at the same time still send exactly one mail', async () => {
    const { t } = await expiring(10);
    const [a, b] = await Promise.all([runLicenseReminders(app.deps), runLicenseReminders(app.deps)]);
    expect(mine(a, t.id).length + mine(b, t.id).length).toBe(1);
    expect(await mails(t.ownerEmail, 'Your subscription expires')).toHaveLength(1);
  });
  it('a renewal restarts the cycle (new expiry date, new reminders)', async () => {
    const { t } = await expiring(5);
    await runLicenseReminders(app.deps);
    const plan = await makePlan(P); const r = await activate(P, t.id, plan.id, 3);
    expect(mine(await runLicenseReminders(app.deps), t.id)).toEqual([]);                     // far from the new expiry
    const nearNewExpiry = new Date(Date.parse(r.expiresAt) - 10 * DAY);
    expect(mine(await runLicenseReminders(app.deps, nearNewExpiry), t.id)[0]).toMatchObject({ kind: 'REMINDER', daysBefore: 15 });
  });
  it('says so once when the licence expires (read-only) and once when it locks', async () => {
    const ro = await expiring(-1); const lk = await expiring(-10);
    const run1 = await runLicenseReminders(app.deps); // one run handles every company
    expect(mine(run1, ro.t.id)[0]).toMatchObject({ kind: 'EXPIRED' }); expect(mine(run1, lk.t.id)[0]).toMatchObject({ kind: 'LOCKED' });
    const run2 = await runLicenseReminders(app.deps);
    expect(mine(run2, ro.t.id)).toEqual([]); expect(mine(run2, lk.t.id)).toEqual([]);
    expect((await mails(ro.t.ownerEmail, 'Your subscription has expired'))[0].body).toMatch(/read and export/);
    expect((await mails(lk.t.ownerEmail, 'Your subscription has lapsed'))[0].body).toMatch(/Your data is kept/);
  });
  it('reaches the owner and people who can see the licence, not ordinary staff; skips suspended companies', async () => {
    const { t, c } = await expiring(20);
    const roles = (await c.get('/admin/roles')).body.roles as any[]; const code = (await c.post('/admin/join-links', { ttlDays: 3 })).body.code;
    const add = async (name: string, role: string) => {
      const email = `${name}.${uniq('r')}@${t.slug}.test`; const k = new Client(app, t.slug);
      await k.post('/join/' + t.slug, { code, fullName: name + ' Person', email, password: PW }, { csrf: false });
      await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
      const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id;
      await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === role).id }, { headers: idem() }); return email;
    };
    const admin = await add('adm', 'Admin'); const staff = await add('stf', 'Employee');
    const sent = mine(await runLicenseReminders(app.deps), t.id);
    expect(sent[0].to).toBe(2);
    expect(await mails(admin, 'Your subscription expires')).toHaveLength(1); expect(await mails(staff, 'Your subscription expires')).toHaveLength(0);
    const sus = await expiring(2); await P.post(`/platform/tenants/${sus.t.id}/status`, { status: 'SUSPENDED' });
    expect(mine(await runLicenseReminders(app.deps), sus.t.id)).toEqual([]);
  });
  it('the thresholds are configurable from the console', async () => {
    const { t } = await expiring(29);
    await P.patch('/platform/settings', { reminderDays: [10, 5] });
    try { expect(mine(await runLicenseReminders(app.deps), t.id)).toEqual([]); } finally { await P.patch('/platform/settings', { reminderDays: [30, 15, 3] }); }
    expect(mine(await runLicenseReminders(app.deps), t.id)).toHaveLength(1);
  });
});

describe('retention cleanup', () => {
  it('removes expired tokens and old idempotency rows but never audit, ledger or business data', async () => {
    const { t, c } = await newTenant(app, own);
    await activate(P, t.id, (await makePlan(P)).id);
    await c.post('/admin/roles', { name: 'Temp Role', permissions: {} }, { headers: idem() });
    const count = async (tbl: string) => Number((await app.deps.db.platform.selectFrom(tbl as any).select((eb: any) => eb.fn.countAll().as('n')).where('tenant_id', '=', t.id).executeTakeFirst() as any).n);
    const [audit0, idem0, users0, refresh0] = [await count('audit_log'), await count('idempotency_keys'), await count('users'), await count('refresh_tokens')];
    expect(idem0).toBeGreaterThan(0); expect(refresh0).toBeGreaterThan(0);
    su(`update idempotency_keys set created_at = now() - interval '40 days' where tenant_id = '${t.id}'`);
    su(`update refresh_tokens set expires_at = now() - interval '40 days' where tenant_id = '${t.id}'`);
    su(`insert into one_time_tokens (tenant_id, user_id, purpose, token_hash, expires_at) select tenant_id, id, 'verify_email', 'old-' || id, now() - interval '20 days' from users where tenant_id = '${t.id}'`);
    const out = await cleanup(app.deps);
    expect(out.idempotencyKeys).toBeGreaterThanOrEqual(idem0); expect(out.refreshTokens).toBeGreaterThanOrEqual(refresh0); expect(out.oneTimeTokens).toBeGreaterThan(0);
    expect(await count('idempotency_keys')).toBe(0); expect(await count('refresh_tokens')).toBe(0);
    expect([await count('audit_log'), await count('users')]).toEqual([audit0, users0]);
    expect((await c.get('/auth/me')).status).toBe(200); // the access token is stateless: only the refresh row was removed
  });
});

describe('2FA recovery codes', () => {
  const login = (t: any, body: object) => new Client(app, t.slug).post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, ...body }, { csrf: false });
  async function owner2fa() {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
    // newTenant already enrolled TOTP; fetch the codes by regenerating (proves the regenerate endpoint too)
    await resetAuthState(app, t.id, t.ownerEmail);
    const r = await c.post('/auth/recovery-codes/regenerate', { password: PW, code: await generate({ secret: t.totp }) });
    return { t, c, codes: r.body.recoveryCodes as string[], r };
  }
  it('enabling 2FA hands out 10 one-time codes; only hashes are stored', async () => {
    const slug = uniq(); const k = new Client(app, slug); const email = `o@${slug}.test`;
    await k.post('/public/tenants', { companyName: 'Rec Co', slug, ownerName: 'Rec Owner', ownerEmail: email, password: PW });
    await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
    await k.post('/auth/login', { tenant: slug, email, password: PW }, { csrf: false });
    const secret = (await k.post('/auth/totp/setup')).body.secret; await resetAuthState(app);
    const en = await k.post('/auth/totp/enable', { code: await generate({ secret }) });
    expect(en.body.recoveryCodes).toHaveLength(10); for (const c of en.body.recoveryCodes) expect(c).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    expect(new Set(en.body.recoveryCodes).size).toBe(10);
    const id = (await app.deps.db.resolveTenant(slug))!.id;
    const rows = await app.deps.db.withTenant(id, ({ trx }) => trx.selectFrom('recovery_codes').select('code_hash').execute());
    expect(rows.map((r: any) => r.code_hash).sort()).toEqual(en.body.recoveryCodes.map((c: string) => sha256(c)).sort());
    expect(JSON.stringify(rows)).not.toContain(en.body.recoveryCodes[0]);
  });
  it('a code replaces the TOTP once, still needs the password, and tells the user', async () => {
    const { t, codes } = await owner2fa(); expect(codes).toHaveLength(10);
    expect((await login(t, { password: 'Wrong-Passw0rd!x', recoveryCode: codes[0] })).status).toBe(401);   // wrong password: code NOT consumed
    await resetAuthState(app, t.id, t.ownerEmail);
    expect((await login(t, { recoveryCode: codes[0] })).status).toBe(200);
    await resetAuthState(app, t.id, t.ownerEmail);
    expect((await login(t, { recoveryCode: codes[0] })).status).toBe(401);                                 // already used
    expect((await login(t, { recoveryCode: 'AAAAA-AAAAA' })).status).toBe(401);                            // never issued
    expect((await login(t, { recoveryCode: codes[1], totp: '123456' })).status).toBe(400);                 // send one or the other
    const m = await mails(t.ownerEmail, 'A recovery code was used'); expect(m).toHaveLength(1); expect(m[0].body).toMatch(/9 left/);
  });
  it('regenerating needs the password AND a current TOTP, and kills the old codes', async () => {
    const { t, c, codes } = await owner2fa(); await resetAuthState(app, t.id, t.ownerEmail);
    expect((await c.post('/auth/recovery-codes/regenerate', { password: 'Wrong-Passw0rd!x', code: await generate({ secret: t.totp }) })).status).toBe(400);
    expect((await c.post('/auth/recovery-codes/regenerate', { password: PW, code: '000000' })).status).toBe(400);
    await resetAuthState(app, t.id, t.ownerEmail);
    const fresh = await c.post('/auth/recovery-codes/regenerate', { password: PW, code: await generate({ secret: t.totp }) });
    expect(fresh.body.recoveryCodes).toHaveLength(10); expect(fresh.body.recoveryCodes.some((x: string) => codes.includes(x))).toBe(false);
    await resetAuthState(app, t.id, t.ownerEmail);
    expect((await login(t, { recoveryCode: codes[2] })).status).toBe(401);
    expect((await login(t, { recoveryCode: fresh.body.recoveryCodes[0] })).status).toBe(200);
  });
  it('support can reset a user who lost both factors: sessions die, 2FA is re-enrolled, the user is told', async () => {
    const { t, c } = await owner2fa(); const uid = (await c.get('/auth/me')).body.user.id;
    expect((await c.post(`/platform/tenants/${t.id}/users/${uid}/reset-2fa`, {})).status).toBe(401);          // a tenant owner cannot call the console
    expect((await P.post(`/platform/tenants/${t.id}/users/${uid}/reset-2fa`, {})).body.status).toBe('RESET');
    expect((await c.get('/auth/me')).status).toBe(401);                                                         // live session cut
    const r = await login(t, {}); expect(r.status).toBe(200); expect(r.body.scope).toBe('enroll_2fa');         // password only, but locked to enrolment
    expect((await mails(t.ownerEmail, 'Two-factor authentication was reset'))).toHaveLength(1);
    const n = await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('recovery_codes').select('id').execute()); expect(n).toHaveLength(0);
    expect((await P.post(`/platform/tenants/${t.id}/users/00000000-0000-7000-8000-000000000000/reset-2fa`, {})).status).toBe(404);
  });
});

describe('resend verification', () => {
  it('sends a fresh link to an unverified account, invalidating the old one; says nothing about other accounts', async () => {
    const slug = uniq(); const k = new Client(app, slug); const email = `u@${slug}.test`;
    await k.post('/public/tenants', { companyName: 'Resend Co', slug, ownerName: 'Re Send', ownerEmail: email, password: PW });
    const first = tokenIn(await lastMail(own, email, 'Verify your email'));
    expect((await k.post('/auth/resend-verification', { tenant: slug, email }, { csrf: false })).status).toBe(202);
    for (let i = 0; i < 40 && (await mails(email, 'Verify your email')).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    const all = await mails(email, 'Verify your email'); expect(all).toHaveLength(2);
    const second = all.map((m) => tokenIn(m.body)).find((x) => x !== first)!;
    expect((await k.post('/auth/verify-email', { token: first }, { csrf: false })).body.error.code).toBe('INVALID_TOKEN'); // the old link is dead
    expect((await k.post('/auth/verify-email', { token: second }, { csrf: false })).status).toBe(200);
    // now verified, unknown, or another tenant: same 202, no mail
    for (const body of [{ tenant: slug, email }, { tenant: slug, email: 'ghost@x.test' }, { tenant: 'no-such-co', email }]) expect((await k.post('/auth/resend-verification', body, { csrf: false })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 300));
    expect(await mails(email, 'Verify your email')).toHaveLength(2); expect(await mails('ghost@x.test')).toHaveLength(0);
  });
  it('is limited to 3 mails per hour per address', async () => {
    const slug = uniq(); const k = new Client(app, slug); const email = `l@${slug}.test`;
    await k.post('/public/tenants', { companyName: 'Limit Co', slug, ownerName: 'Li Mit', ownerEmail: email, password: PW });
    for (let i = 0; i < 6; i++) await k.post('/auth/resend-verification', { tenant: slug, email }, { csrf: false });
    await new Promise((r) => setTimeout(r, 600));
    expect((await mails(email, 'Verify your email')).length).toBe(1 + 3);
  });
});
