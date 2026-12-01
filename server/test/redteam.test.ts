// Self red-team of the newest surfaces: another company, and a plain employee, try to read or change what is not theirs.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generate } from 'otplib';
import { Client, PW, resetAuthState, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

async function company() {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string; const roles = (await c.get('/admin/roles')).body.roles as any[];
  const email = `emp.${uniq('m')}@${t.slug}.test`; const k = new Client(app, t.slug);
  await k.post('/join/' + t.slug, { code, fullName: 'Eve Employee', email, password: PW }, { csrf: false });
  await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
  const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
  await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === 'Employee').id }, { headers: idem() });
  await signIn(k, t, email, PW, { totp: '' });
  return { t, c, k };
}

describe('red team: another company', () => {
  it('cannot read, change or hijack company A\'s quotes, statements, payments, finance entries, support grants or push tokens', async () => {
    const A = await company(); const B = await newTenant(app, own); await activate(P, B.t.id, (await makePlan(P, { maxUsers: 5 })).id);
    await A.c.post('/demo/seed'); const ch = (await A.c.get('/sync/changes')).body.changes; const clientId = ch.clients[0].id; const projectId = ch.projects[0].id;
    const q = (await A.c.post('/quotes', { clientId, currency: 'EGP', taxBp: 0, lines: [{ description: 'Secret scope', qty: 1, unitMinor: 100_000 }] })).body;
    const g = (await A.c.post('/support/grants', { hours: 1, mode: 'READ' })).body;
    const tok = 'tok-' + 'a'.repeat(40); await A.c.post('/me/push-token', { token: tok });
    const pay = (await A.c.get('/payments')).body.payments[0];
    const b = B.c;
    for (const r of [await b.get(`/quotes/${q.id}`), await b.patch(`/quotes/${q.id}`, { notes: 'x' }), await b.post(`/quotes/${q.id}/status`, { status: 'SENT' }), await b.del(`/quotes/${q.id}`), await b.post(`/quotes/${q.id}/convert`, { code: 'HACK-1' })]) expect([404, 409]).toContain(r.status);
    expect((await b.get(`/billing/statement?clientId=${clientId}`)).status).toBe(404);
    expect((await b.get('/quotes')).body.quotes).toHaveLength(0);
    expect((await b.post(`/support/grants/${g.id}/revoke`)).status).toBe(404); expect((await A.c.get('/support/grants')).body.grants[0].active).toBe(true);
    expect((await b.post('/me/push-token', { token: tok })).status).toBe(409); await b.del('/me/push-token', { body: { token: tok } } as any);
    const left = await app.deps.db.withTenant(A.t.id, async ({ trx }) => (await trx.selectFrom('push_tokens' as any).select('token' as any).execute()).map((r: any) => r.token)); expect(left).toEqual([tok]);
    expect([404, 403]).toContain((await b.patch(`/payments/${pay.id}`, { title: 'pwned' })).status); expect([404, 403, 409]).toContain((await b.del(`/payments/${pay.id}`)).status); // 409 is the same answer a missing id gets: nothing about A is revealed
    expect([404, 403, 409]).toContain((await b.post(`/payments/${pay.id}/collect`, { collectedOn: '2026-01-01', method: 'CASH' })).status);
    const upd = await b.post('/sync', { ops: [{ opId: uuidv7(), entity: 'project', op: 'update', id: projectId, baseVersion: 1, data: { name: 'pwned' } }] }); expect(upd.body.results[0].status).not.toBe('APPLIED');
    const cr = await b.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: clientId, data: { name: 'steal' } }] }); expect(cr.body.results[0].status).not.toBe('APPLIED');
    expect((await A.c.get('/sync/changes')).body.changes.projects.find((p: any) => p.id === projectId).name).not.toBe('pwned');
    // a session of company A presented for company B's host is refused
    expect((await A.c.get('/lists', { tenant: B.t.slug })).status).toBe(403);
  });
});

describe('red team: an employee', () => {
  it('cannot use owner / finance / platform features', async () => {
    const { t, c, k } = await company(); const clientId = uuidv7(); await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: clientId, data: { name: 'Staff Target' } }] });
    const q = (await c.post('/quotes', { clientId, currency: 'EGP', taxBp: 0, lines: [{ description: 'x', qty: 1, unitMinor: 100 }] })).body;
    for (const r of [await k.post('/demo/seed'), await k.del('/demo'), await k.get('/onboarding'), await k.get('/support/grants'), await k.post('/support/grants', { hours: 1, mode: 'EDIT' }), await k.get('/admin/nodes'), await k.post('/admin/nodes/enrollment-codes'),
      await k.get('/quotes'), await k.get(`/quotes/${q.id}`), await k.post('/quotes', { clientId, currency: 'EGP', lines: [{ description: 'x', qty: 1, unitMinor: 1 }] }), await k.get(`/billing/statement?clientId=${clientId}`),
      await k.get('/finance/summary?from=2026-01-01&to=2026-01-31'), await k.get('/finance/receivables'), await k.get('/finance/forecast'), await k.get('/export/backup'), await k.post('/import/backup', {}), await k.get('/payroll/runs')])
      expect([401, 403]).toContain(r.status);
    expect((await k.post('/me/delete-account', { password: 'wrong-wrong-1' })).status).toBe(401);
    expect((await new Client(app, t.slug).get('/platform/plans')).status).toBeGreaterThanOrEqual(401); // the operator console is not part of the company API
    expect((await k.post('/platform/settings', {})).status).toBeGreaterThanOrEqual(401);
  });
});

describe('red team: switching companies', () => {
  it('an account without 2FA can be linked but never used to reach a 2FA-protected account', async () => {
    const A = await company(); const B = await newTenant(app, own); await activate(P, B.t.id, (await makePlan(P, { maxUsers: 5 })).id);
    await resetAuthState(app); const link = await A.k.post('/me/companies/link', { tenant: B.t.slug, email: B.t.ownerEmail, password: PW, totp: await generate({ secret: B.t.totp }) }); expect(link.status).toBe(200);
    const sw = await A.k.post('/me/companies/switch', { tenantId: B.t.id }); expect(sw.status).toBe(403); expect(sw.body.error.code).toBe('SWITCH_NEEDS_2FA');
    expect((await A.k.get('/auth/me')).body.user.email).toContain('emp.'); // still the employee session
  });
});
