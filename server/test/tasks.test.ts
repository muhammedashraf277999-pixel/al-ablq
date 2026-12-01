import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

async function company() {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 10 })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string; const roles = (await c.get('/admin/roles')).body.roles as any[];
  const emp = async (n: string) => {
    const email = `${n.toLowerCase()}.${uniq('m')}@${t.slug}.test`; const k = new Client(app, t.slug);
    await k.post('/join/' + t.slug, { code, fullName: n + ' Person', email, password: PW }, { csrf: false });
    await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
    const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
    await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === 'Employee').id }, { headers: idem() });
    await signIn(k, t, email, PW, { totp: '' }); return { k, id };
  };
  return { t, c, emp };
}

describe('tasks and notifications', () => {
  it('a manager assigns a task, the assignee is notified, and only the right people can see or close it', async () => {
    const co = await company(); const e1 = await co.emp('Amr'); const e2 = await co.emp('Bassem');
    const made = await co.c.post('/tasks', { title: 'Prepare site report', assigneeId: e1.id, dueOn: '2030-01-01' }); expect(made.status).toBe(201);
    const n = (await e1.k.get('/notifications')).body; expect(n.unread).toBeGreaterThanOrEqual(1); expect(n.notifications[0]).toMatchObject({ kind: 'task.assigned', link: '/tasks' });
    expect((await e1.k.get('/tasks')).body.tasks).toHaveLength(1); expect((await e2.k.get('/tasks')).body.tasks).toHaveLength(0);
    expect((await e2.k.patch(`/tasks/${made.body.id}`, { status: 'DONE' })).status).toBe(404);
    expect((await e1.k.patch(`/tasks/${made.body.id}`, { status: 'DONE' })).body.status).toBe('DONE');
    expect((await co.c.get('/notifications')).body.notifications.some((x: any) => x.kind === 'task.done')).toBe(true);
    await e1.k.post('/notifications/read', {}); expect((await e1.k.get('/notifications')).body.unread).toBe(0);
  });
  it('employees cannot assign work to others; they can keep their own list', async () => {
    const co = await company(); const e1 = await co.emp('Hala'); const e2 = await co.emp('Karim');
    expect((await e1.k.post('/tasks', { title: 'Boss around', assigneeId: e2.id })).status).toBe(403);
    expect((await e1.k.post('/tasks', { title: 'My own todo' })).status).toBe(201);
    expect((await e1.k.post('/tasks', { title: 'Ghost task', assigneeId: uuidv7() })).status).toBe(403);
  });
  it('approvers hear about submitted work; authors hear about decisions; people only read their own notifications', async () => {
    const co = await company(); const e1 = await co.emp('Dina');
    const cid = uuidv7(), pid = uuidv7(), tid = uuidv7();
    const run = (c: Client, o: any) => c.post('/sync', { ops: [{ opId: uuidv7(), ...o }] });
    await run(co.c, { entity: 'client', op: 'create', id: cid, data: { name: 'Delta Developments' } });
    await run(co.c, { entity: 'project', op: 'create', id: pid, data: { clientId: cid, code: 'N-' + uniq('c').slice(-5), name: 'Tower', currency: 'EGP', budgetMinor: 1000 } });
    await run(co.c, { entity: 'project', op: 'transition', id: pid, baseVersion: 1, action: 'start' });
    const today = new Date().toISOString().slice(0, 10);
    await run(e1.k, { entity: 'time_entry', op: 'create', id: tid, data: { projectId: pid, workDate: today, minutes: 60 } });
    await run(e1.k, { entity: 'time_entry', op: 'transition', id: tid, baseVersion: 1, action: 'submit' });
    expect((await co.c.get('/notifications')).body.notifications.some((x: any) => x.kind === 'time_entry.submitted')).toBe(true);
    await run(co.c, { entity: 'time_entry', op: 'transition', id: tid, baseVersion: 2, action: 'approve' });
    expect((await e1.k.get('/notifications')).body.notifications.some((x: any) => x.kind === 'time_entry.approve')).toBe(true);
    await co.c.post('/notifications/read', {}); expect((await e1.k.get('/notifications')).body.unread).toBeGreaterThanOrEqual(1); // reading mine does not touch yours
  });
});
