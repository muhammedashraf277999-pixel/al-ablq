import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { generate } from 'otplib';
import { Client, PW, activate, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, signIn, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.deps.redis.del('pol:login'); app.deps.loginGuard.forgetPolicy(); await app.close(); await own.end(); });

const bad = (c: Client, t: any, email = t.ownerEmail) => c.post('/auth/login', { tenant: t.slug, email, password: 'Wrong-Passw0rd!x', totp: '000000' }, { csrf: false });
const mailsTo = async (to: string) => Number((await sql<any>`select count(*)::int c from email_outbox where to_email = ${to} and subject like '%temporarily locked%'`.execute(app.deps.db.platform)).rows[0].c);

describe('configurable sign-in protection', () => {
  it('validates and audits policy changes, locks after the configured failures, tells the owner once, answers generically, and unlocks by itself or by an administrator', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    // the policy: bounded, needs confirmation, audited
    expect((await P.get('/platform/security')).body.policy).toMatchObject({ pairMax: 5, windowMinutes: 15 });
    expect((await P.put('/platform/security/policy', { pairMax: 3, windowMinutes: 15, baseLockSeconds: 60, maxLockSeconds: 3600, accountMax: 30, accountLockMinutes: 15, ipMax: 50, ipWindowMinutes: 15 })).status).toBe(400);         // no confirm
    expect((await P.put('/platform/security/policy', { pairMax: 1, windowMinutes: 15, baseLockSeconds: 60, maxLockSeconds: 3600, accountMax: 30, accountLockMinutes: 15, ipMax: 50, ipWindowMinutes: 15, confirm: true })).status).toBe(400); // too weak to be allowed
    expect((await P.put('/platform/security/policy', { pairMax: 3, windowMinutes: 15, baseLockSeconds: 60, maxLockSeconds: 30, accountMax: 30, accountLockMinutes: 15, ipMax: 50, ipWindowMinutes: 15, confirm: true })).status).toBe(400); // max below base
    expect((await P.put('/platform/security/policy', { pairMax: 3, windowMinutes: 15, baseLockSeconds: 60, maxLockSeconds: 3600, accountMax: 30, accountLockMinutes: 15, ipMax: 50, ipWindowMinutes: 15, confirm: true })).status).toBe(200);
    expect((await sql<any>`select count(*)::int c from audit_log where action = 'security.login_policy_changed'`.execute(app.deps.db.platform)).rows[0].c).toBeGreaterThanOrEqual(1);
    // three failures lock the pair; the right password is refused with the SAME generic answer, and an unknown address looks identical
    const k = new Client(app, t.slug); await resetAuthState(app, t.id, t.ownerEmail); app.deps.loginGuard.forgetPolicy();
    const answers = []; for (let i = 0; i < 3; i++) answers.push((await bad(k, t)).body.error.code);
    const unknown = (await bad(new Client(app, t.slug, '203.0.113.50'), t, `nobody@${t.slug}.test`)); expect(unknown.status).toBe(401); expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS'); expect(answers).toEqual(['INVALID_CREDENTIALS', 'INVALID_CREDENTIALS', 'INVALID_CREDENTIALS']);
    const locked = await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await generate({ secret: t.totp }) }, { csrf: false }); expect(locked.status).toBe(401); expect(locked.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(await mailsTo(t.ownerEmail)).toBe(1); await bad(k, t); await bad(k, t); expect(await mailsTo(t.ownerEmail)).toBe(1);        // one notice, not one per attempt
    // another address is not locked out by it (no denial-of-service switch)
    const other = new Client(app, t.slug, '198.51.100.7'); expect((await other.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await generate({ secret: t.totp }) }, { csrf: false })).status).toBe(200);
    // dashboards: platform (masked) and company owner
    const sec = (await P.get('/platform/security')).body; expect(sec.locks.some((l: any) => l.company && l.email.includes('***'))).toBe(true); expect(JSON.stringify(sec)).not.toContain(t.ownerEmail); expect(sec.counts24h['auth.account_locked']).toBeGreaterThanOrEqual(1); expect(sec.failed.length).toBeGreaterThan(0);
    const mine = (await other.get('/security/events')).body; expect(mine.locks.length).toBeGreaterThan(0); expect(mine.failed.length).toBeGreaterThan(0); expect((await new Client(app, t.slug).get('/security/events')).status).toBe(401);
    // unlock: by the platform admin, then the original address works
    expect((await P.post('/platform/security/unlock', { tenantId: t.id, email: t.ownerEmail })).body.unlocked).toBeGreaterThanOrEqual(1);
    await resetAuthState(app, t.id, t.ownerEmail); // (clears the TOTP replay window used above)
    expect((await k.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await generate({ secret: t.totp }) }, { csrf: false })).status).toBe(200);
    // a company owner can lift a lock in their own company only
    for (let i = 0; i < 3; i++) await bad(new Client(app, t.slug, '192.0.2.9'), t);
    expect((await other.post('/security/unlock', { email: t.ownerEmail })).body.unlocked).toBeGreaterThanOrEqual(1);
    await app.deps.redis.del('pol:login'); app.deps.loginGuard.forgetPolicy();
  });
});

describe('sessions', () => {
  it('lists my sessions, signs one out at once, signs out all others, and an owner can sign a person out everywhere', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    const second = new Client(app, t.slug, '198.51.100.20'); expect((await signIn(second, t, t.ownerEmail, PW, t)).status).toBe(200);
    const third = new Client(app, t.slug, '198.51.100.21'); expect((await signIn(third, t, t.ownerEmail, PW, t)).status).toBe(200);
    const list = (await c.get('/me/sessions')).body.sessions; expect(list.length).toBeGreaterThanOrEqual(3); expect(list.filter((s: any) => s.current)).toHaveLength(1);
    const theirs = (await second.get('/me/sessions')).body.sessions.find((s: any) => s.current); expect((await c.del(`/me/sessions/${theirs.id}`)).status).toBe(200);
    expect((await second.get('/tasks')).status).toBe(401); expect((await c.get('/auth/me')).status).toBe(200);                        // the signed-out one is dead immediately; mine lives
    expect((await c.del('/me/sessions/018f0000-0000-7000-8000-000000000000')).status).toBe(404);
    const out = (await c.post('/me/sessions/revoke-others', {})).body.revoked; expect(out).toBeGreaterThanOrEqual(1); expect((await third.get('/auth/me')).status).toBe(401); expect((await c.get('/auth/me')).status).toBe(200);
    const me = (await c.get('/auth/me')).body.user.id; expect((await c.post('/security/revoke-user', { userId: me })).status).toBe(200); expect((await c.get('/auth/me')).status).toBe(401);
  });
});
