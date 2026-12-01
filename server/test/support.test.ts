import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, activate, makePlan, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const enter = async (t: { slug: string; id: string }, reason = 'ticket 42') => {
  const r = await P.post(`/platform/tenants/${t.id}/support-session`, { reason }); if (r.status !== 200) return { r, s: null as any };
  const url = new URL(r.body.url); const s = new Client(app, t.slug); return { r, s, link: url.pathname + url.search, res: await s.get(url.pathname + url.search) };
};

describe('developer support access', () => {
  it('needs the owner grant; read-only blocks writes; the grant is the kill switch; sensitive areas stay closed', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    expect((await P.post(`/platform/tenants/${t.id}/support-session`, { reason: 'no grant yet' })).status).toBe(409);
    expect((await c.post('/support/grants', { hours: 2, mode: 'READ' })).status).toBe(400); // only fixed windows
    const g = (await c.post('/support/grants', { hours: 1, mode: 'READ' })).body; expect(g.mode).toBe('READ');
    const { s, link, res } = await enter(t); expect(res!.status).toBe(302);
    const me = (await s.get('/auth/me')).body; expect(me.support).toMatchObject({ mode: 'READ' });
    expect((await s.get('/lists')).status).toBe(200);
    const w = await s.put('/lists/project_phase', { items: [{ label: 'Hack' }] }); expect(w.status).toBe(403); expect(w.body.error.code).toBe('SUPPORT_READ_ONLY');
    expect((await s.post('/support/grants', { hours: 72, mode: 'EDIT' })).status).toBe(403);   // cannot widen its own access
    expect((await s.post('/auth/recovery-codes/regenerate', { password: 'x', code: '000000' })).status).toBe(403); // no sign-in / 2FA changes
    expect((await s.get(link!)).status).toBe(410);                                              // the link works once
    await c.post(`/support/grants/${g.id}/revoke`); const dead = await s.get('/auth/me'); expect(dead.status).toBe(401); expect(dead.body.error.code).toBe('SUPPORT_ENDED');
    expect((await P.post(`/platform/tenants/${t.id}/support-session`, { reason: 'after revoke' })).status).toBe(409);
  });

  it('an edit session can change data, every change is audited under the developer, and the owner sees it', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    await c.post('/support/grants', { hours: 4, mode: 'EDIT' });
    const { s, res } = await enter(t); expect(res!.status).toBe(302);
    expect((await s.put('/lists/project_phase', { items: [{ label: 'Support phase' }] })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300)); // onResponse audit is written right after the reply
    const seen = (await c.get('/support/grants')).body; const acts = seen.activity.map((e: any) => e.action);
    expect(acts).toEqual(expect.arrayContaining(['support.granted', 'support.session_started', 'support.action']));
    expect(seen.activity.find((e: any) => e.action === 'support.action').actor).toBe('PLATFORM_ADMIN');
    expect((await c.get('/lists')).body.lists.project_phase[0].label).toBe('Support phase');
    const emp = (await new Client(app, t.slug).get('/support/grants')); expect(emp.status).toBe(401); // not signed in
  });
});
