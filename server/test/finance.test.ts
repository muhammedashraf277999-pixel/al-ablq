import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import { computeLine } from '../src/routes/finance.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const today = new Date().toISOString().slice(0, 10); const ym = today.slice(0, 7);
async function company() {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 10 })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string; const roles = (await c.get('/admin/roles')).body.roles as any[];
  const emp = async (n: string) => {
    const email = `${n.toLowerCase()}.${uniq("m")}@${t.slug}.test`; const k = new Client(app, t.slug);
    await k.post('/join/' + t.slug, { code, fullName: n + ' Person', email, password: PW }, { csrf: false });
    await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
    const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
    await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === 'Employee').id }, { headers: idem() });
    await signIn(k, t, email, PW, { totp: '' }); return { k, id };
  };
  return { t, c, emp, roles };
}

describe('payroll arithmetic', () => {
  it('computes monthly and hourly pay with integer half-up deductions', () => {
    const m = computeLine({ type: 'MONTHLY', baseMinor: 1_000_000, hourlyMinor: 0, minutes: 0, allowances: [{ name: 'Transport', amountMinor: 50_000 }], bonusMinor: 100_000, extraDeductionMinor: 20_000 }, [{ name: 'Insurance', bp: 1100 }, { name: 'Tax', bp: 250 }]);
    expect(m).toMatchObject({ basisMinor: 1_000_000, grossMinor: 1_150_000 }); expect(m.deductions.map((d) => d.amountMinor)).toEqual([126_500, 28_750]); expect(m.netMinor).toBe(1_150_000 - 126_500 - 28_750 - 20_000);
    const h = computeLine({ type: 'HOURLY', baseMinor: 0, hourlyMinor: 10_000, minutes: 90, allowances: [], bonusMinor: 0, extraDeductionMinor: 0 }, []);
    expect(h.basisMinor).toBe(15_000); expect(h.netMinor).toBe(15_000);
    expect(computeLine({ type: 'MONTHLY', baseMinor: 1, hourlyMinor: 0, minutes: 0, allowances: [], bonusMinor: 0, extraDeductionMinor: 999 }, []).netMinor).toBe(0); // never negative
  });
});

describe('who can see money', () => {
  it('is closed to ordinary staff, open to the owner; the Admin role gets it by default; any role granted it must use 2FA', async () => {
    const co = await company(); const e = await co.emp('Ali');
    for (const u of ['/finance/overview', '/finance/entries', '/payroll/runs', '/payroll/compensation', '/payroll/settings']) expect((await e.k.get(u)).status, u).toBe(403);
    expect((await e.k.post('/finance/entries', { kind: 'INCOME', category: 'Sales', amountMinor: 100, currency: 'EGP', date: today })).status).toBe(403);
    expect((await e.k.get('/me/payslips')).status).toBe(200); // own payslips only
    expect((await co.c.get('/finance/overview')).status).toBe(200);
    const admin = co.roles.find((r: any) => r.name === 'Admin'); expect(admin.permissions.finance).toContain('view'); expect(admin.permissions.payroll).toContain('view');
    expect(co.roles.find((r: any) => r.name === 'Accountant').permissions.finance).toBeUndefined(); expect(co.roles.find((r: any) => r.name === 'Employee').permissions.payroll).toBeUndefined();
    const made = await co.c.post('/admin/roles', { name: 'Finance Clerk', permissions: { finance: ['view'] }, requires2fa: false }, { headers: idem() });
    expect((await co.c.get('/admin/roles')).body.roles.find((r: any) => r.id === made.body.id).requires2fa).toBe(true);
    const other = await company(); expect((await other.c.get('/finance/entries')).body.entries).toHaveLength(0);
  });
  it('lets owners rename, edit and delete custom roles, never built-in ones, and never a role in use', async () => {
    const co = await company(); const e = await co.emp('Sam');
    const r = (await co.c.post('/admin/roles', { name: 'Site Lead', permissions: { projects: ['view'] }, requires2fa: false }, { headers: idem() })).body.id;
    expect((await co.c.patch(`/admin/roles/${r}`, { name: 'Site Manager' })).status).toBe(200);
    expect((await co.c.patch(`/admin/roles/${co.roles.find((x: any) => x.name === 'Admin').id}`, { name: 'Boss' })).body.error.code).toBe('SYSTEM_ROLE');
    await co.c.patch(`/admin/users/${e.id}`, { roleId: r });
    expect((await co.c.del(`/admin/roles/${r}`)).body.error.code).toBe('ROLE_IN_USE');
    await co.c.patch(`/admin/users/${e.id}`, { roleId: co.roles.find((x: any) => x.name === 'Employee').id });
    expect((await co.c.del(`/admin/roles/${r}`)).status).toBe(200);
    expect((await co.c.del(`/admin/roles/${co.roles.find((x: any) => x.name === 'Admin').id}`)).body.error.code).toBe('SYSTEM_ROLE');
  });
});

describe('income, expenses and recurring items', () => {
  it('records and soft-deletes entries with validation and audit', async () => {
    const { c } = await company();
    const e = await c.post('/finance/entries', { kind: 'EXPENSE', category: 'Rent', amountMinor: 500_000, currency: 'EGP', date: today, description: 'Office' }); expect(e.status).toBe(201);
    expect((await c.post('/finance/entries', { kind: 'EXPENSE', category: 'Rent', amountMinor: 0, currency: 'EGP', date: today })).status).toBe(400);
    expect((await c.post('/finance/entries', { kind: 'EXPENSE', category: 'Rent', amountMinor: 5, currency: 'EGP', date: '2999-01-01' })).body.error.code).toBe('DATE_TOO_FAR');
    expect((await c.post('/finance/entries', { kind: 'INCOME', category: 'Sales', amountMinor: 5, currency: 'EGP', date: today, projectId: uuidv7() })).body.error.code).toBe('UNKNOWN_PROJECT');
    expect((await c.get('/finance/entries')).body.entries).toHaveLength(1);
    expect((await c.del(`/finance/entries/${e.body.id}`)).status).toBe(200); expect((await c.del(`/finance/entries/${e.body.id}`)).status).toBe(404);
    expect((await c.get('/finance/entries')).body.entries).toHaveLength(0);
    expect(JSON.stringify((await c.get('/admin/audit')).body)).toContain('finance.entry_deleted');
  });
  it('generates each due occurrence of a subscription exactly once', async () => {
    const { c } = await company(); const start = new Date(); start.setUTCMonth(start.getUTCMonth() - 3); const s = start.toISOString().slice(0, 10);
    const r = await c.post('/finance/recurring', { kind: 'EXPENSE', name: 'Design software', category: 'Subscriptions', amountMinor: 120_000, currency: 'EGP', every: 'MONTHLY', startOn: s }); expect(r.status).toBe(201);
    const first = (await c.post('/finance/recurring/run', {})).body.created; expect(first).toBeGreaterThanOrEqual(3); expect(first).toBeLessThanOrEqual(4);
    expect((await c.post('/finance/recurring/run', {})).body.created).toBe(0);
    await Promise.all([c.post('/finance/recurring/run', {}), c.post('/finance/recurring/run', {})]);
    expect((await c.get('/finance/entries')).body.entries).toHaveLength(first);
    expect((await c.get('/finance/recurring')).body.items[0].nextDue > today).toBe(true);
    await c.patch(`/finance/recurring/${r.body.id}`, { active: false }); expect((await c.get('/finance/recurring')).body.items[0].nextDue).toBeNull();
  });
});

describe('payroll runs', () => {
  it('pays monthly and hourly staff, locks approved runs, encrypts salaries, and shows employees only their own payslip', async () => {
    const co = await company(); const hourly = await co.emp('Hana'); const monthly = await co.emp('Mona');
    const owner_ = (await co.c.get('/auth/me')).body.user.id as string;
    expect((await co.c.put('/payroll/settings', { currency: 'EGP', deductions: [{ name: 'Insurance', bp: 1100 }] })).status).toBe(200);
    expect((await co.c.post('/payroll/runs', { period: ym })).body.error.code).toBe('NO_COMPENSATION');
    const eff = '2020-01-01';
    expect((await co.c.put(`/payroll/compensation/${monthly.id}`, { effectiveFrom: eff, terms: { type: 'MONTHLY', baseMinor: 1_000_000, allowances: [{ name: 'Transport', amountMinor: 50_000 }] } })).status).toBe(200);
    expect((await co.c.put(`/payroll/compensation/${hourly.id}`, { effectiveFrom: eff, terms: { type: 'HOURLY', hourlyMinor: 10_000 } })).status).toBe(200);
    expect((await co.c.put(`/payroll/compensation/${monthly.id}`, { effectiveFrom: eff, terms: { type: 'MONTHLY', baseMinor: 0 } })).status).toBe(400);
    const raw = (await sql<any>`select terms_enc from compensation`.execute(app.deps.db.platform)).rows.map((r: any) => r.terms_enc).join(' '); expect(raw).not.toContain('1000000'); expect(raw.startsWith('v1.')).toBe(true);
    const run = await co.c.post('/payroll/runs', { period: ym }); expect(run.status).toBe(201);
    expect((await co.c.post('/payroll/runs', { period: ym })).body.error.code).toBe('PERIOD_EXISTS'); expect((await co.c.post('/payroll/runs', { period: '2999-01' })).status).toBe(400);
    const det = (await co.c.get(`/payroll/runs/${run.body.id}`)).body; expect(det.lines).toHaveLength(2);
    const m = det.lines.find((l: any) => l.userId === monthly.id); expect(m).toMatchObject({ grossMinor: 1_050_000, netMinor: 1_050_000 - 115_500 });
    expect(det.run).toMatchObject({ status: 'DRAFT', grossMinor: 1_050_000, netMinor: 934_500 });
    const adj = await co.c.patch(`/payroll/runs/${run.body.id}/lines/${m.id}`, { bonusMinor: 100_000, note: 'Q4 bonus' }); expect(adj.body).toMatchObject({ grossMinor: 1_150_000, netMinor: 1_150_000 - 126_500 });
    expect((await co.c.get(`/payroll/runs/${run.body.id}`)).body.run.grossMinor).toBe(1_150_000);
    expect((await monthly.k.get(`/payroll/runs/${run.body.id}`)).status).toBe(403);
    expect((await monthly.k.get('/me/payslips')).body.payslips).toHaveLength(0); // drafts are private
    const ok = await co.c.post(`/payroll/runs/${run.body.id}/approve`); expect(ok.body.status).toBe('APPROVED');
    expect((await co.c.patch(`/payroll/runs/${run.body.id}/lines/${m.id}`, { bonusMinor: 1 })).body.error.code).toBe('RUN_LOCKED');
    expect((await co.c.del(`/payroll/runs/${run.body.id}`)).body.error.code).toBe('RUN_LOCKED');
    await expect(app.deps.db.withTenant(co.t.id, ({ trx }) => sql`update payroll_lines set detail_enc = 'x'`.execute(trx))).rejects.toThrow(/immutable/);
    const mine = (await monthly.k.get('/me/payslips')).body.payslips; expect(mine).toHaveLength(1); expect(mine[0]).toMatchObject({ period: ym, netMinor: 1_150_000 - 126_500 }); expect(JSON.stringify((await hourly.k.get('/me/payslips')).body)).not.toContain('1150000');
    expect((await monthly.k.get('/notifications')).body.notifications.some((n: any) => n.kind === 'payroll.payslip')).toBe(true);
    expect((await co.c.post(`/payroll/runs/${run.body.id}/pay`)).body.status).toBe('PAID'); expect((await co.c.post(`/payroll/runs/${run.body.id}/pay`)).body.error.code).toBe('INVALID_TRANSITION');
    expect(JSON.stringify((await co.c.get('/admin/audit')).body)).not.toContain('1000000'); // amounts never reach the audit log
    void owner_;
  });
});

describe('profit overview', () => {
  it('adds revenue, other income, project expenses, general expenses and payroll into one profit figure per currency', async () => {
    const co = await company(); const c = co.c;
    const acct = async (code: string, type: string) => (await c.post('/ledger/accounts', { code, name: 'A' + code, type }, { headers: idem() })).body.id as string;
    await c.put('/billing/settings', { receivableAccountId: await acct('1100', 'ASSET'), revenueAccountId: await acct('4000', 'REVENUE'), taxAccountId: await acct('2200', 'LIABILITY'), cashAccountId: await acct('1000', 'ASSET'), defaultTaxBp: 1400 });
    const clientId = uuidv7(); await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: clientId, data: { name: 'Delta Developments' } }] });
    const inv = await c.post('/billing/invoices', { clientId, currency: 'EGP', lines: [{ description: 'Design', quantityMilli: 1000, unitMinor: 1_000_000 }] }, { headers: idem() }); expect(inv.status).toBe(201);
    expect((await c.post(`/billing/invoices/${inv.body.id}/issue`, {}, { headers: idem() })).status).toBe(200);
    await c.post('/finance/entries', { kind: 'INCOME', category: 'Training', amountMinor: 200_000, currency: 'EGP', date: today });
    await c.post('/finance/entries', { kind: 'EXPENSE', category: 'Rent', amountMinor: 300_000, currency: 'EGP', date: today });
    await c.post('/finance/entries', { kind: 'EXPENSE', category: 'Software', amountMinor: 1_000, currency: 'USD', date: today });
    const person = await co.emp('Pay'); await c.put(`/payroll/compensation/${person.id}`, { effectiveFrom: '2020-01-01', terms: { type: 'MONTHLY', baseMinor: 400_000 } });
    const run = (await c.post('/payroll/runs', { period: ym })).body.id; await c.post(`/payroll/runs/${run}/approve`);
    const o = (await c.get('/finance/overview')).body; const egp = o.currencies.EGP.totals;
    expect(egp).toMatchObject({ revenue: 1_000_000, otherIncome: 200_000, generalExpenses: 300_000, payroll: 400_000, expenses: 700_000, profit: 500_000 }); // revenue excludes VAT
    expect(o.currencies.USD.totals).toMatchObject({ expenses: 1_000, profit: -1_000 }); // currencies are never mixed
    expect(o.currencies.EGP.months).toHaveLength(12); expect(o.currencies.EGP.byCategory.map((x: any) => x.category)).toEqual(expect.arrayContaining(['Rent', 'Payroll']));
    const noPay = await company(); const limited = (await noPay.c.get('/finance/overview')).body; expect(limited.currencies).toEqual({});
  });
});
