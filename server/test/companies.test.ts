import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generate } from 'otplib';
import { Client, PW, activate, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const setup = async () => { const x = await newTenant(app, own); await activate(P, x.t.id, (await makePlan(P, { maxUsers: 5 })).id); return x; };
const code = async (secret: string) => { await resetAuthState(app); return generate({ secret }); };

describe('company switcher', () => {
  it('links two accounts of one person with both proofs, switches with the source 2FA code, revokes the old session, and can be unlinked', async () => {
    const A = await setup(); const B = await setup(); const C = await setup();
    expect((await A.c.get('/me/companies')).body.companies).toHaveLength(1);
    // wrong password / missing code never link
    expect((await A.c.post('/me/companies/link', { tenant: B.t.slug, email: B.t.ownerEmail, password: 'Wrong-pass-123!' })).status).toBe(401);
    expect((await A.c.post('/me/companies/link', { tenant: B.t.slug, email: B.t.ownerEmail, password: PW })).body.error.code).toBe('TOTP_REQUIRED');
    expect((await A.c.post('/me/companies/link', { tenant: B.t.slug, email: B.t.ownerEmail, password: PW, totp: '000000' })).status).toBe(401);
    expect((await A.c.get('/me/companies')).body.companies).toHaveLength(1);
    expect((await A.c.post('/me/companies/link', { tenant: A.t.slug, email: A.t.ownerEmail, password: PW, totp: await code(A.t.totp) })).body.error.code).toBe('SAME_COMPANY');
    expect((await A.c.post('/me/companies/link', { tenant: B.t.slug, email: B.t.ownerEmail, password: PW, totp: await code(B.t.totp) })).status).toBe(200);
    expect((await A.c.post('/me/companies/link', { tenant: B.t.slug, email: B.t.ownerEmail, password: PW, totp: await code(B.t.totp) })).body.error.code).toBe('ALREADY_LINKED');
    const list = (await A.c.get('/me/companies')).body.companies; expect(list.map((x: any) => x.slug).sort()).toEqual([A.t.slug, B.t.slug].sort()); expect(list.find((x: any) => x.current).slug).toBe(A.t.slug);
    // switching: the source account's own 2FA code is required; an unlinked company is refused with the same answer as a non-existent one
    expect((await A.c.post('/me/companies/switch', { tenantId: B.t.id })).body.error.code).toBe('TOTP_REQUIRED');
    expect((await A.c.post('/me/companies/switch', { tenantId: C.t.id, totp: await code(A.t.totp) })).status).toBe(403);
    const oldCookies = new Map(A.c.jar);
    const sw = await A.c.post('/me/companies/switch', { tenantId: B.t.id, totp: await code(A.t.totp) }); expect(sw.status).toBe(200); expect(sw.body.company).toBe(B.t.slug); A.c.tenant = B.t.slug; // tests pick the company by header; browsers by the session
    const me = (await A.c.get('/auth/me')).body; expect(me.user.email).toBe(B.t.ownerEmail);
    const stale = new Client(app, A.t.slug); for (const [k, v] of oldCookies) stale.jar.set(k, v); expect((await stale.get('/auth/me')).status).toBe(401); // the old session is dead
    // switching back inside the 10-minute window needs no second code
    expect((await A.c.post('/me/companies/switch', { tenantId: A.t.id })).status).toBe(200); A.c.tenant = A.t.slug; expect((await A.c.get('/auth/me')).body.user.email).toBe(A.t.ownerEmail);
    // a company outside the identity can neither be linked into nor switched to by C
    expect((await C.c.post('/me/companies/switch', { tenantId: A.t.id, totp: await code(C.t.totp) })).status).toBe(403);
    expect((await A.c.del(`/me/companies/${B.t.id}`)).status).toBe(200); expect((await A.c.post('/me/companies/switch', { tenantId: B.t.id })).status).toBe(403); expect((await A.c.get('/me/companies')).body.companies).toHaveLength(1);
  });
});
