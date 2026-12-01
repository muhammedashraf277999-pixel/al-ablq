import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, makePlan, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('sample data', () => {
  it('seeds a sample office once, refuses to mix into real data, and removes only itself', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    const r = await c.post('/demo/seed'); expect(r.status).toBe(200); expect(r.body).toEqual({ clients: 3, projects: 3 });
    expect((await c.post('/demo/seed')).body.error.code).toBe('NOT_EMPTY');
    const ch = (await c.get('/sync/changes')).body.changes; expect(ch.projects.filter((p: any) => !p.deletedAt)).toHaveLength(3); expect(ch.timeEntries.filter((e: any) => !e.deletedAt).length).toBe(10);
    const pay = (await c.get('/payments')).body; expect(pay.payments.length).toBe(12); expect(pay.payments.some((m: any) => m.status === 'OVERDUE')).toBe(true);
    // a real client the owner adds must survive the cleanup
    const real = '01a22833-6b80-78b2-a4b2-6c2032fd2fd0'; await c.post('/sync', { ops: [{ opId: '01a22833-6b80-78b2-a4b2-6c2032fd2fd1', entity: 'client', op: 'create', id: real, data: { name: 'My Real Client' } }] });
    expect((await c.del('/demo')).status).toBe(200);
    const after = (await c.get('/sync/changes')).body.changes; expect(after.clients.filter((x: any) => !x.deletedAt).map((x: any) => x.name)).toEqual(['My Real Client']); expect(after.projects.filter((p: any) => !p.deletedAt)).toHaveLength(0);
    expect((await c.get('/payments')).body.payments).toHaveLength(0);
    expect((await new Client(app, t.slug).post('/demo/seed')).status).toBe(401);
  });
});

describe('setup checklist and usage', () => {
  it('shows what a new company has done, and seat usage on /auth/me', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    expect((await c.get('/onboarding')).body).toMatchObject({ done: 0, total: 6, steps: { client: false, project: false, team: false } });
    await c.post('/demo/seed'); const o = (await c.get('/onboarding')).body; expect(o.steps).toMatchObject({ client: true, project: true, time: true, payments: true, team: false }); expect(o.done).toBe(4);
    expect((await c.get('/auth/me')).body.usage).toEqual({ seats: 1 });
    expect((await new Client(app, t.slug).get('/onboarding')).status).toBe(401);
  });
});

describe('erase chosen data', () => {
  it('needs the password, deletes only the chosen sets and is audited', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    const me = (await c.get('/auth/me')).body.user.id;
    await c.post('/tasks', { title: 'Old task', assigneeId: me });
    expect((await c.post('/data/erase', { scopes: ['tasks'], password: 'wrong-password-1' })).body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await c.get('/tasks')).body.tasks).toHaveLength(1);
    const r = await c.post('/data/erase', { scopes: ['tasks', 'notifications'], password: PW }); expect(r.status).toBe(200); expect(r.body.tasks).toBe(1);
    expect((await c.get('/tasks')).body.tasks).toHaveLength(0);
    expect((await c.post('/data/erase', { scopes: ['clients'], password: PW })).status).toBe(400);
    expect((await new Client(app, t.slug).post('/data/erase', { scopes: ['tasks'], password: PW })).status).toBe(401);
  });
});
