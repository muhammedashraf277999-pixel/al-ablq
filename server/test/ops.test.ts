import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, makePlan, makePlatformAdmin, newTenant, owner, start, resetAuthState } from './helpers.js';
import { publishSnapshot } from '../src/ops.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('Operations Center (real measurements only)', () => {
  it('reports what the servers measured and what the database holds, to platform admins only', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    for (let i = 0; i < 6; i++) await c.get('/tasks');
    for (let i = 0; i < 3; i++) { await resetAuthState(app, t.id, t.ownerEmail); await new Client(app, t.slug).post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: 'wrong-' + PW, totp: '000000' }, { csrf: false }); }
    await publishSnapshot(app.deps);
    const ops = (await P.get('/platform/ops')).body;
    expect(ops.instances.length).toBeGreaterThanOrEqual(1); expect(ops.instances[0]).toMatchObject({ pid: process.pid });
    expect(ops.api.requests).toBeGreaterThanOrEqual(6); expect(ops.api.p50).toBeGreaterThan(0); expect(ops.api.hist.reduce((a: number, b: number) => a + b, 0)).toBe(ops.api.requests);
    expect(ops.database.sizeBytes).toBeGreaterThan(0); expect(ops.database.connections).toBeGreaterThanOrEqual(1); expect(ops.instances[0].redisMs).toBeGreaterThanOrEqual(0);
    expect(ops.tenants.ACTIVE).toBeGreaterThanOrEqual(1); expect(ops.topTenants.some((x: any) => x.slug === t.slug && x.requests >= 6)).toBe(true);
    expect(ops.security.last24h['auth.login_failed']).toBeGreaterThanOrEqual(3);
    expect(ops.queues.email).toHaveProperty('pending');
    // incidents are recorded by the owner and can be resolved
    const created = await P.post('/platform/incidents', { title: 'Database failover drill', severity: 'minor', note: 'practice' }); expect(created.status).toBe(201);
    expect((await P.post('/platform/incidents', { title: 'x', severity: 'minor' })).status).toBe(400); expect((await P.post('/platform/incidents', { title: 'Bad level', severity: 'apocalypse' })).status).toBe(400);
    expect((await P.get('/platform/ops')).body.incidents[0]).toMatchObject({ title: 'Database failover drill', status: 'INVESTIGATING' });
    expect((await P.post(`/platform/incidents/${created.body.id}/status`, { status: 'RESOLVED' })).status).toBe(200);
    expect((await P.get('/platform/ops')).body.incidents[0].status).toBe('RESOLVED');
    // nobody else can read it: not signed in, and not a company owner
    expect((await new Client(app).get('/platform/ops')).status).toBe(401); expect((await c.get('/platform/ops')).status).toBe(401);
    expect((await c.post('/platform/incidents', { title: 'Hacked', severity: 'info' })).status).toBe(401);
  });
  it('keeps a minute-by-minute history that only the platform owner can read', async () => {
    const { recordHistory } = await import('../src/ops.js'); await publishSnapshot(app.deps); const smp = await recordHistory(app.deps); expect(smp.t).toBeGreaterThan(0);
    const h = (await P.get('/platform/ops/history?minutes=60')).body; expect(h.samples.length).toBeGreaterThanOrEqual(1); expect(h.samples.at(-1)).toHaveProperty('rps'); expect(h.everySeconds).toBe(60);
    expect((await new Client(app).get('/platform/ops/history')).status).toBe(401);
  });
});
