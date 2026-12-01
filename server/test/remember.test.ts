import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { generate } from 'otplib';
import { Client, PW, activate, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('remember this device', () => {
  it('skips the 6-digit code only on the remembered browser, rotates the token, lasts 30 days, and can be forgotten', async () => {
    const { t } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    const login = async (c: Client, extra: object = {}) => { await resetAuthState(app, t.id, t.ownerEmail); return c.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, ...extra }, { csrf: false }); };
    const plain = new Client(app, t.slug); expect((await login(plain, { totp: await generate({ secret: t.totp }) })).status).toBe(200); expect(plain.jar.has('__Host-td')).toBe(false); // not asked to remember
    const a = new Client(app, t.slug); expect((await login(a, { totp: await generate({ secret: t.totp }), remember: true })).status).toBe(200);
    const td1 = a.jar.get('__Host-td'); expect(td1).toBeTruthy();
    const days = await app.deps.db.withTenant(t.id, async ({ trx }) => (await sql<any>`select extract(day from expires_at - now())::int d, remember from refresh_tokens order by created_at desc limit 1`.execute(trx)).rows[0]); expect(days.remember).toBe(true); expect(days.d).toBeGreaterThanOrEqual(29);
    // same browser (cookie), password only: allowed, and the token is replaced
    const b = new Client(app, t.slug); b.jar.set('__Host-td', td1!); expect((await login(b)).status).toBe(200); const td2 = b.jar.get('__Host-td'); expect(td2).toBeTruthy(); expect(td2).not.toBe(td1);
    // another browser without the cookie, or replaying the rotated-away token, still needs the code
    expect((await login(new Client(app, t.slug))).body.error.code).toBe('TOTP_REQUIRED');
    const old = new Client(app, t.slug); old.jar.set('__Host-td', td1!); expect((await login(old)).body.error.code).toBe('TOTP_REQUIRED');
    // a wrong code is never rescued by the cookie
    const w = new Client(app, t.slug); w.jar.set('__Host-td', td2!); expect((await login(w, { totp: '000000' })).status).toBe(401);
    // forget: every remembered browser must use the code again
    const s = new Client(app, t.slug); s.jar.set('__Host-td', td2!); expect((await login(s)).status).toBe(200); expect((await s.post('/auth/trusted-devices/revoke')).status).toBe(200);
    const after = new Client(app, t.slug); after.jar.set('__Host-td', s.jar.get('__Host-td') ?? td2!); expect((await login(after)).body.error.code).toBe('TOTP_REQUIRED');
  });
});

describe('the Android app is asked for the 6-digit code once', () => {
  it('returns a device token after the first code, accepts it instead of the code, rotates it, and refuses a stale or foreign one', async () => {
    const { t } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    const login = async (extra: object = {}) => { await resetAuthState(app, t.id, t.ownerEmail); return new Client(app, t.slug).post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, client: 'mobile', deviceName: 'Test phone', ...extra }, { csrf: false }); };
    expect((await login()).body.error.code).toBe('TOTP_REQUIRED');
    const first = await login({ totp: await generate({ secret: t.totp }) }); expect(first.status).toBe(200); const d1 = first.body.deviceToken; expect(d1).toBeTruthy();
    const second = await login({ deviceToken: d1 }); expect(second.status).toBe(200); expect(second.body.accessToken).toBeTruthy(); const d2 = second.body.deviceToken; expect(d2).toBeTruthy(); expect(d2).not.toBe(d1);
    expect((await login({ deviceToken: d1 })).body.error.code).toBe('TOTP_REQUIRED');                       // the rotated-away token is dead
    expect((await login({ deviceToken: 'x'.repeat(43) })).body.error.code).toBe('TOTP_REQUIRED');           // a made-up one too
    expect((await login({ deviceToken: d2, totp: '000000' })).status).toBe(401);                            // a wrong code is never rescued by the token
  });
});
