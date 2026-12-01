import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const CAIRO = { lat: 30.0444, lng: 31.2357 };
const at = (p: { lat: number; lng: number }, accuracyM = 15) => ({ location: { ...p, accuracyM } });

async function company() {
  const { t, c } = await newTenant(app, own);
  await activate(P, t.id, (await makePlan(P, { maxUsers: 10 })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string;
  const roles = (await c.get('/admin/roles')).body.roles as any[];
  const site = (await c.post('/admin/attendance/sites', { name: 'HQ', ...CAIRO, radiusM: 100 })).body.id as string;
  const email = `emp.${uniq('m')}@${t.slug}.test`; const k = new Client(app, t.slug);
  await k.post('/join/' + t.slug, { code, fullName: 'Eman Employee', email, password: PW }, { csrf: false });
  await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
  const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
  await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === 'Employee').id }, { headers: idem() });
  await signIn(k, t, email, PW, { totp: '' });
  return { t, c, k, id, site };
}

describe('attendance', () => {
  it('needs a work profile; office staff must be inside the work area with a decent GPS fix', async () => {
    const o = await company();
    expect((await o.k.post('/attendance/clock-in', {})).status).toBe(409); // no profile yet
    expect((await o.c.put(`/admin/attendance/profiles/${o.id}`, { mode: 'OFFICE', siteIds: [] })).status).toBe(400);
    expect((await o.c.put(`/admin/attendance/profiles/${o.id}`, { mode: 'OFFICE', siteIds: [o.site] })).status).toBe(200);
    expect((await o.k.post('/attendance/clock-in', {})).body.error.code).toBe('LOCATION_REQUIRED');
    expect((await o.k.post('/attendance/clock-in', at(CAIRO, 500))).body.error.code).toBe('LOW_ACCURACY');
    expect((await o.k.post('/attendance/clock-in', at({ lat: 30.06, lng: 31.25 }))).body.error.code).toBe('OUTSIDE_WORK_AREA');
    expect((await o.k.post('/attendance/clock-in', { ...at(CAIRO), clockInAt: '2020-01-01T00:00:00Z' })).status).toBe(400); // clients cannot choose the time
    const ok = await o.k.post('/attendance/clock-in', at({ lat: 30.0448, lng: 31.2359 })); expect(ok.status).toBe(201);
    expect(Math.abs(Date.now() - new Date(ok.body.clockInAt).getTime())).toBeLessThan(10_000);
    expect((await o.k.post('/attendance/clock-in', at(CAIRO))).status).toBe(409);
  });
  it('two simultaneous taps create one shift', async () => {
    const o = await company(); await o.c.put(`/admin/attendance/profiles/${o.id}`, { mode: 'OFFICE', siteIds: [o.site] });
    const r = await Promise.all([1, 2, 3].map(() => o.k.post('/attendance/clock-in', at(CAIRO))));
    expect(r.map((x) => x.status).sort()).toEqual([201, 409, 409]);
  });
  it('clocking out away from the site is allowed but flagged; closed records cannot be edited, even by SQL', async () => {
    const o = await company(); await o.c.put(`/admin/attendance/profiles/${o.id}`, { mode: 'OFFICE', siteIds: [o.site] });
    expect((await o.k.post('/attendance/clock-out', at(CAIRO))).status).toBe(409);
    await o.k.post('/attendance/clock-in', at(CAIRO));
    const out = await o.k.post('/attendance/clock-out', at({ lat: 30.2, lng: 31.4 })); expect(out.status).toBe(200);
    expect(out.body.flags).toContain('OUT_OF_AREA'); expect(out.body.minutes).toBeGreaterThanOrEqual(0);
    await expect(app.deps.db.withTenant(o.t.id, ({ trx }) => sql`update attendance_records set clock_in_at = clock_in_at - interval '3 hours' where id = ${out.body.id}`.execute(trx))).rejects.toThrow(/immutable/);
  });
  it('flags an impossible jump between two punches', async () => {
    const o = await company(); await o.c.put(`/admin/attendance/profiles/${o.id}`, { mode: 'REMOTE', siteIds: [] });
    await o.k.post('/attendance/clock-in', at(CAIRO)); await o.k.post('/attendance/clock-out', at(CAIRO));
    const tokyo = await o.k.post('/attendance/clock-in', at({ lat: 35.68, lng: 139.69 }));
    expect(tokyo.status).toBe(201); expect(tokyo.body.flags).toContain('IMPOSSIBLE_TRAVEL');
  });
  it('remote staff may punch without a location', async () => {
    const o = await company(); await o.c.put(`/admin/attendance/profiles/${o.id}`, { mode: 'REMOTE', siteIds: [] });
    expect((await o.k.post('/attendance/clock-in', {})).status).toBe(201);
  });
  it('employees see only their own records; managers see everyone', async () => {
    const o = await company(); await o.c.put(`/admin/attendance/profiles/${o.id}`, { mode: 'REMOTE', siteIds: [] });
    await o.k.post('/attendance/clock-in', {});
    expect((await o.k.get('/attendance')).body.records).toHaveLength(1);
    expect((await o.k.get(`/attendance?userId=${uuidOf(o.t.id)}`)).status).toBe(403);
    expect((await o.k.get('/admin/attendance/config')).status).toBe(403);
    expect((await o.k.post('/admin/attendance/sites', { name: 'Evil', ...CAIRO, radiusM: 5000 })).status).toBe(403);
    expect((await o.c.get('/attendance')).body.records.length).toBeGreaterThanOrEqual(1);
  });
  it('another company can neither see the sites nor assign them', async () => {
    const a = await company(); const b = await company();
    expect((await b.c.put(`/admin/attendance/profiles/${b.id}`, { mode: 'OFFICE', siteIds: [a.site] })).body.error.code).toBe('UNKNOWN_SITE');
    expect((await b.c.put(`/admin/attendance/profiles/${a.id}`, { mode: 'REMOTE', siteIds: [] })).status).toBe(404);
    expect((await b.c.get('/admin/attendance/config')).body.sites.map((s: any) => s.id)).not.toContain(a.site);
  });
});
const uuidOf = (_: string) => '00000000-0000-7000-8000-000000000001';
