import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { Client, activate, makePlan, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe('finance reports', () => {
  it('summary compares with the previous period, receivables are aged, the forecast places money by week; staff without finance see nothing', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    const clientId = uuidv7(); expect((await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: clientId, data: { name: 'Aging Client' } }] })).body.results[0].status).toBe('APPLIED');
    // this month: 1000 income + 400 expense; previous equal range (the 30 days before): 200 income
    await c.post('/finance/entries', { kind: 'INCOME', category: 'Consulting', amountMinor: 100_000, currency: 'EGP', date: day(-5) }, { headers: { 'idempotency-key': uuidv7() } });
    await c.post('/finance/entries', { kind: 'EXPENSE', category: 'Rent', amountMinor: 40_000, currency: 'EGP', date: day(-4) }, { headers: { 'idempotency-key': uuidv7() } });
    await c.post('/finance/entries', { kind: 'INCOME', category: 'Consulting', amountMinor: 20_000, currency: 'EGP', date: day(-40) }, { headers: { 'idempotency-key': uuidv7() } });
    const s = (await c.get(`/finance/summary?from=${day(-29)}&to=${day(0)}`)).body.currencies.EGP;
    expect(s.totals).toMatchObject({ otherIncome: 100_000, generalExpenses: 40_000, expenses: 40_000, profit: 60_000 }); expect(s.previous).toMatchObject({ otherIncome: 20_000, profit: 20_000 });
    expect(s.byCategory[0]).toEqual({ category: 'Rent', amountMinor: 40_000 });
    expect((await c.get(`/finance/summary?from=${day(0)}&to=${day(-3)}`)).status).toBe(400); // to < from
    expect((await c.get('/finance/summary?from=2020-01-01&to=2026-12-31')).status).toBe(400); // too long
    // receivables: one invoice 45 days late (600 open after a 100 payment), one not yet due
    await app.deps.db.withTenant(t.id, async ({ trx }) => {
      const mk = async (num: string, due: string, total: number) => { const id = uuidv7(); await sql`insert into invoices (id, tenant_id, status, number, client_id, currency, issue_date, due_date, subtotal_minor, tax_minor, total_minor) values (${id}, ${t.id}, 'ISSUED', ${num}, ${clientId}, 'EGP', ${day(-60)}, ${due}, ${total}, 0, ${total})`.execute(trx); return id; };
      const late = await mk('INV-T-1', day(-45), 70_000); await mk('INV-T-2', day(10), 50_000);
      await sql`insert into invoice_payments (tenant_id, invoice_id, amount_minor, paid_on, method) values (${t.id}, ${late}, 10_000, ${day(-20)}, 'BANK')`.execute(trx);
    });
    const r = (await c.get('/finance/receivables')).body.currencies.EGP;
    expect(r.buckets).toMatchObject({ d31_60: 60_000, notDue: 50_000 }); expect(r.totalMinor).toBe(110_000); expect(r.overdue[0]).toMatchObject({ number: 'INV-T-1', openMinor: 60_000 }); expect(r.clients[0].client).toBe('Aging Client');
    const st = (await c.get(`/billing/statement?clientId=${clientId}`)).body; expect(st.client.name).toBe('Aging Client'); expect(st.invoices).toHaveLength(2); expect(st.totals.EGP).toMatchObject({ invoiced: 120_000, paid: 10_000, open: 110_000 }); expect(st.payments).toHaveLength(1);
    expect(r.clients[0].clientId).toBe(clientId);
    const fc = (await c.get('/finance/forecast')).body.currencies.EGP;
    expect(fc.inflow[0]).toBe(60_000); expect(fc.inflow[1]).toBe(50_000); expect(fc.totalIn).toBe(110_000); expect(fc.cumulative).toHaveLength(13);
    const csv = await c.get('/export/finance'); expect(csv.status).toBe(200); expect(String(csv.headers['content-type'])).toContain('text/csv'); expect(csv.raw.body).toContain('Consulting');
    // an employee has no finance permission
    expect((await new Client(app, t.slug).get('/finance/summary?from=2026-01-01&to=2026-01-31')).status).toBe(401);
  });
});
