import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const op = (entity: string, kind: string, id: string, extra: object = {}) => ({ opId: uuidv7(), entity, op: kind, id, ...extra });
const one = async (c: Client, o: any) => (await c.post('/sync', { ops: [o] })).body.results[0];
async function company() {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 10 })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string; const roles = (await c.get('/admin/roles')).body.roles as any[];
  const emp = async (n: string, role = 'Employee') => {
    const email = `${n.toLowerCase()}.${uniq('m')}@${t.slug}.test`; const k = new Client(app, t.slug);
    await k.post('/join/' + t.slug, { code, fullName: n + ' Person', email, password: PW }, { csrf: false });
    await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
    const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
    await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === role).id }, { headers: idem() });
    await signIn(k, t, email, PW, { totp: '' }); return { k, id };
  };
  const clientId = uuidv7(); await one(c, op('client', 'create', clientId, { data: { name: 'Delta Developments' } }));
  const project = async (code: string, extra: object = {}) => { const id = uuidv7(); const r = await one(c, op('project', 'create', id, { data: { clientId, code, name: 'Tower ' + code, currency: 'EGP', budgetMinor: 500_000, contractMinor: 1_000_000, ...extra } })); expect(r.status).toBe('APPLIED'); return { id, r }; };
  return { t, c, emp, project, roles };
}

describe('richer projects', () => {
  it('stores contract value, phase, specialty, type, manager and progress; hides money from staff; rejects an unknown manager', async () => {
    const co = await company(); const e = await co.emp('Mina');
    const p = await co.project('OFF-1', { phase: 'site', specialty: 'mep', projectType: 'villa', managerId: e.id, progressPct: 35 });
    expect(p.r.record).toMatchObject({ contractMinor: 1_000_000, phase: 'site', specialty: 'mep', projectType: 'villa', managerId: e.id, progressPct: 35 });
    const upd = await one(co.c, op('project', 'update', p.id, { baseVersion: 1, data: { progressPct: 60, phase: 'handover' } })); expect(upd.record).toMatchObject({ progressPct: 60, phase: 'handover' });
    expect((await one(co.c, op('project', 'update', p.id, { baseVersion: 2, data: { managerId: uuidv7() } }))).error.code).toBe('UNKNOWN_MANAGER');
    expect((await one(co.c, op('project', 'update', p.id, { baseVersion: 2, data: { progressPct: 101 } }))).error.code).toBe('VALIDATION');
    const seen = (await e.k.get('/sync/changes')).body.changes.projects.find((x: any) => x.id === p.id); expect(seen).toMatchObject({ progressPct: 60, contractMinor: null, budgetMinor: null }); // staff see progress, never the money
  });
});

describe('editable lists', () => {
  it('serves defaults, keeps ids when renaming, blocks removing items in use, and is editable only by settings editors', async () => {
    const co = await company(); const e = await co.emp('Sara');
    const l = (await co.c.get('/lists')).body.lists; expect(l.project_phase.map((i: any) => i.id)).toContain('tender'); expect((await e.k.get('/lists')).status).toBe(200);
    await co.project('LST-1', { phase: 'tender' });
    const renamed = l.project_phase.map((i: any) => (i.id === 'tender' ? { ...i, label: 'عطاء' } : i));
    const r1 = await co.c.put('/lists/project_phase', { items: renamed }); expect(r1.status).toBe(200); expect(r1.body.items.find((i: any) => i.id === 'tender').label).toBe('عطاء');
    expect((await co.c.put('/lists/project_phase', { items: renamed.filter((i: any) => i.id !== 'tender') })).body.error.code).toBe('ITEM_IN_USE');
    expect((await co.c.put('/lists/project_phase', { items: [...renamed, { label: 'مرحلة جديدة' }] })).body.items.length).toBe(renamed.length + 1);
    expect((await co.c.put('/lists/project_phase', { items: [{ label: 'A' }, { label: 'a' }] })).body.error.code).toBe('DUPLICATE_ITEM');
    expect((await e.k.put('/lists/project_phase', { items: [{ label: 'X' }] })).status).toBe(403);
    expect((await co.c.put('/lists/nonsense', { items: [{ label: 'X' }] })).status).toBe(400);
    expect((await co.c.put('/lists/staff_title', { items: [{ label: 'Draftsman' }] })).status).toBe(200); // lists not stored by id can shrink freely
    expect((await co.c.post('/lists/project_phase/reset', {})).status).toBe(200); expect((await co.c.get('/lists')).body.lists.project_phase.find((i: any) => i.id === 'tender').label).toBe('المناقصة');
    const other = await company(); expect((await other.c.get('/lists')).body.lists.project_phase.find((i: any) => i.id === 'tender').label).toBe('المناقصة'); // per company
  });
});

describe('contract payment schedule', () => {
  it('derives overdue / due soon / scheduled, collects, undoes, protects collected money, and stays inside the company', async () => {
    const co = await company(); const p = await co.project('PAY-1'); const e = await co.emp('Hoda');
    expect((await e.k.get('/payments')).status).toBe(403);
    const made = await co.c.post('/payments/schedule', { projectId: p.id, installments: [{ title: 'Advance', amountMinor: 300_000, dueOn: day(-9) }, { title: 'Design', amountMinor: 200_000, dueOn: day(3) }, { title: 'Handover', amountMinor: 500_000, dueOn: day(40) }] }); expect(made.status).toBe(201);
    const list = (await co.c.get('/payments')).body; expect(list.payments.map((x: any) => x.status)).toEqual(['OVERDUE', 'DUE_SOON', 'SCHEDULED']); expect(list.payments.map((x: any) => x.seq)).toEqual([1, 2, 3]);
    expect(list.totals.EGP).toMatchObject({ total: 1_000_000, overdue: 300_000, dueSoon: 200_000, scheduled: 500_000, collected: 0 });
    const [a, b] = list.payments;
    expect((await co.c.post(`/payments/${a.id}/collect`, { collectedOn: day(0), method: 'BANK', reference: 'TRX-1' })).status).toBe(200);
    expect((await co.c.post(`/payments/${a.id}/collect`, { collectedOn: day(0), method: 'BANK' })).body.error.code).toBe('NOT_COLLECTABLE');
    expect((await co.c.patch(`/payments/${a.id}`, { amountMinor: 1 })).body.error.code).toBe('ALREADY_COLLECTED'); expect((await co.c.del(`/payments/${a.id}`)).body.error.code).toBe('NOT_DELETABLE');
    expect((await co.c.get('/payments?status=COLLECTED')).body.payments).toHaveLength(1); expect((await co.c.get('/payments?status=OPEN')).body.payments).toHaveLength(2);
    expect((await co.c.post(`/payments/${a.id}/undo`)).status).toBe(200); expect((await co.c.post(`/payments/${a.id}/undo`)).body.error.code).toBe('NOT_COLLECTED'); expect((await co.c.get('/payments')).body.payments[0].status).toBe('OVERDUE');
    expect((await co.c.patch(`/payments/${b.id}`, { dueOn: day(20), title: 'Design phase' })).status).toBe(200); expect((await co.c.del(`/payments/${b.id}`)).status).toBe(200);
    expect((await co.c.post('/payments', { projectId: uuidv7(), title: 'Ghost', amountMinor: 5, dueOn: day(1) })).body.error.code).toBe('UNKNOWN_PROJECT');
    expect((await co.c.post('/payments', { projectId: p.id, title: 'Bad', amountMinor: 0, dueOn: day(1) })).status).toBe(400);
    const other = await company(); expect((await other.c.get('/payments')).body.payments).toHaveLength(0); expect((await other.c.post(`/payments/${a.id}/collect`, { collectedOn: day(0), method: 'CASH' })).status).toBe(409);
    expect(JSON.stringify((await co.c.get('/admin/audit')).body)).toContain('payment.collected');
  });
});

describe('dashboard and team workload', () => {
  it('shows each person only what their permissions allow, with real numbers', async () => {
    const co = await company(); const e = await co.emp('Karim'); const p = await co.project('DSH-1', { specialty: 'structural' });
    await one(co.c, op('project', 'transition', p.id, { baseVersion: 1, action: 'start' }));
    await co.c.post('/payments/schedule', { projectId: p.id, installments: [{ title: 'Advance', amountMinor: 400_000, dueOn: day(-3) }, { title: 'Next', amountMinor: 600_000, dueOn: day(10) }] });
    const first = (await co.c.get('/payments')).body.payments[0]; await co.c.post(`/payments/${first.id}/collect`, { collectedOn: day(0), method: 'CASH' });
    await co.c.post('/finance/entries', { kind: 'EXPENSE', category: 'Rent', amountMinor: 50_000, currency: 'EGP', date: day(0) });
    await co.c.post('/tasks', { title: 'Review drawings', assigneeId: e.id, dueOn: day(-1) });
    await one(e.k, op('time_entry', 'create', uuidv7(), { data: { projectId: p.id, workDate: day(0), minutes: 480 } }));
    const o = (await co.c.get('/dashboard')).body; const egp = o.payments.currencies.EGP;
    expect(egp).toMatchObject({ contract: 1_000_000, collected: 400_000, receivable: 600_000, overdue: { count: 0, sum: 0 } }); expect(egp.series).toHaveLength(6); expect(egp.series[5]).toMatchObject({ revenueMinor: 400_000, expensesMinor: 50_000 });
    expect(o.projects).toMatchObject({ active: 1 }); expect(o.projects.bySpecialty[0]).toMatchObject({ key: 'structural', contractMinor: 1_000_000 }); expect(o.team.members).toBe(1); expect(o.week).toHaveLength(7);
    const mine = (await e.k.get('/dashboard')).body; expect(mine.tasks).toEqual([expect.objectContaining({ title: 'Review drawings', overdue: true })]); expect(mine.payments).toBeUndefined(); expect(mine.week[6].minutes).toBe(480);
    await e.k.patch(`/tasks/${mine.tasks[0].id}`, { status: 'DONE' }); expect((await e.k.get('/dashboard')).body.tasks).toEqual([expect.objectContaining({ title: 'Review drawings', done: true, overdue: false })]);
    const wl = (await co.c.get('/team/workload')).body.members; expect(wl).toHaveLength(1); expect(wl[0]).toMatchObject({ id: e.id, projects: 1, utilizationPct: 5 }); // 8h of a 160h month
    expect((await e.k.get('/team/workload')).status).toBe(200); // staff can see the team they work with
  });
});
