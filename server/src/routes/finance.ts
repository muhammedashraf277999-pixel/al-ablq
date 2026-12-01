// Company finance (income, expenses, recurring items, profit overview) and payroll. Visible only to people who hold the finance / payroll permissions
// (the owner, and the Admin role by default). Salary figures are encrypted with the company key and every read of them is audited.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AuthCtx, Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import type { TenantCtx } from '../db.js';
import { HttpError, conflict, forbidden, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { notify } from '../notify.js';

const money = z.number().int().min(0).max(999_999_999_999);
const posMoney = money.min(1);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((x) => !Number.isNaN(Date.parse(x)), 'invalid date');
const cur = z.string().regex(/^[A-Z]{3}$/);
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const idParam = z.object({ id: uuid }).strict();
const entryBody = z.object({ kind: z.enum(['INCOME', 'EXPENSE']), category: z.string().trim().min(2).max(60), amountMinor: posMoney, currency: cur, date, description: z.string().trim().max(500).optional(), projectId: uuid.optional() }).strict();
const listQ = z.object({ from: date.optional(), to: date.optional(), kind: z.enum(['INCOME', 'EXPENSE']).optional() }).strict();
const recBody = z.object({ kind: z.enum(['INCOME', 'EXPENSE']), name: z.string().trim().min(2).max(120), category: z.string().trim().min(2).max(60), amountMinor: posMoney, currency: cur, every: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']), startOn: date, endOn: date.optional() }).strict();
const recPatch = z.object({ active: z.boolean().optional(), amountMinor: posMoney.optional(), endOn: date.nullable().optional() }).strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');
const yearQ = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }).strict();
const terms = z.object({ type: z.enum(['MONTHLY', 'HOURLY']), baseMinor: money.default(0), hourlyMinor: money.default(0), allowances: z.array(z.object({ name: z.string().trim().min(2).max(60), amountMinor: posMoney })).max(10).default([]) }).strict()
  .refine((t) => (t.type === 'MONTHLY' ? t.baseMinor > 0 : t.hourlyMinor > 0), 'a salary or hourly rate is required');
const compBody = z.object({ effectiveFrom: date, terms }).strict();
const settingsBody = z.object({ currency: cur, deductions: z.array(z.object({ name: z.string().trim().min(2).max(60), bp: z.number().int().min(1).max(5000) }).strict()).max(10) }).strict();
const runBody = z.object({ period }).strict();
const linePatch = z.object({ bonusMinor: money.optional(), extraDeductionMinor: money.optional(), note: z.string().trim().max(200).optional() }).strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');

const todayStr = () => new Date().toISOString().slice(0, 10);
/** Date + n months, clamping the day (31 Jan + 1 month = 28/29 Feb). */
function addMonths(d: string, n: number) { const [y, m, day] = d.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1 + n, 1)); const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate(); t.setUTCDate(Math.min(day, last)); return t.toISOString().slice(0, 10); }
const STEP = { MONTHLY: 1, QUARTERLY: 3, YEARLY: 12 } as const;
const periodEnd = (p: string) => { const [y, m] = p.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

interface Detail { type: 'MONTHLY' | 'HOURLY'; baseMinor: number; hourlyMinor: number; minutes: number; allowances: { name: string; amountMinor: number }[]; bonusMinor: number; extraDeductionMinor: number; note?: string;
  deductions: { name: string; bp: number; amountMinor: number }[]; basisMinor: number; grossMinor: number; netMinor: number }
/** The single place payroll arithmetic happens: integer minor units, each deduction rounded half up. */
export function computeLine(d: Omit<Detail, 'deductions' | 'basisMinor' | 'grossMinor' | 'netMinor'>, rules: { name: string; bp: number }[]): Detail {
  const basis = d.type === 'MONTHLY' ? d.baseMinor : Math.floor((d.hourlyMinor * d.minutes + 30) / 60);
  const gross = basis + d.allowances.reduce((s, a) => s + a.amountMinor, 0) + d.bonusMinor;
  const deductions = rules.map((r) => ({ name: r.name, bp: r.bp, amountMinor: Math.floor((gross * r.bp + 5000) / 10000) }));
  const net = Math.max(0, gross - deductions.reduce((s, x) => s + x.amountMinor, 0) - d.extraDeductionMinor);
  return { ...d, basisMinor: basis, grossMinor: gross, netMinor: net, deductions };
}

export async function financeRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const fin = (act: 'view' | 'create' | 'edit' | 'export') => ({ preHandler: guard({ perm: ['finance', act], allowReadOnly: act === 'view' || act === 'export' }) });
  const pay = (act: 'view' | 'create' | 'edit') => ({ preHandler: guard({ perm: ['payroll', act], allowReadOnly: act === 'view' }) });
  const enc = (ctx: TenantCtx, o: unknown) => ctx.encrypt('payroll', JSON.stringify(o));
  const dec = async <T>(ctx: TenantCtx, s: string) => JSON.parse(await ctx.decrypt('payroll', s)) as T;

  // ================= income & expenses =================
  f.get('/finance/entries', fin('view'), async (req) => {
    const a = req.auth!; const q = parse(listQ, req.query);
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ entries: (await sql<any>`select e.id, e.kind, e.category, e.amount_minor, e.currency, to_char(e.entry_date, 'YYYY-MM-DD') as entry_date, e.description, e.recurring_id, p.code as project_code
      from finance_entries e left join projects p on p.id = e.project_id and p.tenant_id = e.tenant_id where e.deleted_at is null
      and (${q.kind ?? null}::text is null or e.kind = ${q.kind ?? null}) and e.entry_date >= coalesce(${q.from ?? null}::date, date '1970-01-01') and e.entry_date <= coalesce(${q.to ?? null}::date, date '2999-12-31')
      order by e.entry_date desc, e.created_at desc limit 500`.execute(trx)).rows.map((r: any) => ({ id: r.id, kind: r.kind, category: r.category, amountMinor: Number(r.amount_minor), currency: r.currency, date: r.entry_date, description: r.description, recurring: !!r.recurring_id, projectCode: r.project_code })) }));
  });
  f.post('/finance/entries', fin('create'), async (req, reply) => {
    const a = req.auth!; const b = parse(entryBody, req.body);
    if (b.date > addMonths(todayStr(), 1)) throw new HttpError(400, 'DATE_TOO_FAR');
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      let id: string;
      try { id = (await sql<any>`insert into finance_entries (tenant_id, kind, category, amount_minor, currency, entry_date, description, project_id, created_by)
        values (${a.tenantId}, ${b.kind}, ${b.category}, ${b.amountMinor}, ${b.currency}, ${b.date}, ${b.description ?? null}, ${b.projectId ?? null}, ${a.userId}) returning id`.execute(trx)).rows[0].id; }
      catch (e: any) { if (e?.code === '23503') throw new HttpError(400, 'UNKNOWN_PROJECT'); throw e; }
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'finance.entry_created', entity: 'finance_entry', entityId: id, after: { kind: b.kind, category: b.category, amountMinor: b.amountMinor, currency: b.currency }, ip: a.ip });
      return reply.code(201).send({ id });
    });
  });
  f.delete('/finance/entries/:id', fin('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`update finance_entries set deleted_at = now() where id = ${id} and deleted_at is null returning kind, amount_minor, currency`.execute(trx)).rows[0]; if (!r) throw notFound();
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'finance.entry_deleted', entity: 'finance_entry', entityId: id, before: { kind: r.kind, amountMinor: Number(r.amount_minor), currency: r.currency }, ip: a.ip });
      return { id };
    });
  });

  // ================= recurring items (subscriptions, rent, retainers) =================
  f.get('/finance/recurring', fin('view'), async (req) => d.db.withTenant(req.auth!.tenantId, async ({ trx }) => ({ items: (await sql<any>`select r.*, to_char(r.start_on, 'YYYY-MM-DD') s, to_char(r.end_on, 'YYYY-MM-DD') e,
      (select to_char(max(entry_date), 'YYYY-MM-DD') from finance_entries where recurring_id = r.id) as last from recurring_items r order by r.active desc, r.name`.execute(trx)).rows.map((r: any) => {
    const next = r.last ? addMonths(r.last, STEP[r.every as keyof typeof STEP]) : r.s;
    return { id: r.id, kind: r.kind, name: r.name, category: r.category, amountMinor: Number(r.amount_minor), currency: r.currency, every: r.every, startOn: r.s, endOn: r.e, active: r.active, nextDue: r.active && (!r.e || next <= r.e) ? next : null };
  }) })));
  f.post('/finance/recurring', fin('create'), async (req, reply) => {
    const a = req.auth!; const b = parse(recBody, req.body);
    if (b.endOn && b.endOn < b.startOn) throw new HttpError(400, 'END_BEFORE_START');
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const id = (await sql<any>`insert into recurring_items (tenant_id, kind, name, category, amount_minor, currency, every, start_on, end_on, created_by)
        values (${a.tenantId}, ${b.kind}, ${b.name}, ${b.category}, ${b.amountMinor}, ${b.currency}, ${b.every}, ${b.startOn}, ${b.endOn ?? null}, ${a.userId}) returning id`.execute(trx)).rows[0].id;
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'finance.recurring_created', entity: 'recurring_item', entityId: id, after: b, ip: a.ip });
      return reply.code(201).send({ id });
    });
  });
  f.patch('/finance/recurring/:id', fin('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(recPatch, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const cur = (await sql<any>`select active, amount_minor, to_char(end_on, 'YYYY-MM-DD') e from recurring_items where id = ${id} for update`.execute(trx)).rows[0]; if (!cur) throw notFound();
      await sql`update recurring_items set active = ${b.active ?? cur.active}, amount_minor = ${b.amountMinor ?? cur.amount_minor}, end_on = ${b.endOn === undefined ? cur.e : b.endOn} where id = ${id}`.execute(trx); // past entries keep the old amount
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'finance.recurring_updated', entity: 'recurring_item', entityId: id, after: b, ip: a.ip });
      return { id };
    });
  });
  /** Creates every entry that has fallen due. Safe to call any number of times: the unique index makes each date exist once. */
  f.post('/finance/recurring/run', fin('create'), async (req) => {
    const a = req.auth!; let created = 0;
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      for (const r of (await sql<any>`select id, kind, name, category, amount_minor, currency, every, to_char(start_on, 'YYYY-MM-DD') s, to_char(end_on, 'YYYY-MM-DD') e from recurring_items where active`.execute(trx)).rows) {
        const step = STEP[r.every as keyof typeof STEP]; const today = todayStr();
        for (let k = 0; k < 120; k++) {
          const due = addMonths(r.s, k * step); if (due > today || (r.e && due > r.e)) break;
          const ins = await sql`insert into finance_entries (tenant_id, kind, category, amount_minor, currency, entry_date, description, recurring_id, created_by)
            values (${a.tenantId}, ${r.kind}, ${r.category}, ${r.amount_minor}, ${r.currency}, ${due}, ${r.name}, ${r.id}, ${a.userId}) on conflict do nothing returning id`.execute(trx);
          created += ins.rows.length;
        }
      }
      if (created) await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'finance.recurring_generated', after: { created }, ip: a.ip });
    });
    return { created };
  });

  // ================= overview: revenue, expenses, payroll, profit by month =================
  f.get('/finance/overview', fin('view'), async (req) => {
    const a = req.auth!; const { year = new Date().getUTCFullYear() } = parse(yearQ, req.query);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      type M = { revenue: number; collected: number; otherIncome: number; projectExpenses: number; generalExpenses: number; payroll: number };
      const by: Record<string, M[]> = {}; const month = (c: string) => (by[c] ??= Array.from({ length: 12 }, () => ({ revenue: 0, collected: 0, otherIncome: 0, projectExpenses: 0, generalExpenses: 0, payroll: 0 })));
      const cats: Record<string, Record<string, number>> = {}; const addCat = (c: string, k: string, v: number) => { ((cats[c] ??= {})[k] = ((cats[c] ??= {})[k] ?? 0) + v); };
      for (const r of (await sql<any>`select currency, extract(month from issue_date)::int m, sum(case kind when 'STANDARD' then subtotal_minor else -subtotal_minor end) v from invoices
        where status in ('ISSUED','PAID') and extract(year from issue_date) = ${year} group by 1, 2`.execute(trx)).rows) month(r.currency)[r.m - 1].revenue += Number(r.v);
      for (const r of (await sql<any>`select i.currency, extract(month from p.paid_on)::int m, sum(p.amount_minor) v from invoice_payments p join invoices i on i.id = p.invoice_id and i.tenant_id = p.tenant_id
        where extract(year from p.paid_on) = ${year} group by 1, 2`.execute(trx)).rows) month(r.currency)[r.m - 1].collected += Number(r.v);
      for (const r of (await sql<any>`select currency, extract(month from spent_on)::int m, category, sum(amount_minor) v from expenses where status = 'APPROVED' and deleted_at is null and extract(year from spent_on) = ${year} group by 1, 2, 3`.execute(trx)).rows) { month(r.currency)[r.m - 1].projectExpenses += Number(r.v); addCat(r.currency, r.category, Number(r.v)); }
      for (const r of (await sql<any>`select kind, currency, extract(month from entry_date)::int m, category, sum(amount_minor) v from finance_entries where deleted_at is null and extract(year from entry_date) = ${year} group by 1, 2, 3, 4`.execute(trx)).rows) {
        if (r.kind === 'INCOME') month(r.currency)[r.m - 1].otherIncome += Number(r.v); else { month(r.currency)[r.m - 1].generalExpenses += Number(r.v); addCat(r.currency, r.category, Number(r.v)); } }
      if (a.isOwner || a.permissions.payroll?.includes('view')) // payroll totals are shown only to people who may see payroll
        for (const r of (await sql<any>`select currency, substr(period, 6)::int m, total_gross_minor v from payroll_runs where status in ('APPROVED','PAID') and substr(period, 1, 4) = ${String(year)}`.execute(trx)).rows) { month(r.currency)[r.m - 1].payroll += Number(r.v); addCat(r.currency, 'Payroll', Number(r.v)); }
      const projects = (await sql<any>`select p.code, p.name, i.currency, sum(case i.kind when 'STANDARD' then i.subtotal_minor else -i.subtotal_minor end) revenue,
        coalesce((select sum(e.amount_minor) from expenses e where e.project_id = p.id and e.status = 'APPROVED' and e.deleted_at is null and e.currency = i.currency), 0) cost
        from invoices i join projects p on p.id = i.project_id and p.tenant_id = i.tenant_id where i.status in ('ISSUED','PAID') and extract(year from i.issue_date) = ${year} group by p.id, p.code, p.name, i.currency order by revenue desc limit 10`.execute(trx)).rows;
      const currencies = Object.fromEntries(Object.entries(by).map(([c, months]) => {
        const rows = months.map((m, i) => ({ month: i + 1, ...m, expenses: m.projectExpenses + m.generalExpenses + m.payroll, profit: m.revenue + m.otherIncome - m.projectExpenses - m.generalExpenses - m.payroll }));
        const sum = (k: keyof M) => months.reduce((s, m) => s + m[k], 0); const expenses = sum('projectExpenses') + sum('generalExpenses') + sum('payroll');
        return [c, { months: rows, totals: { revenue: sum('revenue'), collected: sum('collected'), otherIncome: sum('otherIncome'), projectExpenses: sum('projectExpenses'), generalExpenses: sum('generalExpenses'), payroll: sum('payroll'), expenses, profit: sum('revenue') + sum('otherIncome') - expenses },
          byCategory: Object.entries(cats[c] ?? {}).map(([category, amountMinor]) => ({ category, amountMinor })).sort((x, y) => y.amountMinor - x.amountMinor).slice(0, 8),
          projects: projects.filter((p: any) => p.currency === c).map((p: any) => ({ code: p.code, name: p.name, revenueMinor: Number(p.revenue), costMinor: Number(p.cost) })) }];
      }));
      return { year, currencies };
    });
  });

  // ================= payroll =================
  f.get('/payroll/settings', pay('view'), async (req) => d.db.withTenant(req.auth!.tenantId, async ({ trx }) => { const r = (await sql<any>`select currency, deductions from payroll_settings`.execute(trx)).rows[0]; return { currency: r?.currency ?? 'EGP', deductions: r?.deductions ?? [] }; }));
  f.put('/payroll/settings', pay('edit'), async (req) => {
    const a = req.auth!; const b = parse(settingsBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`insert into payroll_settings (tenant_id, currency, deductions) values (${a.tenantId}, ${b.currency}, ${JSON.stringify(b.deductions)}::jsonb) on conflict (tenant_id) do update set currency = excluded.currency, deductions = excluded.deductions, updated_at = now()`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payroll.settings_changed', after: b, ip: a.ip });
      return b;
    });
  });
  f.get('/payroll/compensation', pay('view'), async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const rows = (await sql<any>`select distinct on (u.id) u.id as user_id, u.full_name, u.status, to_char(c.effective_from, 'YYYY-MM-DD') as eff, c.terms_enc from users u
        left join compensation c on c.user_id = u.id and c.tenant_id = u.tenant_id and c.effective_from <= current_date where u.status = 'ACTIVE' order by u.id, c.effective_from desc nulls last`.execute(ctx.trx)).rows;
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payroll.compensation_viewed', ip: a.ip });
      return { people: await Promise.all(rows.map(async (r: any) => ({ userId: r.user_id, name: r.full_name, effectiveFrom: r.eff, terms: r.terms_enc ? await dec(ctx, r.terms_enc) : null }))) };
    });
  });
  f.put('/payroll/compensation/:id', pay('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(compBody, req.body);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      if (!(await sql`select 1 from users where id = ${id} and status = 'ACTIVE'`.execute(ctx.trx)).rows.length) throw notFound();
      await sql`insert into compensation (tenant_id, user_id, effective_from, terms_enc, created_by) values (${a.tenantId}, ${id}, ${b.effectiveFrom}, ${await enc(ctx, b.terms)}, ${a.userId})`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payroll.compensation_set', entity: 'user', entityId: id, after: { effectiveFrom: b.effectiveFrom }, ip: a.ip }); // the amounts themselves never go into the audit log
      return { userId: id };
    });
  });

  f.get('/payroll/runs', pay('view'), async (req) => d.db.withTenant(req.auth!.tenantId, async ({ trx }) => ({ runs: (await sql<any>`select id, period, currency, status, total_gross_minor, total_net_minor, (select count(*) from payroll_lines l where l.run_id = r.id) n from payroll_runs r order by period desc limit 60`.execute(trx)).rows
    .map((r: any) => ({ id: r.id, period: r.period, currency: r.currency, status: r.status, grossMinor: Number(r.total_gross_minor), netMinor: Number(r.total_net_minor), people: Number(r.n) })) })));
  f.post('/payroll/runs', pay('create'), async (req, reply) => {
    const a = req.auth!; const { period: p } = parse(runBody, req.body);
    if (p > todayStr().slice(0, 7)) throw new HttpError(400, 'PERIOD_IN_FUTURE');
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const st = (await sql<any>`select currency, deductions from payroll_settings`.execute(ctx.trx)).rows[0] ?? { currency: 'EGP', deductions: [] };
      const people = (await sql<any>`select distinct on (u.id) u.id, c.terms_enc from users u join compensation c on c.user_id = u.id and c.tenant_id = u.tenant_id and c.effective_from <= ${periodEnd(p)}::date
        where u.status = 'ACTIVE' order by u.id, c.effective_from desc`.execute(ctx.trx)).rows;
      if (!people.length) throw new HttpError(400, 'NO_COMPENSATION');
      let run: string;
      try { run = (await sql<any>`insert into payroll_runs (tenant_id, period, currency, created_by) values (${a.tenantId}, ${p}, ${st.currency}, ${a.userId}) returning id`.execute(ctx.trx)).rows[0].id; }
      catch (e: any) { if (e?.code === '23505') throw conflict('PERIOD_EXISTS'); throw e; }
      let gross = 0, net = 0;
      for (const x of people) {
        const t = await dec<any>(ctx, x.terms_enc);
        const minutes = t.type === 'HOURLY' ? Number((await sql<any>`select coalesce(sum(minutes), 0) m from time_entries where user_id = ${x.id} and status = 'APPROVED' and deleted_at is null and to_char(work_date, 'YYYY-MM') = ${p}`.execute(ctx.trx)).rows[0].m) : 0;
        const line = computeLine({ type: t.type, baseMinor: t.baseMinor, hourlyMinor: t.hourlyMinor, minutes, allowances: t.allowances ?? [], bonusMinor: 0, extraDeductionMinor: 0 }, st.deductions);
        await sql`insert into payroll_lines (tenant_id, run_id, user_id, detail_enc) values (${a.tenantId}, ${run}, ${x.id}, ${await enc(ctx, line)})`.execute(ctx.trx);
        gross += line.grossMinor; net += line.netMinor;
      }
      await sql`update payroll_runs set total_gross_minor = ${gross}, total_net_minor = ${net} where id = ${run}`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payroll.run_created', entity: 'payroll_run', entityId: run, after: { period: p, people: people.length }, ip: a.ip });
      return reply.code(201).send({ id: run });
    });
  });
  const loadRun = async (ctx: TenantCtx, id: string) => {
    const r = (await sql<any>`select * from payroll_runs where id = ${id}`.execute(ctx.trx)).rows[0]; if (!r) throw notFound();
    const lines = (await sql<any>`select l.id, l.user_id, l.detail_enc, u.full_name from payroll_lines l join users u on u.id = l.user_id and u.tenant_id = l.tenant_id where l.run_id = ${id} order by u.full_name`.execute(ctx.trx)).rows;
    return { r, lines: await Promise.all(lines.map(async (l: any) => ({ id: l.id, userId: l.user_id, name: l.full_name, ...(await dec<Detail>(ctx, l.detail_enc)) }))) };
  };
  f.get('/payroll/runs/:id', pay('view'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const { r, lines } = await loadRun(ctx, id);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payroll.run_viewed', entity: 'payroll_run', entityId: id, ip: a.ip });
      return { run: { id: r.id, period: r.period, currency: r.currency, status: r.status, grossMinor: Number(r.total_gross_minor), netMinor: Number(r.total_net_minor), createdBy: r.created_by }, lines };
    });
  });
  f.patch('/payroll/runs/:id/lines/:lineId', pay('edit'), async (req) => {
    const a = req.auth!; const { id, lineId } = parse(z.object({ id: uuid, lineId: uuid }).strict(), req.params); const b = parse(linePatch, req.body);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const run = (await sql<any>`select status from payroll_runs where id = ${id} for update`.execute(ctx.trx)).rows[0]; if (!run) throw notFound(); if (run.status !== 'DRAFT') throw conflict('RUN_LOCKED');
      const st = (await sql<any>`select deductions from payroll_settings`.execute(ctx.trx)).rows[0] ?? { deductions: [] };
      const l = (await sql<any>`select detail_enc from payroll_lines where id = ${lineId} and run_id = ${id} for update`.execute(ctx.trx)).rows[0]; if (!l) throw notFound();
      const cur = await dec<Detail>(ctx, l.detail_enc);
      const next = computeLine({ type: cur.type, baseMinor: cur.baseMinor, hourlyMinor: cur.hourlyMinor, minutes: cur.minutes, allowances: cur.allowances, bonusMinor: b.bonusMinor ?? cur.bonusMinor, extraDeductionMinor: b.extraDeductionMinor ?? cur.extraDeductionMinor, note: b.note ?? cur.note }, st.deductions);
      await sql`update payroll_lines set detail_enc = ${await enc(ctx, next)} where id = ${lineId}`.execute(ctx.trx);
      const all = await Promise.all((await sql<any>`select detail_enc from payroll_lines where run_id = ${id}`.execute(ctx.trx)).rows.map((x: any) => dec<Detail>(ctx, x.detail_enc)));
      await sql`update payroll_runs set total_gross_minor = ${all.reduce((s, x) => s + x.grossMinor, 0)}, total_net_minor = ${all.reduce((s, x) => s + x.netMinor, 0)} where id = ${id}`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payroll.line_adjusted', entity: 'payroll_run', entityId: id, ip: a.ip });
      return { grossMinor: next.grossMinor, netMinor: next.netMinor };
    });
  });
  const move = (to: 'APPROVED' | 'PAID') => async (req: any) => {
    const a = req.auth as AuthCtx; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const r = (await sql<any>`select status, period, created_by from payroll_runs where id = ${id} for update`.execute(ctx.trx)).rows[0]; if (!r) throw notFound();
      if (r.status !== (to === 'APPROVED' ? 'DRAFT' : 'APPROVED')) throw conflict('INVALID_TRANSITION');
      if (to === 'APPROVED' && r.created_by === a.userId && !a.isOwner) throw forbidden('CANNOT_APPROVE_OWN_RUN'); // a second pair of eyes, unless the owner is the only one
      await sql`update payroll_runs set status = ${to}, approved_by = ${to === 'APPROVED' ? a.userId : sql`approved_by`}, approved_at = ${to === 'APPROVED' ? sql`now()` : sql`approved_at`}, paid_at = ${to === 'PAID' ? sql`now()` : sql`paid_at`} where id = ${id}`.execute(ctx.trx);
      if (to === 'APPROVED') for (const l of (await sql<any>`select user_id from payroll_lines where run_id = ${id}`.execute(ctx.trx)).rows) await notify(ctx.trx, a.tenantId, [l.user_id], { kind: 'payroll.payslip', title: `Payslip ${r.period} is ready`, link: '/payslips' });
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: to === 'APPROVED' ? 'payroll.run_approved' : 'payroll.run_paid', entity: 'payroll_run', entityId: id, ip: a.ip });
      return { id, status: to };
    });
  };
  f.post('/payroll/runs/:id/approve', pay('edit'), move('APPROVED'));
  f.post('/payroll/runs/:id/pay', pay('edit'), move('PAID'));
  f.delete('/payroll/runs/:id', pay('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`select status from payroll_runs where id = ${id} for update`.execute(trx)).rows[0]; if (!r) throw notFound(); if (r.status !== 'DRAFT') throw conflict('RUN_LOCKED');
      await sql`delete from payroll_lines where run_id = ${id}`.execute(trx); await sql`delete from payroll_runs where id = ${id}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payroll.run_deleted', entity: 'payroll_run', entityId: id, ip: a.ip });
      return { id };
    });
  });

  // Everyone can read their OWN approved payslips; nothing else about payroll.
  f.get('/me/payslips', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const rows = (await sql<any>`select r.period, r.currency, r.status, l.detail_enc from payroll_lines l join payroll_runs r on r.id = l.run_id and r.tenant_id = l.tenant_id where l.user_id = ${a.userId} and r.status in ('APPROVED','PAID') order by r.period desc limit 36`.execute(ctx.trx)).rows;
      return { payslips: await Promise.all(rows.map(async (r: any) => { const x = await dec<Detail>(ctx, r.detail_enc); return { period: r.period, currency: r.currency, status: r.status, ...x }; })) };
    });
  });
}
