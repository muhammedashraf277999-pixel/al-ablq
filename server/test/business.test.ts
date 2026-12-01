import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq, URL, type Tenant } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

async function company(maxUsers = 20) {
  const { t, c } = await newTenant(app, own);
  await activate(P, t.id, (await makePlan(P, { maxUsers })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string;
  const roles = (await c.get('/admin/roles')).body.roles as any[];
  return { t, c, code, role: (n: string) => roles.find((r) => r.name === n).id as string };
}
type Co = Awaited<ReturnType<typeof company>>;
/** An approved, signed-in employee with the named default role. */
async function member(co: Co, name: string, role = 'Employee') {
  const email = `${name.toLowerCase().replace(/\W/g, '')}.${uniq('m')}@${co.t.slug}.test`;
  const k = new Client(app, co.t.slug);
  await k.post('/join/' + co.t.slug, { code: co.code, fullName: name, email, password: PW }, { csrf: false });
  await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
  const id = (await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
  const r = await co.c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: co.role(role) }, { headers: idem() });
  if (r.status !== 200) throw new Error('approve ' + JSON.stringify(r.body));
  await signIn(k, co.t, email, PW, { totp: '' });
  return { k, id, email };
}
const sync = async (c: Client, ...ops: any[]) => (await c.post('/sync', { ops })).body;
const one = async (c: Client, op: any) => { const r = await c.post('/sync', { ops: [op] }); return r.status === 200 ? r.body.results[0] : r; };
const op = (entity: string, kind: string, id: string, extra: object = {}) => ({ opId: uuidv7(), entity, op: kind, id, ...extra });
async function seed(co: Co, status: 'ACTIVE' | 'PLANNED' = 'ACTIVE', currency = 'EGP') {
  const clientId = uuidv7(), projectId = uuidv7();
  expect((await one(co.c, op('client', 'create', clientId, { data: { name: 'Delta Developments' } }))).status).toBe('APPLIED');
  expect((await one(co.c, op('project', 'create', projectId, { data: { clientId, code: 'P-' + uniq('c').slice(-6), name: 'Tower', currency, budgetMinor: 1_000_000 } }))).status).toBe('APPLIED');
  if (status === 'ACTIVE') expect((await one(co.c, op('project', 'transition', projectId, { baseVersion: 1, action: 'start' }))).status).toBe('APPLIED');
  return { clientId, projectId };
}

describe('sync: idempotency and offline replay', () => {
  it('a replayed opId applies once; the same id under a new opId returns the record without duplicating', async () => {
    const co = await company(); const id = uuidv7(); const o = op('client', 'create', id, { data: { name: 'Replay Client', phone: '+20 100 000 1111' } });
    const a = await one(co.c, o); const b = await one(co.c, o);
    expect([a.status, b.status, b.replayed]).toEqual(['APPLIED', 'APPLIED', true]);
    const again = await one(co.c, { ...o, opId: uuidv7() }); expect(again.status).toBe('APPLIED');
    const n = await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('clients').select('id').execute()); expect(n).toHaveLength(1);
    const audits = await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('audit_log').select('id').where('action', '=', 'client.create').execute()); expect(audits).toHaveLength(1);
    const raw = await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('clients').select('phone_enc').executeTakeFirstOrThrow());
    expect(raw.phone_enc).toMatch(/^v1\./); expect(raw.phone_enc).not.toContain('100 000');
  });
  it('the same opId with a different payload is refused, not silently applied', async () => {
    const co = await company(); const o = op('client', 'create', uuidv7(), { data: { name: 'Original Name' } });
    await one(co.c, o);
    const r = await one(co.c, { ...o, id: uuidv7(), data: { name: 'Tampered Name' } });
    expect(r).toMatchObject({ status: 'REJECTED', error: { code: 'IDEMPOTENCY_KEY_REUSED' } });
  });
  it('retrying a whole batch after a network drop creates nothing twice, and a bad op does not block the rest', async () => {
    const co = await company(); const { projectId } = await seed(co);
    const ops = [op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-11-20', minutes: 90 } }),
      { opId: uuidv7(), entity: 'time_entry', op: 'create', id: 'not-a-uuid', data: {} },
      op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-11-21', minutes: 60 } }),
      op('expense', 'create', uuidv7(), { data: { projectId, spentOn: '2026-11-21', amountMinor: 25000, currency: 'EGP', category: 'Travel' } })];
    const first = await sync(co.c, ...ops); const second = await sync(co.c, ...ops);
    expect(first.results.map((r: any) => r.status)).toEqual(['APPLIED', 'REJECTED', 'APPLIED', 'APPLIED']);
    expect(second.results.map((r: any) => r.status)).toEqual(['APPLIED', 'REJECTED', 'APPLIED', 'APPLIED']);
    expect(second.results.filter((r: any) => r.replayed)).toHaveLength(3);
    const t = await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('time_entries').select('id').execute()); expect(t).toHaveLength(2);
    const e = await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('expenses').select('id').execute()); expect(e).toHaveLength(1);
  });
  it('ids must be UUIDv7 (also enforced by the database)', async () => {
    const co = await company();
    expect((await one(co.c, { ...op('client', 'create', 'f47ac10b-58cc-4372-a567-0e02b2c3d479', { data: { name: 'Bad Id Co' } }) })).status).toBe('REJECTED'); // v4
    await expect(app.deps.db.withTenant(co.t.id, ({ trx }) => trx.insertInto('clients').values({ id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', tenant_id: co.t.id, name: 'Direct SQL' }).execute())).rejects.toThrow(/UUIDv7/);
  });
  it('two parallel creates of the same record produce one row', async () => {
    const co = await company(); const o = op('client', 'create', uuidv7(), { data: { name: 'Race Client' } });
    const mk = () => { const k = new Client(app, co.t.slug); k.jar = new Map(co.c.jar); return k; };
    const res = await Promise.all([one(mk(), o), one(mk(), o), one(mk(), o)]);
    expect(res.every((r: any) => r.status === 'APPLIED')).toBe(true);
    expect(await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('clients').select('id').execute())).toHaveLength(1);
  });
});

describe('sync: conflicts and validation', () => {
  it('detects a stale edit by version and returns the server record to merge', async () => {
    const co = await company(); const { projectId } = await seed(co); // project is at version 2 (created, then started)
    const a = await one(co.c, op('project', 'update', projectId, { baseVersion: 2, data: { name: 'Edited on laptop' } }));
    expect(a.status).toBe('APPLIED'); expect(a.record.version).toBe(3);
    const b = await one(co.c, op('project', 'update', projectId, { baseVersion: 2, data: { name: 'Edited on phone (offline)' } }));
    expect(b).toMatchObject({ status: 'CONFLICT', serverVersion: 3 }); expect(b.record.name).toBe('Edited on laptop');
    expect((await one(co.c, op('project', 'update', projectId, { baseVersion: 3, data: { name: 'Merged' } }))).status).toBe('APPLIED');
  });
  it('rejects mass assignment: owner, status, version, tenant and deletion flags cannot be set by the client', async () => {
    const co = await company(); const { projectId } = await seed(co);
    for (const extra of [{ userId: co.t.id }, { status: 'APPROVED' }, { version: 99 }, { tenant_id: co.t.id }, { deletedAt: null }, { createdBy: co.t.id }]) {
      const r = await one(co.c, op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-11-20', minutes: 30, ...extra } }));
      expect(r, JSON.stringify(extra)).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION' } });
    }
    expect((await one(co.c, { ...op('client', 'create', uuidv7(), { data: { name: 'Extra Op Key' } }), role: 'admin' })).error.code).toBe('VALIDATION');
  });
  it('validates money, dates and ranges', async () => {
    const co = await company(); const { projectId } = await seed(co);
    const bad = [
      op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-02-30x', minutes: 30 } }),
      op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-11-20', minutes: 0 } }),
      op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-11-20', minutes: 1441 } }),
      op('expense', 'create', uuidv7(), { data: { projectId, spentOn: '2026-11-20', amountMinor: -5, currency: 'EGP', category: 'X1' } }),
      op('expense', 'create', uuidv7(), { data: { projectId, spentOn: '2026-11-20', amountMinor: 12.5, currency: 'EGP', category: 'Fuel' } }),
      op('expense', 'create', uuidv7(), { data: { projectId, spentOn: '2026-11-20', amountMinor: 10, currency: 'USD', category: 'Fuel' } }),
    ];
    const r = await sync(co.c, ...bad);
    expect(r.results.map((x: any) => x.error?.code)).toEqual(['VALIDATION', 'VALIDATION', 'VALIDATION', 'VALIDATION', 'VALIDATION', 'CURRENCY_MISMATCH']);
  });
  it('dates round-trip as plain YYYY-MM-DD (no timezone drift) and money stays an integer', async () => {
    const co = await company(); const { projectId } = await seed(co); const id = uuidv7();
    await one(co.c, op('expense', 'create', id, { data: { projectId, spentOn: '2026-10-31', amountMinor: 123456789012, currency: 'EGP', category: 'Equipment' } }));
    const r = (await co.c.get('/sync/changes')).body.changes.expenses.find((x: any) => x.id === id);
    expect(r).toMatchObject({ spentOn: '2026-10-31', amountMinor: 123456789012 }); expect(Number.isInteger(r.amountMinor)).toBe(true);
  });
});

describe('workflow rules', () => {
  it('project lifecycle only moves along valid transitions; work needs an ACTIVE project', async () => {
    const co = await company(); const { projectId } = await seed(co, 'PLANNED');
    const t = (action: string, v: number) => one(co.c, op('project', 'transition', projectId, { baseVersion: v, action }));
    expect((await t('complete', 1)).error.code).toBe('INVALID_TRANSITION'); // PLANNED cannot jump to DONE
    expect((await one(co.c, op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-11-20', minutes: 30 } }))).error.code).toBe('PROJECT_NOT_ACTIVE');
    expect((await t('start', 1)).status).toBe('APPLIED');
    expect((await t('hold', 2)).record.status).toBe('ON_HOLD');
    expect((await t('complete', 3)).error.code).toBe('INVALID_TRANSITION');
    expect((await t('resume', 3)).record.status).toBe('ACTIVE');
    expect((await t('cancel', 4)).record.status).toBe('CANCELLED');
    expect((await t('start', 5)).error.code).toBe('INVALID_TRANSITION');
  });
  it('a project with activity cannot be deleted; project codes are unique per company', async () => {
    const co = await company(); const { clientId, projectId } = await seed(co);
    await one(co.c, op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: '2026-11-20', minutes: 30 } }));
    expect((await one(co.c, op('project', 'delete', projectId, { baseVersion: 2 }))).error.code).toBe('HAS_ACTIVITY');
    const code = (await sync(co.c, op('project', 'create', uuidv7(), { data: { clientId, code: 'DUP-1', name: 'One', currency: 'EGP' } }))).results[0];
    expect(code.status).toBe('APPLIED');
    expect((await one(co.c, op('project', 'create', uuidv7(), { data: { clientId, code: 'DUP-1', name: 'Two', currency: 'EGP' } }))).error.code).toBe('PROJECT_CODE_TAKEN');
  });
  it('timesheets: author submits, a DIFFERENT approver approves, approved work is frozen', async () => {
    const co = await company(); const { projectId } = await seed(co);
    const emp = await member(co, 'Ed Employee'); const pm = await member(co, 'Pia Manager', 'Project Manager');
    const id = uuidv7();
    expect((await one(emp.k, op('time_entry', 'create', id, { data: { projectId, workDate: '2026-11-22', minutes: 120 } }))).record.status).toBe('DRAFT');
    expect((await one(emp.k, op('time_entry', 'transition', id, { baseVersion: 1, action: 'approve' }))).error.code).toBe('PERMISSION_DENIED'); // staff cannot approve
    const sub = await one(emp.k, op('time_entry', 'transition', id, { baseVersion: 1, action: 'submit' })); expect(sub.record.status).toBe('SUBMITTED');
    expect((await one(emp.k, op('time_entry', 'update', id, { baseVersion: 2, data: { minutes: 999 } }))).error.code).toBe('RECORD_LOCKED'); // no editing while submitted
    // a manager approving their OWN submitted work is refused (separation of duties)
    const mine = uuidv7(); await one(pm.k, op('time_entry', 'create', mine, { data: { projectId, workDate: '2026-11-22', minutes: 45 } }));
    await one(pm.k, op('time_entry', 'transition', mine, { baseVersion: 1, action: 'submit' }));
    expect((await one(pm.k, op('time_entry', 'transition', mine, { baseVersion: 2, action: 'approve' }))).error.code).toBe('CANNOT_APPROVE_OWN_WORK');
    const ok = await one(pm.k, op('time_entry', 'transition', id, { baseVersion: 2, action: 'approve' })); expect(ok.record.status).toBe('APPROVED');
    expect((await one(emp.k, op('time_entry', 'update', id, { baseVersion: 3, data: { minutes: 1 } }))).error.code).toBe('RECORD_LOCKED');
    expect((await one(emp.k, op('time_entry', 'delete', id, { baseVersion: 3 }))).error.code).toBe('RECORD_LOCKED');
    const sum = (await co.c.get(`/projects/${projectId}/summary`)).body; expect(sum.approvedMinutes).toBe(120);
  });
  it('expense approval feeds the project summary; rejected work can be corrected and resubmitted', async () => {
    const co = await company(); const { projectId } = await seed(co); const emp = await member(co, 'Eve Expenses'); const pm = await member(co, 'Pat Pm', 'Project Manager');
    const id = uuidv7();
    await one(emp.k, op('expense', 'create', id, { data: { projectId, spentOn: '2026-11-22', amountMinor: 250000, currency: 'EGP', category: 'Survey' } }));
    await one(emp.k, op('expense', 'transition', id, { baseVersion: 1, action: 'submit' }));
    expect((await one(pm.k, op('expense', 'transition', id, { baseVersion: 2, action: 'reject' }))).record.status).toBe('REJECTED');
    expect((await one(emp.k, op('expense', 'update', id, { baseVersion: 3, data: { amountMinor: 200000 } }))).status).toBe('APPLIED');
    await one(emp.k, op('expense', 'transition', id, { baseVersion: 4, action: 'submit' }));
    await one(pm.k, op('expense', 'transition', id, { baseVersion: 5, action: 'approve' }));
    expect((await co.c.get(`/projects/${projectId}/summary`)).body).toMatchObject({ approvedExpensesMinor: 200000, budgetMinor: 1_000_000, budgetUsedPct: 20 });
  });
});

describe('sync: authorisation and isolation', () => {
  it('permissions are checked per operation: staff cannot create clients or projects', async () => {
    const co = await company(); const emp = await member(co, 'Sam Staff');
    expect((await one(emp.k, op('client', 'create', uuidv7(), { data: { name: 'Nope Co' } }))).error.code).toBe('PERMISSION_DENIED');
    expect((await one(emp.k, op('project', 'create', uuidv7(), { data: { clientId: uuidv7(), code: 'NO-1', name: 'Nope', currency: 'EGP' } }))).error.code).toBe('PERMISSION_DENIED');
  });
  it("staff cannot see or touch colleagues' time; managers can see it", async () => {
    const co = await company(); const { projectId } = await seed(co); const a = await member(co, 'Ann A'); const b = await member(co, 'Bob B'); const pm = await member(co, 'Pam P', 'Project Manager');
    const id = uuidv7(); await one(a.k, op('time_entry', 'create', id, { data: { projectId, workDate: '2026-11-22', minutes: 60 } }));
    expect((await one(b.k, op('time_entry', 'update', id, { baseVersion: 1, data: { minutes: 1 } }))).error.code).toBe('NOT_FOUND');
    expect((await one(b.k, op('time_entry', 'delete', id, { baseVersion: 1 }))).error.code).toBe('NOT_FOUND');
    expect((await b.k.get('/sync/changes')).body.changes.timeEntries.some((x: any) => x.id === id)).toBe(false);
    expect((await a.k.get('/sync/changes')).body.changes.timeEntries.some((x: any) => x.id === id)).toBe(true);
    expect((await pm.k.get('/sync/changes')).body.changes.timeEntries.some((x: any) => x.id === id)).toBe(true);
    expect((await b.k.get('/sync/changes')).body.changes.clients).toEqual([]); // no clients:view
    expect((await b.k.get('/sync/changes')).body.changes.projects.length).toBe(1); // projects:view lets staff pick a project
  });
  it("company B cannot read, change or collide with company A's records", async () => {
    const A = await company(); const B = await company(); const { clientId, projectId } = await seed(A);
    expect((await one(B.c, op('client', 'update', clientId, { baseVersion: 1, data: { name: 'Hijack' } }))).error.code).toBe('NOT_FOUND');
    expect((await one(B.c, op('project', 'delete', projectId, { baseVersion: 2 }))).error.code).toBe('NOT_FOUND');
    expect((await one(B.c, op('client', 'create', clientId, { data: { name: 'Squat' } }))).error.code).toBe('ID_TAKEN');
    expect((await one(B.c, op('project', 'create', uuidv7(), { data: { clientId, code: 'X-1', name: 'Cross', currency: 'EGP' } }))).error.code).toBe('CLIENT_NOT_FOUND');
    const ch = (await B.c.get('/sync/changes')).body.changes; expect(Object.values(ch).flat()).toHaveLength(0);
    expect((await A.c.get('/sync/changes')).body.changes.clients[0].name).toBe('Delta Developments');
  });
  it('a suspended account cannot write, even with a live session', async () => {
    const co = await company(); const emp = await member(co, 'Gate Keeper');
    expect((await emp.k.get('/sync/changes')).status).toBe(200);
    expect((await co.c.patch(`/admin/users/${emp.id}`, { status: 'SUSPENDED' })).status).toBe(200);
    expect((await emp.k.post('/sync', { ops: [op('client', 'create', uuidv7(), { data: { name: 'x1' } })] })).status).toBe(401);
  });
  it('READ_ONLY and LOCKED companies cannot write, but can still pull changes while read-only', async () => {
    const ro = await newTenant(app, own); const now = Date.now();
    await app.deps.db.platform.insertInto('subscriptions').values({ tenant_id: ro.t.id, kind: 'MANUAL', plan_name: 'x', price_minor: 1, currency: 'EGP', max_users: 5, months: 3,
      starts_at: new Date(now - 95 * 86400000), expires_at: new Date(now - 2 * 86400000) }).execute();
    expect((await ro.c.post('/sync', { ops: [op('client', 'create', uuidv7(), { data: { name: 'Blocked Co' } })] })).body.error.code).toBe('LICENSE_READ_ONLY');
    expect((await ro.c.get('/sync/changes')).status).toBe(200);
    const locked = await newTenant(app, own);
    await app.deps.db.platform.insertInto('subscriptions').values({ tenant_id: locked.t.id, kind: 'MANUAL', plan_name: 'x', price_minor: 1, currency: 'EGP', max_users: 5, months: 3,
      starts_at: new Date(now - 120 * 86400000), expires_at: new Date(now - 20 * 86400000) }).execute();
    expect((await locked.c.get('/sync/changes')).body.error.code).toBe('LICENSE_LOCKED');
  });
  it('deletes sync as tombstones and edits to deleted records are refused', async () => {
    const co = await company(); const id = uuidv7();
    await one(co.c, op('client', 'create', id, { data: { name: 'Doomed Client' } }));
    expect((await one(co.c, op('client', 'delete', id, { baseVersion: 1 }))).status).toBe('APPLIED');
    const t = (await co.c.get('/sync/changes')).body.changes.clients.find((x: any) => x.id === id);
    expect(t).toMatchObject({ id, deletedAt: expect.any(String) }); expect(t.name).toBeUndefined(); // tombstone carries no data
    expect((await one(co.c, op('client', 'update', id, { baseVersion: 2, data: { name: 'Zombie' } }))).error.code).toBe('GONE');
  });
  it('delta pull: the returned cursor sits one minute back (so late commits are never lost) and clients dedupe by id+version', async () => {
    const co = await company(); await seed(co);
    const first = (await co.c.get('/sync/changes')).body; expect(first.changes.clients).toHaveLength(1);
    expect(Date.now() - Date.parse(first.serverTime)).toBeGreaterThan(55_000); expect(Date.now() - Date.parse(first.serverTime)).toBeLessThan(70_000);
    await one(co.c, op('client', 'create', uuidv7(), { data: { name: 'Second Client' } }));
    const again = (await co.c.get('/sync/changes?since=' + encodeURIComponent(first.serverTime))).body; // inside the window: re-sent, harmless
    expect(again.changes.clients.map((x: any) => x.name).sort()).toEqual(['Delta Developments', 'Second Client']);
    expect(again.changes.clients.find((x: any) => x.name === 'Delta Developments').version).toBe(first.changes.clients[0].version);
    const past = new Date(Date.parse(first.changes.clients[0].updatedAt) + 1).toISOString();           // a cursor beyond the first record
    const only = (await co.c.get('/sync/changes?since=' + encodeURIComponent(past))).body;
    expect(only.changes.clients.map((x: any) => x.name)).toEqual(['Second Client']);
  });
});

describe('data minimisation and plausibility', () => {
  it('staff see projects but never budgets; managers do; the summary is finance-only', async () => {
    const co = await company(); const { projectId } = await seed(co); const emp = await member(co, 'Nosy Staff'); const pm = await member(co, 'Pam Manager', 'Project Manager');
    const proj = (c: Client) => c.get('/sync/changes').then((r) => r.body.changes.projects.find((p: any) => p.id === projectId));
    expect((await proj(emp.k)).budgetMinor).toBeNull(); expect((await proj(emp.k)).name).toBe('Tower');
    expect((await proj(pm.k)).budgetMinor).toBe(1_000_000);
    expect((await emp.k.get(`/projects/${projectId}/summary`)).body.error.code).toBe('PERMISSION_DENIED');
    expect((await pm.k.get(`/projects/${projectId}/summary`)).status).toBe(200);
  });
  it('rejects implausible dates and deleting a client that still has projects', async () => {
    const co = await company(); const { clientId, projectId } = await seed(co);
    for (const d of ['1900-01-01', '2999-12-31', '2020-01-01']) {
      expect((await one(co.c, op('time_entry', 'create', uuidv7(), { data: { projectId, workDate: d, minutes: 30 } }))).error.code, d).toBe('VALIDATION');
    }
    expect((await one(co.c, op('client', 'delete', clientId, { baseVersion: 1 }))).error.code).toBe('HAS_PROJECTS');
  });
});

describe('ledger', () => {
  async function books(co: Co) {
    const acct = async (code: string, name: string, type: string) => (await co.c.post('/ledger/accounts', { code, name, type }, { headers: idem() })).body.id as string;
    return { cash: await acct('1000', 'Cash', 'ASSET'), revenue: await acct('4000', 'Fees', 'REVENUE'), rent: await acct('5000', 'Rent', 'EXPENSE') };
  }
  const entry = (a: string, b: string, amt = 150000, memo = 'Invoice 1001') => ({ postedOn: '2026-11-25', memo, currency: 'EGP', lines: [{ accountId: a, debitMinor: amt }, { accountId: b, creditMinor: amt }] });

  it('posts balanced entries; unbalanced, one-sided, zero and negative lines are refused', async () => {
    const co = await company(); const { cash, revenue } = await books(co);
    expect((await co.c.post('/ledger/entries', entry(cash, revenue), { headers: idem() })).status).toBe(201);
    const bad = async (b: any) => (await co.c.post('/ledger/entries', b, { headers: idem() }));
    expect((await bad({ ...entry(cash, revenue), lines: [{ accountId: cash, debitMinor: 100 }, { accountId: revenue, creditMinor: 99 }] })).body.error.code).toBe('UNBALANCED');
    expect((await bad({ ...entry(cash, revenue), lines: [{ accountId: cash, debitMinor: 100 }] })).status).toBe(400);
    expect((await bad({ ...entry(cash, revenue), lines: [{ accountId: cash, debitMinor: 0 }, { accountId: revenue, creditMinor: 0 }] })).status).toBe(400);
    expect((await bad({ ...entry(cash, revenue), lines: [{ accountId: cash, debitMinor: -5 }, { accountId: revenue, creditMinor: -5 }] })).status).toBe(400);
    expect((await bad({ ...entry(cash, revenue), lines: [{ accountId: cash, debitMinor: 100, creditMinor: 100 }, { accountId: revenue, creditMinor: 0, debitMinor: 0 }] })).status).toBe(400);
    expect((await bad({ ...entry(cash, revenue), lines: [{ accountId: cash, debitMinor: 1.5 }, { accountId: revenue, creditMinor: 1.5 }] })).status).toBe(400);
  });
  it('the DATABASE rejects an unbalanced entry even when application code is bypassed', async () => {
    const co = await company(); const { cash, revenue } = await books(co);
    const direct = (lines: [string, number, number][]) => app.deps.db.withTenant(co.t.id, async ({ trx }) => {
      const e = await trx.insertInto('journal_entries').values({ tenant_id: co.t.id, posted_on: '2026-11-25', memo: 'raw sql', currency: 'EGP' }).returning('id').executeTakeFirstOrThrow();
      for (const [acc, d, c] of lines) await trx.insertInto('journal_lines').values({ tenant_id: co.t.id, entry_id: e.id, account_id: acc, debit_minor: d, credit_minor: c }).execute();
    });
    await expect(direct([[cash, 100, 0], [revenue, 0, 90]])).rejects.toThrow(/unbalanced/);
    await expect(direct([[cash, 100, 0]])).rejects.toThrow(/unbalanced|at least two/); // a single line is not an entry (violates both rules)
    await expect(direct([[cash, 100, 0], [revenue, 0, 100]])).resolves.toBeUndefined();
  });
  it('is append-only for the app role, the owner and even a superuser', async () => {
    const co = await company(); const { cash, revenue } = await books(co);
    const id = (await co.c.post('/ledger/entries', entry(cash, revenue), { headers: idem() })).body.id;
    const appPool = new pg.Pool({ connectionString: URL('folio_app', 'app_dev_pw'), max: 1 });
    const asTenant = async (q: string) => { const c = await appPool.connect(); try { await c.query('BEGIN'); await c.query(`select set_config('app.tenant_id',$1,true)`, [co.t.id]); await c.query(q); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
    for (const q of [`update journal_entries set memo='x'`, `delete from journal_entries`, `update journal_lines set debit_minor=1`, `delete from journal_lines`, `truncate journal_lines`]) {
      await expect(asTenant(q), q).rejects.toThrow(/permission denied/);
    }
    await appPool.end();
    const su = (q: string) => { const r = require('node:child_process').spawnSync('su', ['postgres', '-c', `psql -q -d folio_test -c "${q}"`], { encoding: 'utf8' }); return r.stdout + r.stderr; };
    for (const q of [`update journal_lines set debit_minor=1`, `delete from journal_entries`, `truncate journal_lines`]) expect(su(q), q).toMatch(/append-only/);
    expect(su('truncate journal_entries')).toMatch(/append-only|cannot truncate a table referenced/); // blocked either way
    expect(id).toBeTruthy();
  });
  it('mistakes are fixed by a reversing entry, once; reversals cannot be reversed; the books still balance', async () => {
    const co = await company(); const { cash, revenue, rent } = await books(co);
    const id = (await co.c.post('/ledger/entries', entry(cash, revenue, 500000), { headers: idem() })).body.id;
    await co.c.post('/ledger/entries', entry(rent, cash, 120000, 'Rent'), { headers: idem() });
    const rev = await co.c.post(`/ledger/entries/${id}/reverse`, {}, { headers: idem() }); expect(rev.status).toBe(201);
    expect((await co.c.post(`/ledger/entries/${id}/reverse`, {}, { headers: idem() })).body.error.code).toBe('ALREADY_REVERSED');
    expect((await co.c.post(`/ledger/entries/${rev.body.id}/reverse`, {}, { headers: idem() })).body.error.code).toBe('CANNOT_REVERSE_A_REVERSAL');
    const tb = (await co.c.get('/ledger/trial-balance')).body;
    expect(tb.totalDebitMinor).toBe(tb.totalCreditMinor); expect(tb.totalDebitMinor).toBe(500000 + 120000 + 500000);
    const byCode = Object.fromEntries(tb.accounts.map((a: any) => [a.code, a]));
    expect(byCode['4000'].creditMinor - byCode['4000'].debitMinor).toBe(0); // revenue netted out by the reversal
  });
  it('posting is idempotent and permission-gated; staff cannot see the ledger', async () => {
    const co = await company(); const { cash, revenue } = await books(co); const h = idem();
    const a = await co.c.post('/ledger/entries', entry(cash, revenue), { headers: h }); const b = await co.c.post('/ledger/entries', entry(cash, revenue), { headers: h });
    expect(b.body).toEqual(a.body); expect((await co.c.get('/ledger/entries')).body.entries).toHaveLength(1);
    expect((await co.c.post('/ledger/entries', entry(cash, revenue, 1), { headers: h })).status).toBe(422);
    const emp = await member(co, 'No Ledger'); const acc = await member(co, 'Ann Accountant', 'Accountant');
    expect((await emp.k.get('/ledger/entries')).body.error.code).toBe('PERMISSION_DENIED');
    expect((await emp.k.post('/ledger/entries', entry(cash, revenue), { headers: idem() })).body.error.code).toBe('PERMISSION_DENIED');
    expect((await acc.k.get('/ledger/entries')).status).toBe(200); // accountants' role requires 2FA enrolment, done by signIn
  });
  it("another company's accounts cannot be used or seen", async () => {
    const A = await company(); const B = await company(); const a = await books(A);
    await books(B);
    expect((await B.c.post('/ledger/entries', entry(a.cash, a.revenue), { headers: idem() })).body.error.code).toBe('ACCOUNT_NOT_FOUND');
    expect((await B.c.get('/ledger/entries')).body.entries).toHaveLength(0);
    expect((await B.c.post(`/ledger/entries/${uuidv7()}/reverse`, {}, { headers: idem() })).status).toBe(404);
  });
});
