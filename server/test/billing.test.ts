import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import { Client, idem, makePlatformAdmin, newTenant, owner, start, uniq, URL } from './helpers.js';
import { books, company, member, one, op, seedProject, type Co } from './scenario.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const mk = () => company(app, own, P);
const su = (sql: string) => { const r = spawnSync('su', ['postgres', '-c', `psql -q -d folio_test -c "${sql}"`], { encoding: 'utf8' }); return r.stdout + r.stderr; };
const year = new Date().getUTCFullYear();
const LINES = [{ description: 'Concept design', quantityMilli: 1500, unitMinor: 33333 }, { description: 'Site visit', quantityMilli: 1000, unitMinor: 100 }]; // 50,000 + 100 = 50,100; VAT 14% = 7,014; total 57,114
const TOTAL = 57114;
const draft = async (co: Co, clientId: string, over: object = {}) => (await co.c.post('/billing/invoices', { clientId, currency: 'EGP', lines: LINES, ...over }, { headers: idem() }));
const issue = (co: Co, id: string, body: object = {}, h = idem()) => co.c.post(`/billing/invoices/${id}/issue`, body, { headers: h });
const pay = (co: Co, id: string, amountMinor: number, h = idem()) => co.c.post(`/billing/invoices/${id}/payments`, { amountMinor, paidOn: new Date().toISOString().slice(0, 10), method: 'BANK' }, { headers: h });
const tb = async (co: Co) => Object.fromEntries(((await co.c.get('/ledger/trial-balance')).body.accounts as any[]).map((a) => [a.code, a])) as Record<string, { debitMinor: number; creditMinor: number }>;
const clone = (co: Co) => { const k = new Client(app, co.t.slug); k.jar = new Map(co.c.jar); return k; };
async function ready(tax = true) { const co = await mk(); const ids = await books(co, tax); const p = await seedProject(co); return { co, ids, ...p }; }

describe('setup and drafting', () => {
  it('needs configured accounts of the right types before issuing', async () => {
    const co = await mk(); const { clientId } = await seedProject(co); const d = await draft(co, clientId);
    expect(d.status).toBe(201);
    expect((await issue(co, d.body.id)).body.error.code).toBe('BILLING_NOT_CONFIGURED');
    const acct = async (code: string, name: string, type: string) => (await co.c.post('/ledger/accounts', { code, name, type }, { headers: idem() })).body.id as string;
    const a = { cash: await acct('1000', 'Cash', 'ASSET'), rev: await acct('4000', 'Rev', 'REVENUE'), exp: await acct('5000', 'Rent', 'EXPENSE') };
    expect((await co.c.put('/billing/settings', { receivableAccountId: a.cash, revenueAccountId: a.exp, cashAccountId: a.cash, defaultTaxBp: 0 })).body.error.code).toBe('ACCOUNT_TYPE_MISMATCH');
    const other = await mk(); const foreign = (await other.c.post('/ledger/accounts', { code: '1100', name: 'AR', type: 'ASSET' }, { headers: idem() })).body.id;
    expect((await co.c.put('/billing/settings', { receivableAccountId: foreign, revenueAccountId: a.rev, cashAccountId: a.cash, defaultTaxBp: 0 })).body.error.code).toBe('ACCOUNT_NOT_FOUND');
  });
  it('computes every total on the server with half-up rounding; the client cannot send totals, numbers, status or line amounts', async () => {
    const { co, clientId } = await ready();
    const d = await draft(co, clientId); expect(d.body).toMatchObject({ subtotalMinor: 50100, taxMinor: 7014, totalMinor: TOTAL });
    const half = await draft(co, clientId, { taxBp: 5000, lines: [{ description: 'Half cent', quantityMilli: 1000, unitMinor: 1 }] }); expect(half.body.taxMinor).toBe(1); // 0.5 rounds up
    const detail = (await co.c.get(`/billing/invoices/${d.body.id}`)).body; expect(detail.lines.map((l: any) => l.amountMinor)).toEqual([50000, 100]);
    for (const extra of [{ totalMinor: 1 }, { subtotalMinor: 1 }, { taxMinor: 0 }, { status: 'PAID' }, { number: 'INV-1' }, { journalEntryId: uuidv7() }]) {
      expect((await draft(co, clientId, extra)).body.error.code, JSON.stringify(extra)).toBe('VALIDATION');
    }
    expect((await draft(co, clientId, { lines: [{ ...LINES[0], amountMinor: 1 }] })).body.error.code).toBe('VALIDATION');
  });
  it('rejects nonsense amounts and foreign or mismatched references', async () => {
    const { co, clientId, projectId } = await ready(); const bad = async (o: object) => (await draft(co, clientId, o)).status;
    expect(await bad({ lines: [{ description: 'x', quantityMilli: 0, unitMinor: 5 }] })).toBe(400);
    expect(await bad({ lines: [{ description: 'x', quantityMilli: -1, unitMinor: 5 }] })).toBe(400);
    expect(await bad({ lines: [{ description: 'x', quantityMilli: 1000, unitMinor: 1.5 }] })).toBe(400);
    expect(await bad({ lines: [{ description: 'x', quantityMilli: 100_000_000, unitMinor: 10_000_000_000 }] })).toBe(400); // 1e18: beyond the money cap
    expect(await bad({ lines: [] })).toBe(400); expect(await bad({ taxBp: 10001 })).toBe(400); expect(await bad({ currency: 'egp' })).toBe(400);
    expect(await bad({ projectId, currency: 'USD' })).toBe(400); // project is in EGP
    const other = await mk(); const foreignClient = uuidv7(); await one(other.c, op('client', 'create', foreignClient, { data: { name: 'Elsewhere Ltd' } }));
    expect((await draft(co, foreignClient)).body.error.code).toBe('CLIENT_NOT_FOUND');
    const secondClient = uuidv7(); await one(co.c, op('client', 'create', secondClient, { data: { name: 'Another Client' } }));
    expect((await draft(co, secondClient, { projectId })).body.error.code).toBe('PROJECT_CLIENT_MISMATCH');
  });
  it('drafts can be edited (with version checks) and deleted; issued invoices cannot', async () => {
    const { co, clientId } = await ready(); const d = await draft(co, clientId); const id = d.body.id;
    const v = (await co.c.get(`/billing/invoices/${id}`)).body.invoice.version;
    expect((await co.c.patch(`/billing/invoices/${id}`, { baseVersion: v + 5, memo: 'x' })).body.error.code).toBe('VERSION_CONFLICT');
    const p = await co.c.patch(`/billing/invoices/${id}`, { baseVersion: v, taxBp: 0, lines: [{ description: 'Only line', quantityMilli: 2000, unitMinor: 5000 }] });
    expect(p.body.totalMinor).toBe(10000);
    await issue(co, id);
    expect((await co.c.patch(`/billing/invoices/${id}`, { baseVersion: 99, memo: 'late' })).body.error.code).toBe('NOT_DRAFT');
    expect((await co.c.del(`/billing/invoices/${id}`)).body.error.code).toBe('NOT_DRAFT');
    const gone = await draft(co, clientId); expect((await co.c.del(`/billing/invoices/${gone.body.id}`)).status).toBe(204);
    expect((await co.c.get(`/billing/invoices/${gone.body.id}`)).status).toBe(404);
  });
});

describe('issuing', () => {
  it('assigns a number, posts a balanced ledger entry (AR / revenue / VAT), and replays idempotently', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id; const h = idem();
    const a = await issue(co, id, {}, h); const b = await issue(co, id, {}, h);
    expect(a.status).toBe(200); expect(a.body.number).toBe(`INV-${year}-00001`); expect(b.body).toEqual(a.body); expect(b.headers['idempotent-replayed']).toBe('true');
    const t = await tb(co); expect([t['1100'].debitMinor, t['4000'].creditMinor, t['2200'].creditMinor]).toEqual([TOTAL, 50100, 7014]);
    const total = (await co.c.get('/ledger/trial-balance')).body; expect(total.totalDebitMinor).toBe(total.totalCreditMinor);
    expect((await co.c.get('/ledger/entries')).body.entries).toHaveLength(1);
    expect((await issue(co, id)).body.error.code).toBe('NOT_DRAFT'); // a second issue with a fresh key cannot re-post
    expect((await co.c.get('/ledger/entries')).body.entries).toHaveLength(1);
  });
  it('refuses empty invoices and VAT without a VAT account', async () => {
    const { co, clientId } = await ready();
    const zero = await draft(co, clientId, { lines: [{ description: 'Free', quantityMilli: 1000, unitMinor: 0 }] });
    expect((await issue(co, zero.body.id)).body.error.code).toBe('EMPTY_INVOICE');
    const nt = await ready(false); const d = await draft(nt.co, nt.clientId, { taxBp: 1400 });
    expect((await issue(nt.co, d.body.id)).body.error.code).toBe('TAX_ACCOUNT_REQUIRED');
  });
  it('numbers are gapless and unique under 12 parallel issues, and a failed issue never burns a number', async () => {
    const { co, clientId } = await ready();
    const ids = []; for (let i = 0; i < 12; i++) ids.push((await draft(co, clientId)).body.id);
    const res = await Promise.all(ids.map((id) => clone(co).post(`/billing/invoices/${id}/issue`, {}, { headers: idem() })));
    expect(res.every((r) => r.status === 200)).toBe(true);
    const nums = res.map((r) => Number(r.body.number.split('-')[2])).sort((a, b) => a - b);
    expect(nums).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    const zero = await draft(co, clientId, { lines: [{ description: 'Free', quantityMilli: 1000, unitMinor: 0 }] });
    expect((await issue(co, zero.body.id)).status).toBe(409);
    const next = await issue(co, (await draft(co, clientId)).body.id); expect(next.body.number).toBe(`INV-${year}-00013`); // no hole left by the failure
  });
  it('the same draft issued twice in parallel is issued once', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id;
    const res = await Promise.all([clone(co).post(`/billing/invoices/${id}/issue`, {}, { headers: idem() }), clone(co).post(`/billing/invoices/${id}/issue`, {}, { headers: idem() })]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await co.c.get('/ledger/entries')).body.entries).toHaveLength(1);
  });
});

describe('immutability is enforced by the database', () => {
  it('an issued invoice, its lines and its payments cannot be changed, even by a superuser', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id; await issue(co, id); await pay(co, id, 1000);
    const asApp = (q: string) => app.deps.db.withTenant(co.t.id, async ({ trx }) => { const { sql } = await import('kysely'); await sql.raw(q).execute(trx); });
    await expect(asApp(`update invoices set total_minor = 1, subtotal_minor = 1, tax_minor = 0 where id = '${id}'`)).rejects.toThrow(/immutable/);
    await expect(asApp(`update invoices set number = 'INV-0' where id = '${id}'`)).rejects.toThrow(/immutable/);
    await expect(asApp(`delete from invoices where id = '${id}'`)).rejects.toThrow(/only drafts/);
    await expect(asApp(`insert into invoice_lines (tenant_id, invoice_id, position, description, quantity_milli, unit_minor, amount_minor) values ('${co.t.id}', '${id}', 9, 'sneak', 1000, 5, 5)`)).rejects.toThrow(/immutable/);
    await expect(asApp(`update invoice_lines set unit_minor = 1, amount_minor = 0 where invoice_id = '${id}'`)).rejects.toThrow(/immutable/);
    await expect(asApp(`delete from invoice_lines where invoice_id = '${id}'`)).rejects.toThrow(/immutable/);
    await expect(asApp(`update invoice_payments set amount_minor = 1`)).rejects.toThrow(/permission denied|append-only/);
    await expect(asApp(`update invoices set status = 'DRAFT' where id = '${id}'`)).rejects.toThrow(/invalid invoice status/);
    expect(su(`update invoices set total_minor = 5, subtotal_minor = 5, tax_minor = 0 where id = '${id}'`)).toMatch(/immutable/);
    expect(su(`delete from invoice_payments`)).toMatch(/append-only/);
  });
  it('the database re-derives line amounts and totals: inconsistent figures are rejected', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id;
    const asApp = (q: string) => app.deps.db.withTenant(co.t.id, async ({ trx }) => { const { sql } = await import('kysely'); await sql.raw(q).execute(trx); });
    await expect(asApp(`insert into invoice_lines (tenant_id, invoice_id, position, description, quantity_milli, unit_minor, amount_minor) values ('${co.t.id}', '${id}', 7, 'wrong', 1000, 500, 499)`)).rejects.toThrow(/check constraint/);
    await expect(asApp(`update invoices set total_minor = total_minor + 1 where id = '${id}'`)).rejects.toThrow(/check constraint/);
  });
});

describe('payments', () => {
  it('partial then full payment posts cash against receivables and closes the invoice', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id; await issue(co, id);
    expect((await pay(co, id, 20000)).body).toMatchObject({ remainingMinor: TOTAL - 20000, status: 'ISSUED' });
    expect((await pay(co, id, TOTAL)).body.error.code).toBe('EXCEEDS_OUTSTANDING');
    expect((await pay(co, id, TOTAL - 20000)).body).toMatchObject({ remainingMinor: 0, status: 'PAID' });
    const inv = (await co.c.get(`/billing/invoices/${id}`)).body; expect(inv.invoice).toMatchObject({ status: 'PAID', paidMinor: TOTAL, outstandingMinor: 0 }); expect(inv.payments).toHaveLength(2);
    const t = await tb(co); expect(t['1000'].debitMinor).toBe(TOTAL); expect(t['1100'].debitMinor).toBe(t['1100'].creditMinor); // receivables net to zero
    expect((await pay(co, id, 1)).body.error.code).toBe('NOT_PAYABLE');
  });
  it('payments on drafts are refused; a replayed payment counts once; parallel overpayment cannot happen', async () => {
    const { co, clientId } = await ready(); const d = await draft(co, clientId);
    expect((await pay(co, d.body.id, 100)).body.error.code).toBe('NOT_PAYABLE');
    const id = d.body.id; await issue(co, id); const h = idem();
    const a = await pay(co, id, 1000, h); const b = await pay(co, id, 1000, h); expect(b.body).toEqual(a.body);
    expect((await co.c.get(`/billing/invoices/${id}`)).body.payments).toHaveLength(1);
    const res = await Promise.all([clone(co), clone(co), clone(co)].map((k) => k.post(`/billing/invoices/${id}/payments`, { amountMinor: 30000, paidOn: '2026-11-20', method: 'CASH' }, { headers: idem() })));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1); expect(res.filter((r) => r.body.error?.code === 'EXCEEDS_OUTSTANDING')).toHaveLength(2);
    const inv = (await co.c.get(`/billing/invoices/${id}`)).body.invoice; expect(inv.paidMinor).toBe(31000); expect(inv.outstandingMinor).toBe(TOTAL - 31000);
  });
  it('rejects bad payment input', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id; await issue(co, id);
    for (const b of [{ amountMinor: 0 }, { amountMinor: -5 }, { amountMinor: 1.5 }, { method: 'BARTER' }, { paidOn: 'yesterday' }, { invoiceId: uuidv7() }]) {
      expect((await co.c.post(`/billing/invoices/${id}/payments`, { amountMinor: 100, paidOn: '2026-11-20', method: 'BANK', ...b }, { headers: idem() })).status, JSON.stringify(b)).toBe(400);
    }
  });
});

describe('void and credit notes', () => {
  it('voiding reverses the ledger exactly, keeps the number, and is refused once money moved', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id; const num = (await issue(co, id)).body.number;
    expect((await co.c.post(`/billing/invoices/${id}/void`, {}, { headers: idem() })).body.status).toBe('VOID');
    const t = await tb(co); expect([t['1100'].debitMinor - t['1100'].creditMinor, t['4000'].creditMinor - t['4000'].debitMinor, t['2200'].creditMinor - t['2200'].debitMinor]).toEqual([0, 0, 0]);
    expect((await co.c.get(`/billing/invoices/${id}`)).body.invoice).toMatchObject({ status: 'VOID', number: num });
    expect((await co.c.post(`/billing/invoices/${id}/void`, {}, { headers: idem() })).body.error.code).toBe('NOT_VOIDABLE');
    const next = (await draft(co, clientId)).body.id; expect((await issue(co, next)).body.number).toBe(`INV-${year}-00002`); // the voided number is not reused
    await pay(co, next, 100); expect((await co.c.post(`/billing/invoices/${next}/void`, {}, { headers: idem() })).body.error.code).toBe('HAS_PAYMENTS');
  });
  it('a credit note reduces what is owed, posts the mirror entry, and can never exceed the unpaid amount', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id; await issue(co, id);
    const cn = await co.c.post(`/billing/invoices/${id}/credit-note`, { lines: [{ description: 'Scope reduced', quantityMilli: 1000, unitMinor: 10000 }] }, { headers: idem() });
    expect(cn.status).toBe(201); expect(cn.body).toMatchObject({ number: `CN-${year}-00001`, totalMinor: 11400, remainingMinor: TOTAL - 11400 });
    const t = await tb(co); expect([t['4000'].debitMinor, t['2200'].debitMinor, t['1100'].creditMinor]).toEqual([10000, 1400, 11400]);
    const d = (await co.c.get(`/billing/invoices/${id}`)).body; expect(d.invoice.outstandingMinor).toBe(TOTAL - 11400); expect(d.creditNotes).toHaveLength(1);
    expect((await co.c.post(`/billing/invoices/${id}/credit-note`, { lines: [{ description: 'Too much', quantityMilli: 1000, unitMinor: 60000 }] }, { headers: idem() })).body.error.code).toBe('EXCEEDS_OUTSTANDING');
    expect((await co.c.post(`/billing/invoices/${id}/void`, {}, { headers: idem() })).body.error.code).toBe('HAS_CREDITS');
    expect((await pay(co, id, TOTAL - 11400 + 1)).body.error.code).toBe('EXCEEDS_OUTSTANDING'); // credits count against payments
    expect((await pay(co, id, TOTAL - 11400)).body.status).toBe('PAID');
    const cnId = cn.body.id; expect((await pay(co, cnId, 1)).body.error.code).toBe('NOT_PAYABLE'); expect((await co.c.post(`/billing/invoices/${cnId}/void`, {}, { headers: idem() })).body.error.code).toBe('NOT_VOIDABLE');
    expect((await co.c.post(`/billing/invoices/${id}/credit-note`, { lines: [{ description: 'After paid', quantityMilli: 1000, unitMinor: 1 }] }, { headers: idem() })).body.error.code).toBe('NOT_CREDITABLE');
    const total = (await co.c.get('/ledger/trial-balance')).body; expect(total.totalDebitMinor).toBe(total.totalCreditMinor);
  });
  it('credits cannot be raised against drafts', async () => {
    const { co, clientId } = await ready(); const id = (await draft(co, clientId)).body.id;
    expect((await co.c.post(`/billing/invoices/${id}/credit-note`, { lines: [{ description: 'x', quantityMilli: 1000, unitMinor: 1 }] }, { headers: idem() })).body.error.code).toBe('NOT_CREDITABLE');
  });
});

describe('progress billing from approved work', () => {
  async function work() {
    const s = await ready(); const emp = await member(app, own, s.co, 'Eli Engineer'); const pm = await member(app, own, s.co, 'Pia Manager', 'Project Manager');
    const t1 = uuidv7(), t2 = uuidv7(), t3 = uuidv7(), e1 = uuidv7(); const day = new Date().toISOString().slice(0, 10);
    for (const [id, min] of [[t1, 150], [t2, 90], [t3, 60]] as const) { await one(emp.k, op('time_entry', 'create', id, { data: { projectId: s.projectId, workDate: day, minutes: min } })); await one(emp.k, op('time_entry', 'transition', id, { baseVersion: 1, action: 'submit' })); }
    await one(emp.k, op('expense', 'create', e1, { data: { projectId: s.projectId, spentOn: day, amountMinor: 25000, currency: 'EGP', category: 'Printing' } })); await one(emp.k, op('expense', 'transition', e1, { baseVersion: 1, action: 'submit' }));
    for (const id of [t1, t2]) await one(pm.k, op('time_entry', 'transition', id, { baseVersion: 2, action: 'approve' })); // t3 stays SUBMITTED: must not be billed
    await one(pm.k, op('expense', 'transition', e1, { baseVersion: 2, action: 'approve' }));
    return { ...s, emp, pm, ids: { t1, t2, t3, e1 } };
  }
  const fromProject = (co: Co, projectId: string, extra: object = {}) => co.c.post('/billing/invoices/from-project', { projectId, hourlyRateMinor: 20000, markupBp: 1000, ...extra }, { headers: idem() });

  it('bills only APPROVED, unbilled work: 4h at the hourly rate plus expenses with markup', async () => {
    const w = await work(); const r = await fromProject(w.co, w.projectId);
    expect(r.status).toBe(201); expect(r.body).toMatchObject({ timeEntries: 2, expenses: 1 });
    const inv = (await w.co.c.get(`/billing/invoices/${r.body.id}`)).body;
    expect(inv.lines.map((l: any) => [l.quantityMilli, l.unitMinor, l.amountMinor])).toEqual([[4000, 20000, 80000], [1000, 27500, 27500]]); // 240 min = 4.000 h; 25,000 +10%
    expect(inv.invoice).toMatchObject({ subtotalMinor: 107500, taxMinor: 15050, totalMinor: 122550, status: 'DRAFT' });
    const billed = await app.deps.db.withTenant(w.co.t.id, ({ trx }) => trx.selectFrom('time_entries').select(['id', 'billed_invoice_id']).execute());
    expect(Object.fromEntries(billed.map((b: any) => [b.id, b.billed_invoice_id]))).toEqual({ [w.ids.t1]: r.body.id, [w.ids.t2]: r.body.id, [w.ids.t3]: null });
  });
  it('nothing is billed twice: a second run finds nothing, and two parallel runs produce one invoice', async () => {
    const w = await work();
    const res = await Promise.all([clone(w.co), clone(w.co), clone(w.co)].map((k) => k.post('/billing/invoices/from-project', { projectId: w.projectId, hourlyRateMinor: 20000 }, { headers: idem() })));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1); expect(res.filter((r) => r.body.error?.code === 'NOTHING_TO_BILL')).toHaveLength(2);
    expect((await fromProject(w.co, w.projectId)).body.error.code).toBe('NOTHING_TO_BILL');
    const inv = await w.co.c.get('/billing/invoices?status=DRAFT'); expect(inv.body.invoices).toHaveLength(1);
  });
  it('deleting the draft or voiding the invoice releases the work for billing again; drafts built from work keep their lines', async () => {
    const w = await work(); const a = await fromProject(w.co, w.projectId);
    const v = (await w.co.c.get(`/billing/invoices/${a.body.id}`)).body.invoice.version;
    expect((await w.co.c.patch(`/billing/invoices/${a.body.id}`, { baseVersion: v, lines: [{ description: 'Edited', quantityMilli: 1000, unitMinor: 1 }] })).body.error.code).toBe('LINES_LOCKED');
    expect((await w.co.c.patch(`/billing/invoices/${a.body.id}`, { baseVersion: v, memo: 'Milestone 1' })).status).toBe(200); // header edits are fine
    expect((await w.co.c.del(`/billing/invoices/${a.body.id}`)).status).toBe(204);
    const b = await fromProject(w.co, w.projectId); expect(b.status).toBe(201);
    await issue(w.co, b.body.id); expect((await w.co.c.post(`/billing/invoices/${b.body.id}/void`, {}, { headers: idem() })).status).toBe(200);
    expect((await fromProject(w.co, w.projectId)).status).toBe(201); // free again after the void
  });
  it('requires an hourly rate when billing time, and supports expenses-only invoices', async () => {
    const w = await work();
    expect((await w.co.c.post('/billing/invoices/from-project', { projectId: w.projectId }, { headers: idem() })).status).toBe(400);
    const r = await w.co.c.post('/billing/invoices/from-project', { projectId: w.projectId, includeTime: false }, { headers: idem() });
    expect(r.body).toMatchObject({ timeEntries: 0, expenses: 1 });
  });
});

describe('access control and reporting', () => {
  it('billing is finance-only: staff are refused, an admin can read but not write, an accountant has full access', async () => {
    const { co, clientId } = await ready(); const inv = (await draft(co, clientId)).body.id;
    const emp = await member(app, own, co, 'Sam Staff'); const adm = await member(app, own, co, 'Ada Admin', 'Admin'); const acc = await member(app, own, co, 'Ann Accountant', 'Accountant');
    for (const k of [emp.k]) { expect((await k.get('/billing/invoices')).body.error.code).toBe('PERMISSION_DENIED'); expect((await k.get(`/billing/invoices/${inv}`)).status).toBe(403); }
    expect((await adm.k.get('/billing/invoices')).status).toBe(200);
    expect((await adm.k.post('/billing/invoices', { clientId, currency: 'EGP', lines: LINES }, { headers: idem() })).body.error.code).toBe('PERMISSION_DENIED');
    expect((await adm.k.post(`/billing/invoices/${inv}/issue`, {}, { headers: idem() })).status).toBe(403);
    expect((await acc.k.post(`/billing/invoices/${inv}/issue`, {}, { headers: idem() })).status).toBe(200);
    expect((await acc.k.get('/billing/summary')).status).toBe(200);
  });
  it("another company cannot see, issue, pay or credit this company's invoices", async () => {
    const A = await ready(); const B = await ready(); const id = (await draft(A.co, A.clientId)).body.id; await issue(A.co, id);
    expect((await B.co.c.get(`/billing/invoices/${id}`)).status).toBe(404);
    for (const [path, body] of [[`/issue`, {}], [`/payments`, { amountMinor: 1, paidOn: '2026-11-20', method: 'CASH' }], [`/void`, {}], [`/credit-note`, { lines: LINES }]] as const) {
      expect((await B.co.c.post(`/billing/invoices/${id}${path}`, body, { headers: idem() })).status, path).toBe(404);
    }
    expect((await B.co.c.get('/billing/invoices')).body.invoices).toHaveLength(0);
    const aSummary = (await A.co.c.get('/billing/summary')).body.currencies.EGP.outstandingMinor; expect(aSummary).toBe(TOTAL);
  });
  it('receivables aging buckets overdue amounts per currency and ignores paid and voided invoices', async () => {
    const { co, clientId } = await ready(); const d = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    const mkInv = async (due: string, unit: number) => { const id = (await draft(co, clientId, { taxBp: 0, dueDate: due, lines: [{ description: 'Fees', quantityMilli: 1000, unitMinor: unit }] })).body.id; await issue(co, id); return id; };
    await mkInv(d(10), 1000); await mkInv(d(-5), 2000); await mkInv(d(-45), 3000); await mkInv(d(-75), 4000); await mkInv(d(-200), 5000);
    const paid = await mkInv(d(-3), 9999); await pay(co, paid, 9999);
    const voided = await mkInv(d(-3), 7777); await co.c.post(`/billing/invoices/${voided}/void`, {}, { headers: idem() });
    expect((await co.c.get('/billing/summary')).body.currencies.EGP).toEqual({ outstandingMinor: 15000, overdueMinor: 14000, buckets: { current: 1000, '1-30': 2000, '31-60': 3000, '61-90': 4000, '90+': 5000 } });
  });
  it('writes stop when the licence is read-only; reads continue', async () => {
    const { t, c } = await newTenant(app, own); const now = Date.now();
    await app.deps.db.platform.insertInto('subscriptions').values({ tenant_id: t.id, kind: 'MANUAL', plan_name: 'x', price_minor: 1, currency: 'EGP', max_users: 5, months: 3, starts_at: new Date(now - 95 * 86400000), expires_at: new Date(now - 2 * 86400000) }).execute();
    expect((await c.get('/billing/invoices')).status).toBe(200);
    expect((await c.post('/billing/invoices', { clientId: uuidv7(), currency: 'EGP', lines: LINES }, { headers: idem() })).body.error.code).toBe('LICENSE_READ_ONLY');
    void uniq; void URL;
  });
});
