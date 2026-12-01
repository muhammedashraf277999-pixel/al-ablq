// Finance reports: any date range with a comparison to the previous equal range, receivables ageing, and a 13-week cash-movement forecast.
// Same permissions as the finance screen; payroll figures appear only for people who may see payroll.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError } from '../errors.js';
import { parse } from '../validators.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rangeQ = z.object({ from: date, to: date }).strict();
const DAY = 86_400_000;
const ms = (s: string) => Date.parse(s + 'T00:00:00Z');
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const addMonths = (s: string, n: number) => { const d = new Date(ms(s)); const day = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); d.setUTCDate(Math.min(day, last)); return d.toISOString().slice(0, 10); };
const STEP = { MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 } as const;
type Tot = { revenue: number; collected: number; otherIncome: number; projectExpenses: number; generalExpenses: number; payroll: number };
const zero = (): Tot => ({ revenue: 0, collected: 0, otherIncome: 0, projectExpenses: 0, generalExpenses: 0, payroll: 0 });
const add = (t: Tot, k: keyof Tot, v: number) => { t[k] += v; };
const expenses = (t: Tot) => t.projectExpenses + t.generalExpenses + t.payroll;
const finish = (t: Tot) => ({ ...t, expenses: expenses(t), profit: t.revenue + t.otherIncome - expenses(t) });

export async function financeReportRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const view = { preHandler: guard({ perm: ['finance', 'view'], allowReadOnly: true }) };

  async function collect(trx: any, canPayroll: boolean, from: string, to: string) {
    const by = new Map<string, { tot: Tot; months: Record<string, Tot>; cats: Record<string, number> }>();
    const cur = (c: string) => { let x = by.get(c); if (!x) { x = { tot: zero(), months: {}, cats: {} }; by.set(c, x); } return x; };
    const put = (c: string, ym: string, k: keyof Tot, v: number) => { const x = cur(c); add(x.tot, k, v); add((x.months[ym] ??= zero()), k, v); };
    for (const r of (await sql<any>`select currency, to_char(issue_date, 'YYYY-MM') ym, sum(case kind when 'STANDARD' then subtotal_minor else -subtotal_minor end) v from invoices where status in ('ISSUED','PAID') and issue_date between ${from}::date and ${to}::date group by 1, 2`.execute(trx)).rows) put(r.currency, r.ym, 'revenue', Number(r.v));
    for (const r of (await sql<any>`select i.currency, to_char(p.paid_on, 'YYYY-MM') ym, sum(p.amount_minor) v from invoice_payments p join invoices i on i.id = p.invoice_id and i.tenant_id = p.tenant_id where p.paid_on between ${from}::date and ${to}::date group by 1, 2`.execute(trx)).rows) put(r.currency, r.ym, 'collected', Number(r.v));
    for (const r of (await sql<any>`select currency, to_char(spent_on, 'YYYY-MM') ym, category, sum(amount_minor) v from expenses where status = 'APPROVED' and deleted_at is null and spent_on between ${from}::date and ${to}::date group by 1, 2, 3`.execute(trx)).rows) { put(r.currency, r.ym, 'projectExpenses', Number(r.v)); cur(r.currency).cats[r.category] = (cur(r.currency).cats[r.category] ?? 0) + Number(r.v); }
    for (const r of (await sql<any>`select kind, currency, to_char(entry_date, 'YYYY-MM') ym, category, sum(amount_minor) v from finance_entries where deleted_at is null and entry_date between ${from}::date and ${to}::date group by 1, 2, 3, 4`.execute(trx)).rows) {
      if (r.kind === 'INCOME') put(r.currency, r.ym, 'otherIncome', Number(r.v)); else { put(r.currency, r.ym, 'generalExpenses', Number(r.v)); cur(r.currency).cats[r.category] = (cur(r.currency).cats[r.category] ?? 0) + Number(r.v); } }
    if (canPayroll) for (const r of (await sql<any>`select currency, period ym, sum(total_gross_minor) v from payroll_runs where status in ('APPROVED','PAID') and period between ${from.slice(0, 7)} and ${to.slice(0, 7)} group by 1, 2`.execute(trx)).rows) put(r.currency, r.ym, 'payroll', Number(r.v));
    return by;
  }

  f.get('/finance/summary', view, async (req) => {
    const a = req.auth!; const { from, to } = parse(rangeQ, req.query);
    const days = (ms(to) - ms(from)) / DAY + 1; if (!(days >= 1 && days <= 800)) throw new HttpError(400, 'BAD_RANGE');
    const pTo = iso(ms(from) - DAY), pFrom = iso(ms(from) - days * DAY); const canPayroll = a.isOwner || !!a.permissions.payroll?.includes('view');
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const now = await collect(trx, canPayroll, from, to); const prev = await collect(trx, canPayroll, pFrom, pTo);
      const projects = (await sql<any>`select p.code, p.name, i.currency, sum(case i.kind when 'STANDARD' then i.subtotal_minor else -i.subtotal_minor end) revenue,
        coalesce((select sum(e.amount_minor) from expenses e where e.project_id = p.id and e.status = 'APPROVED' and e.deleted_at is null and e.currency = i.currency and e.spent_on between ${from}::date and ${to}::date), 0) cost
        from invoices i join projects p on p.id = i.project_id and p.tenant_id = i.tenant_id where i.status in ('ISSUED','PAID') and i.issue_date between ${from}::date and ${to}::date group by p.id, p.code, p.name, i.currency order by revenue desc limit 10`.execute(trx)).rows;
      const currencies = Object.fromEntries([...now.entries()].map(([c, v]) => {
        const months = Object.entries(v.months).sort(([x], [y]) => (x < y ? -1 : 1)).map(([ym, m]) => ({ ym, ...finish(m) }));
        return [c, { totals: finish(v.tot), previous: finish(prev.get(c)?.tot ?? zero()), months,
          byCategory: Object.entries(v.cats).map(([category, amountMinor]) => ({ category, amountMinor })).sort((x, y) => y.amountMinor - x.amountMinor).slice(0, 8),
          projects: projects.filter((p: any) => p.currency === c).map((p: any) => ({ code: p.code, name: p.name, revenueMinor: Number(p.revenue), costMinor: Number(p.cost) })) }];
      }));
      return { from, to, previousFrom: pFrom, previousTo: pTo, payrollHidden: !canPayroll, currencies };
    });
  });

  f.get('/finance/receivables', view, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const rows = (await sql<any>`select i.id, i.number, i.currency, c.id client_id, c.name client, to_char(coalesce(i.due_date, i.issue_date), 'YYYY-MM-DD') due, (current_date - coalesce(i.due_date, i.issue_date)) late,
          i.total_minor - coalesce((select sum(p.amount_minor) from invoice_payments p where p.invoice_id = i.id), 0) as open
        from invoices i join clients c on c.id = i.client_id and c.tenant_id = i.tenant_id where i.status = 'ISSUED' and i.kind = 'STANDARD'`.execute(trx)).rows.filter((r: any) => Number(r.open) > 0);
      const out: Record<string, any> = {};
      for (const r of rows) {
        const c = (out[r.currency] ??= { buckets: { notDue: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90p: 0 }, total: 0, clients: {} as Record<string, { id: string; v: number }>, invoices: [] as any[] });
        const v = Number(r.open); const late = Number(r.late); const k = late <= 0 ? 'notDue' : late <= 30 ? 'd1_30' : late <= 60 ? 'd31_60' : late <= 90 ? 'd61_90' : 'd90p';
        c.buckets[k] += v; c.total += v; c.clients[r.client] = { id: r.client_id, v: (c.clients[r.client]?.v ?? 0) + v };
        if (late > 0) c.invoices.push({ id: r.id, number: r.number, client: r.client, due: r.due, daysLate: late, openMinor: v });
      }
      return { currencies: Object.fromEntries(Object.entries(out).map(([cur, c]: [string, any]) => [cur, { buckets: c.buckets, totalMinor: c.total,
        clients: Object.entries(c.clients).map(([client, o]: [string, any]) => ({ client, clientId: o.id, openMinor: o.v })).sort((x: any, y: any) => y.openMinor - x.openMinor).slice(0, 8),
        overdue: c.invoices.sort((x: any, y: any) => y.openMinor - x.openMinor).slice(0, 10) }])) };
    });
  });

  // Client statement: every invoice and payment for one client, with what is still owed. Printable from the browser.
  f.get('/billing/statement', { preHandler: guard({ perm: ['billing', 'view'], allowReadOnly: true }) }, async (req) => {
    const a = req.auth!; const { clientId } = parse(z.object({ clientId: z.string().uuid() }).strict(), req.query);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const c = (await sql<any>`select id, name, email, tax_id_enc from clients where id = ${clientId}`.execute(ctx.trx)).rows[0]; if (!c) throw new HttpError(404, 'NOT_FOUND');
      const inv = (await sql<any>`select i.id, i.number, i.kind, i.status, i.currency, to_char(i.issue_date, 'YYYY-MM-DD') issued, to_char(i.due_date, 'YYYY-MM-DD') due, i.total_minor,
          coalesce((select sum(p.amount_minor) from invoice_payments p where p.invoice_id = i.id), 0) paid from invoices i where i.client_id = ${clientId} and i.status in ('ISSUED','PAID') order by i.issue_date, i.number`.execute(ctx.trx)).rows;
      const pay = (await sql<any>`select to_char(p.paid_on, 'YYYY-MM-DD') paid_on, p.amount_minor, p.method, p.reference, i.number, i.currency from invoice_payments p join invoices i on i.id = p.invoice_id and i.tenant_id = p.tenant_id where i.client_id = ${clientId} order by p.paid_on`.execute(ctx.trx)).rows;
      const totals: Record<string, { invoiced: number; paid: number; open: number }> = {};
      const rows = inv.map((r: any) => { const sign = r.kind === 'CREDIT_NOTE' ? -1 : 1; const total = sign * Number(r.total_minor); const paid = sign === 1 ? Number(r.paid) : 0; const t = (totals[r.currency] ??= { invoiced: 0, paid: 0, open: 0 });
        t.invoiced += total; t.paid += paid; t.open += total - paid; return { id: r.id, number: r.number, kind: r.kind, status: r.status, currency: r.currency, issued: r.issued, due: r.due, totalMinor: total, paidMinor: paid, openMinor: total - paid }; });
      return { client: { id: c.id, name: c.name, email: c.email, taxId: c.tax_id_enc ? await ctx.decrypt('taxId', c.tax_id_enc) : null }, invoices: rows,
        payments: pay.map((p: any) => ({ paidOn: p.paid_on, amountMinor: Number(p.amount_minor), method: p.method, reference: p.reference, invoice: p.number, currency: p.currency })), totals, asOf: new Date().toISOString().slice(0, 10) };
    });
  });

  // 13 weekly buckets of expected money in and out. Not a bank balance (the system does not know your cash): it shows movement and the lowest dip.
  f.get('/finance/forecast', view, async (req) => {
    const a = req.auth!; const canPayroll = a.isOwner || !!a.permissions.payroll?.includes('view'); const WEEKS = 13;
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const today = iso(Date.now() - (Date.now() % DAY)); const end = iso(ms(today) + WEEKS * 7 * DAY);
      const wk = (day: string) => Math.min(WEEKS - 1, Math.max(0, Math.floor((ms(day) - ms(today)) / (7 * DAY))));
      const cur: Record<string, { inflow: number[]; outflow: number[]; invoices: number; milestones: number; recurringIn: number; recurringOut: number; payroll: number }> = {};
      const c = (k: string) => (cur[k] ??= { inflow: Array(WEEKS).fill(0), outflow: Array(WEEKS).fill(0), invoices: 0, milestones: 0, recurringIn: 0, recurringOut: 0, payroll: 0 });
      for (const r of (await sql<any>`select i.currency, to_char(coalesce(i.due_date, i.issue_date), 'YYYY-MM-DD') due, i.total_minor - coalesce((select sum(p.amount_minor) from invoice_payments p where p.invoice_id = i.id), 0) as open
        from invoices i where i.status = 'ISSUED' and i.kind = 'STANDARD'`.execute(trx)).rows) { const v = Number(r.open); if (v > 0 && r.due <= end) { c(r.currency).inflow[wk(r.due)] += v; c(r.currency).invoices += v; } }
      for (const r of (await sql<any>`select currency, to_char(due_on, 'YYYY-MM-DD') due, amount_minor from payment_milestones where collected_on is null and due_on <= ${end}::date`.execute(trx)).rows) { c(r.currency).inflow[wk(r.due)] += Number(r.amount_minor); c(r.currency).milestones += Number(r.amount_minor); }
      for (const r of (await sql<any>`select r.kind, r.currency, r.amount_minor, r.every, to_char(r.start_on, 'YYYY-MM-DD') s, to_char(r.end_on, 'YYYY-MM-DD') e,
          (select to_char(max(entry_date), 'YYYY-MM-DD') from finance_entries where recurring_id = r.id) as last from recurring_items r where r.active`.execute(trx)).rows) {
        const step = STEP[r.every as keyof typeof STEP]; let due = r.last ? addMonths(r.last, step) : r.s;
        for (let k = 0; k < 60 && due <= end && (!r.e || due <= r.e); k++, due = addMonths(due, step)) {
          if (due < today) continue; const v = Number(r.amount_minor);
          if (r.kind === 'INCOME') { c(r.currency).inflow[wk(due)] += v; c(r.currency).recurringIn += v; } else { c(r.currency).outflow[wk(due)] += v; c(r.currency).recurringOut += v; } }
      }
      if (canPayroll) { const last = (await sql<any>`select currency, total_gross_minor from payroll_runs where status in ('APPROVED','PAID') order by period desc limit 1`.execute(trx)).rows[0];
        if (last) for (let m = 0; m < 4; m++) { const eom = iso(Date.UTC(new Date(ms(today)).getUTCFullYear(), new Date(ms(today)).getUTCMonth() + m + 1, 0)); if (eom >= today && eom <= end) { c(last.currency).outflow[wk(eom)] += Number(last.total_gross_minor); c(last.currency).payroll += Number(last.total_gross_minor); } } }
      return { from: today, to: end, payrollHidden: !canPayroll, weeks: WEEKS, currencies: Object.fromEntries(Object.entries(cur).map(([k, v]) => { let run = 0, low = 0; const net = v.inflow.map((x, i) => { run += x - v.outflow[i]; low = Math.min(low, run); return run; });
        return [k, { ...v, cumulative: net, lowestMinor: low, totalIn: v.inflow.reduce((s, x) => s + x, 0), totalOut: v.outflow.reduce((s, x) => s + x, 0) }]; })) };
    });
  });
}
