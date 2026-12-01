// Office-level features: editable option lists, the contract payment schedule, the dashboard summary, team workload and the JSON backup.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { jsonb } from '../db.js';
import { can } from '../sync.js';

// ---------- option lists ----------
export interface Item { id: string; label: string; labelEn?: string }
const D = (pairs: [string, string, string][]): Item[] => pairs.map(([id, label, labelEn]) => ({ id, label, labelEn }));
export const DEFAULT_LISTS: Record<string, Item[]> = {
  project_phase: D([['tender', 'المناقصة', 'Tender'], ['preliminary', 'التصميم المبدئي', 'Preliminary design'], ['final_design', 'التصميم التنفيذي', 'Final design'], ['site', 'التنفيذ بالموقع', 'Site execution'], ['handover', 'التسليم', 'Handover']]),
  project_specialty: D([['architecture', 'معماري', 'Architecture'], ['structural', 'إنشائي', 'Structural'], ['mep', 'كهروميكانيكا', 'MEP'], ['supervision', 'إشراف', 'Supervision']]),
  project_type: D([['villa', 'فيلا', 'Villa'], ['residential', 'سكني', 'Residential'], ['commercial', 'تجاري', 'Commercial'], ['industrial', 'صناعي', 'Industrial'], ['educational', 'تعليمي', 'Educational'], ['renovation', 'ترميم', 'Renovation'], ['infrastructure', 'بنية تحتية', 'Infrastructure'], ['interior', 'تصميم داخلي', 'Interior']]),
  staff_title: D([['t_arch', 'مهندس معماري', 'Architect'], ['t_struct', 'مهندس إنشائي', 'Structural engineer'], ['t_elec', 'مهندس كهرباء', 'Electrical engineer'], ['t_mech', 'مهندس ميكانيكا', 'Mechanical engineer'], ['t_site', 'مهندس موقع', 'Site engineer'], ['t_survey', 'مهندس مساحة', 'Surveyor'], ['t_pm', 'مدير مشروع', 'Project manager'], ['t_acc', 'محاسب', 'Accountant']]),
  document_type: D([['contract', 'عقد', 'Contract'], ['drawings', 'مخططات', 'Drawings'], ['ipc', 'مستخلص', 'Payment certificate'], ['report', 'تقرير', 'Report'], ['letters', 'مراسلات', 'Correspondence']]),
  expense_category: D([['e_transport', 'مواصلات', 'Transport'], ['e_print', 'مطبوعات', 'Printing'], ['e_tools', 'أدوات', 'Tools'], ['e_rent', 'إيجار', 'Rent'], ['e_hosp', 'ضيافة', 'Hospitality'], ['e_other', 'أخرى', 'Other']]),
};
/** Lists whose values are stored on records by item id: removing an item that records use is refused. */
const USAGE: Record<string, string> = { project_phase: 'select phase as v, count(*) as c from projects where deleted_at is null and phase is not null group by 1', project_specialty: 'select specialty as v, count(*) as c from projects where deleted_at is null and specialty is not null group by 1',
  project_type: 'select project_type as v, count(*) as c from projects where deleted_at is null and project_type is not null group by 1', document_type: "select doc_type as v, count(*) as c from documents where status = 'READY' and doc_type is not null group by 1" };
const keyParam = z.object({ key: z.enum(['project_phase', 'project_specialty', 'project_type', 'staff_title', 'document_type', 'expense_category']) }).strict();
const itemsBody = z.object({ items: z.array(z.object({ id: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(), label: z.string().trim().min(1).max(60), labelEn: z.string().trim().max(60).optional() }).strict()).min(1).max(60) }).strict();

// ---------- payments ----------
const money = z.number().int().min(1).max(999_999_999_999_999);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((x) => !Number.isNaN(Date.parse(x)), 'invalid date');
const idParam = z.object({ id: uuid }).strict();
const milestone = z.object({ title: z.string().trim().min(2).max(160), amountMinor: money, dueOn: date }).strict();
const createM = milestone.extend({ projectId: uuid, seq: z.number().int().min(1).max(500).optional() }).strict();
const scheduleBody = z.object({ projectId: uuid, installments: z.array(milestone).min(1).max(60) }).strict();
const patchM = milestone.partial().extend({ note: z.string().trim().max(500).nullable().optional() }).strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');
const collectBody = z.object({ collectedOn: date, method: z.enum(['CASH', 'BANK', 'CARD', 'WALLET', 'CHEQUE', 'OTHER']), reference: z.string().trim().max(120).optional() }).strict();
const listQ = z.object({ status: z.enum(['OVERDUE', 'DUE_SOON', 'SCHEDULED', 'COLLECTED', 'OPEN']).optional(), projectId: uuid.optional(), from: date.optional(), to: date.optional() }).strict();
const STATUS = sql`case when m.collected_on is not null then 'COLLECTED' when m.due_on < current_date then 'OVERDUE' when m.due_on <= current_date + 7 then 'DUE_SOON' else 'SCHEDULED' end`;
const mDto = (r: any) => ({ id: r.id, projectId: r.project_id, projectCode: r.code, projectName: r.pname, clientName: r.client_name, title: r.title, seq: r.seq, amountMinor: Number(r.amount_minor), currency: r.currency, dueOn: r.due, collectedOn: r.collected, method: r.method, reference: r.reference, note: r.note, status: r.status, daysToDue: r.days });
const SEL = sql`m.*, to_char(m.due_on, 'YYYY-MM-DD') as due, to_char(m.collected_on, 'YYYY-MM-DD') as collected, (m.due_on - current_date) as days, ${STATUS} as status, p.code, p.name as pname, c.name as client_name`;
const JOIN = sql`from payment_milestones m join projects p on p.id = m.project_id and p.tenant_id = m.tenant_id join clients c on c.id = p.client_id and c.tenant_id = p.tenant_id`;
const UTIL_MINUTES = 160 * 60; // a 4-week capacity of 160 hours

export async function officeRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  // ================= option lists =================
  const effective = async (trx: any, key: string): Promise<Item[]> => { const r = (await sql<any>`select items from option_lists where list_key = ${key}`.execute(trx)).rows[0]; return r ? r.items : DEFAULT_LISTS[key]; };
  f.get('/lists', { preHandler: guard({ allowReadOnly: true }) }, async (req) => d.db.withTenant(req.auth!.tenantId, async ({ trx }) => {
    const out: Record<string, Item[]> = {}; for (const k of Object.keys(DEFAULT_LISTS)) out[k] = await effective(trx, k); return { lists: out };
  }));
  f.put('/lists/:key', { preHandler: guard({ perm: ['settings', 'edit'] }) }, async (req) => {
    const a = req.auth!; const { key } = parse(keyParam, req.params); const b = parse(itemsBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const cur = await effective(trx, key); const known = new Set(cur.map((i) => i.id)); const seen = new Set<string>();
      const next: Item[] = b.items.map((i) => ({ id: i.id && known.has(i.id) ? i.id : 'i_' + randomBytes(5).toString('hex'), label: i.label, ...(i.labelEn ? { labelEn: i.labelEn } : {}) }));
      for (const i of next) { const k = i.label.toLowerCase(); if (seen.has(k)) throw new HttpError(400, 'DUPLICATE_ITEM'); seen.add(k); }
      const kept = new Set(next.map((i) => i.id)); const removed = cur.filter((i) => !kept.has(i.id));
      if (removed.length && USAGE[key]) {
        const used = new Map((await sql<any>`${sql.raw(USAGE[key])}`.execute(trx)).rows.map((r: any) => [r.v, Number(r.c)]));
        const busy = removed.filter((i) => used.has(i.id)); if (busy.length) throw new HttpError(409, 'ITEM_IN_USE', busy.map((i) => i.label).join(', ')); // rename or reassign first
      }
      await sql`insert into option_lists (tenant_id, list_key, items) values (${a.tenantId}, ${key}, ${jsonb(next)}) on conflict (tenant_id, list_key) do update set items = excluded.items, updated_at = now()`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'settings.list_changed', entity: 'option_list', after: { key, count: next.length }, ip: a.ip });
      return { items: next };
    });
  });
  f.post('/lists/:key/reset', { preHandler: guard({ perm: ['settings', 'edit'] }) }, async (req) => {
    const a = req.auth!; const { key } = parse(keyParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const cur = await effective(trx, key); const defaults = new Set(DEFAULT_LISTS[key].map((i) => i.id)); const lost = cur.filter((i) => !defaults.has(i.id));
      if (lost.length && USAGE[key]) { const used = new Set((await sql<any>`${sql.raw(USAGE[key])}`.execute(trx)).rows.map((r: any) => r.v)); const busy = lost.filter((i) => used.has(i.id)); if (busy.length) throw new HttpError(409, 'ITEM_IN_USE', busy.map((i) => i.label).join(', ')); }
      await sql`delete from option_lists where list_key = ${key}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'settings.list_reset', after: { key }, ip: a.ip });
      return { items: DEFAULT_LISTS[key] };
    });
  });

  // ================= contract payment schedule =================
  const pay = (act: 'view' | 'create' | 'edit' | 'delete') => ({ preHandler: guard({ perm: ['payments', act], allowReadOnly: act === 'view' }) });
  f.get('/payments', pay('view'), async (req) => {
    const a = req.auth!; const q = parse(listQ, req.query);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const rows = (await sql<any>`select ${SEL} ${JOIN} where (${q.projectId ?? null}::uuid is null or m.project_id = ${q.projectId ?? null})
        and (${q.from ?? null}::date is null or m.due_on >= ${q.from ?? null}) and (${q.to ?? null}::date is null or m.due_on <= ${q.to ?? null})
        and (${q.status ?? null}::text is null or ${q.status ?? null} = ${STATUS} or (${q.status ?? null} = 'OPEN' and m.collected_on is null)) order by (m.collected_on is not null), m.due_on, m.seq limit 1000`.execute(trx)).rows.map(mDto);
      const totals: Record<string, { total: number; collected: number; overdue: number; dueSoon: number; scheduled: number }> = {};
      for (const r of rows) { const t = (totals[r.currency] ??= { total: 0, collected: 0, overdue: 0, dueSoon: 0, scheduled: 0 }); t.total += r.amountMinor; if (r.status === 'COLLECTED') t.collected += r.amountMinor; else if (r.status === 'OVERDUE') t.overdue += r.amountMinor; else if (r.status === 'DUE_SOON') t.dueSoon += r.amountMinor; else t.scheduled += r.amountMinor; }
      return { payments: rows, totals };
    });
  });
  const insertM = async (trx: any, a: any, b: { projectId: string; title: string; amountMinor: number; dueOn: string; seq?: number }) => {
    const p = (await sql<any>`select currency from projects where id = ${b.projectId} and deleted_at is null`.execute(trx)).rows[0]; if (!p) throw new HttpError(400, 'UNKNOWN_PROJECT');
    const seq = b.seq ?? Number((await sql<any>`select coalesce(max(seq), 0) + 1 as n from payment_milestones where project_id = ${b.projectId}`.execute(trx)).rows[0].n);
    return (await sql<any>`insert into payment_milestones (tenant_id, project_id, title, seq, amount_minor, currency, due_on, created_by) values (${a.tenantId}, ${b.projectId}, ${b.title}, ${seq}, ${b.amountMinor}, ${p.currency}, ${b.dueOn}, ${a.userId}) returning id`.execute(trx)).rows[0].id as string;
  };
  f.post('/payments', pay('create'), async (req, reply) => {
    const a = req.auth!; const b = parse(createM, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => { const id = await insertM(trx, a, b); await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payment.scheduled', entity: 'payment', entityId: id, after: { amountMinor: b.amountMinor, dueOn: b.dueOn }, ip: a.ip }); return reply.code(201).send({ id }); });
  });
  f.post('/payments/schedule', pay('create'), async (req, reply) => {
    const a = req.auth!; const b = parse(scheduleBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const ids: string[] = []; let n = 0; for (const i of b.installments) ids.push(await insertM(trx, a, { projectId: b.projectId, ...i, seq: undefined })); n = ids.length;
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payment.schedule_created', entity: 'project', entityId: b.projectId, after: { installments: n }, ip: a.ip });
      return reply.code(201).send({ ids });
    });
  });
  f.patch('/payments/:id', pay('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(patchM, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const cur = (await sql<any>`select collected_on from payment_milestones where id = ${id} for update`.execute(trx)).rows[0]; if (!cur) throw notFound();
      if (cur.collected_on && (b.amountMinor !== undefined || b.dueOn !== undefined || b.title !== undefined)) throw conflict('ALREADY_COLLECTED'); // undo the collection first
      await sql`update payment_milestones set title = coalesce(${b.title ?? null}, title), amount_minor = coalesce(${b.amountMinor ?? null}, amount_minor), due_on = coalesce(${b.dueOn ?? null}::date, due_on),
        note = ${b.note === undefined ? sql`note` : b.note}, updated_at = now() where id = ${id}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payment.updated', entity: 'payment', entityId: id, after: { ...b, note: b.note ? '…' : b.note }, ip: a.ip });
      return { id };
    });
  });
  f.post('/payments/:id/collect', pay('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(collectBody, req.body);
    if (b.collectedOn > new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)) throw new HttpError(400, 'DATE_IN_FUTURE');
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`update payment_milestones set collected_on = ${b.collectedOn}, method = ${b.method}, reference = ${b.reference ?? null}, updated_at = now() where id = ${id} and collected_on is null returning amount_minor, currency`.execute(trx)).rows[0];
      if (!r) throw conflict('NOT_COLLECTABLE');
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payment.collected', entity: 'payment', entityId: id, after: { amountMinor: Number(r.amount_minor), currency: r.currency, method: b.method, collectedOn: b.collectedOn }, ip: a.ip });
      return { id, status: 'COLLECTED' };
    });
  });
  f.post('/payments/:id/undo', pay('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`update payment_milestones set collected_on = null, method = null, reference = null, updated_at = now() where id = ${id} and collected_on is not null returning amount_minor`.execute(trx)).rows[0];
      if (!r) throw conflict('NOT_COLLECTED');
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payment.collection_undone', entity: 'payment', entityId: id, ip: a.ip });
      return { id };
    });
  });
  f.delete('/payments/:id', pay('delete'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`delete from payment_milestones where id = ${id} and collected_on is null returning id`.execute(trx)).rows[0]; if (!r) throw conflict('NOT_DELETABLE'); // collected money is history: undo it first
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'payment.deleted', entity: 'payment', entityId: id, ip: a.ip });
      return { id };
    });
  });

  // ================= team workload =================
  f.get('/team/workload', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!; if (!can(a, 'users', 'view') && !can(a, 'projects', 'view')) throw new HttpError(403, 'PERMISSION_DENIED');
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ members: (await sql<any>`select u.id, u.full_name, u.job_title, av.version as avatar_version,
        coalesce((select sum(minutes) from time_entries t where t.user_id = u.id and t.deleted_at is null and t.status <> 'REJECTED' and t.work_date >= current_date - 27), 0) as minutes,
        (select count(distinct pid) from (select project_id as pid from time_entries t where t.user_id = u.id and t.deleted_at is null and t.work_date >= current_date - 60
          union select id from projects p where p.manager_id = u.id and p.deleted_at is null and p.status in ('PLANNED','ACTIVE','ON_HOLD')) x) as projects
      from users u left join user_avatars av on av.user_id = u.id and av.tenant_id = u.tenant_id where u.status = 'ACTIVE' and not u.is_owner order by u.full_name`.execute(trx)).rows
      .map((r: any) => ({ id: r.id, fullName: r.full_name, jobTitle: r.job_title, avatarVersion: r.avatar_version, utilizationPct: Math.min(200, Math.round((Number(r.minutes) / UTIL_MINUTES) * 100)), projects: Number(r.projects) })) }));
  });

  // ================= dashboard summary: every section is gated by the viewer's own permissions =================
  f.get('/dashboard', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const out: any = { now: new Date().toISOString() };
      out.tasks = (await sql<any>`select id, title, status, to_char(due_on, 'YYYY-MM-DD') as due, (status = 'OPEN' and due_on < current_date) as overdue from tasks where assignee_id = ${a.userId} and (status = 'OPEN' or (status = 'DONE' and done_at > now() - interval '7 days')) order by (status = 'OPEN') desc, due_on nulls last, created_at limit 12`.execute(trx)).rows.map((t: any) => ({ id: t.id, title: t.title, dueOn: t.due, overdue: !!t.overdue, done: t.status === 'DONE' }));
      out.week = (await sql<any>`select to_char(g.d, 'YYYY-MM-DD') as day, coalesce(sum(t.minutes), 0) as m from generate_series(current_date - 6, current_date, interval '1 day') g(d)
        left join time_entries t on t.work_date = g.d::date and t.user_id = ${a.userId} and t.deleted_at is null and t.status <> 'REJECTED' group by g.d order by g.d`.execute(trx)).rows.map((r: any) => ({ day: r.day, minutes: Number(r.m) }));
      const open = (await sql<any>`select clock_in_at from attendance_records where user_id = ${a.userId} and clock_out_at is null`.execute(trx)).rows[0]; out.attendance = open ? { since: open.clock_in_at } : null;
      if (can(a, 'projects', 'view')) {
        out.projects = { active: Number((await sql<any>`select count(*) c from projects where deleted_at is null and status = 'ACTIVE'`.execute(trx)).rows[0].c),
          bySpecialty: (await sql<any>`select coalesce(specialty, '') as k, currency, sum(contract_minor) as v, count(*) as n from projects where deleted_at is null and status in ('PLANNED','ACTIVE','ON_HOLD') group by 1, 2 order by v desc`.execute(trx)).rows.map((r: any) => ({ key: r.k, currency: r.currency, contractMinor: Number(r.v), count: Number(r.n) })) };
      }
      if (can(a, 'payments', 'view')) {
        const cur: Record<string, any> = {}; const C = (c: string) => (cur[c] ??= { contract: 0, collected: 0, receivable: 0, overdue: { count: 0, sum: 0 }, dueSoon: { count: 0, sum: 0 }, month: { collected: 0, previous: 0 }, series: [] as any[] });
        for (const r of (await sql<any>`select currency, sum(amount_minor) as total, sum(amount_minor) filter (where collected_on is not null) as col, sum(amount_minor) filter (where collected_on is null) as rec,
            count(*) filter (where collected_on is null and due_on < current_date) as oc, coalesce(sum(amount_minor) filter (where collected_on is null and due_on < current_date), 0) as os,
            count(*) filter (where collected_on is null and due_on >= current_date and due_on <= current_date + 7) as sc, coalesce(sum(amount_minor) filter (where collected_on is null and due_on >= current_date and due_on <= current_date + 7), 0) as ss,
            coalesce(sum(amount_minor) filter (where collected_on >= date_trunc('month', current_date)), 0) as m0, coalesce(sum(amount_minor) filter (where collected_on >= date_trunc('month', current_date) - interval '1 month' and collected_on < date_trunc('month', current_date)), 0) as m1
          from payment_milestones group by currency`.execute(trx)).rows) { const c = C(r.currency); c.contract = Number(r.total); c.collected = Number(r.col ?? 0); c.receivable = Number(r.rec ?? 0); c.overdue = { count: Number(r.oc), sum: Number(r.os) }; c.dueSoon = { count: Number(r.sc), sum: Number(r.ss) }; c.month = { collected: Number(r.m0), previous: Number(r.m1) }; }
        const showExp = can(a, 'finance', 'view');
        for (const c of Object.keys(cur)) {
          const rev = new Map((await sql<any>`select to_char(date_trunc('month', collected_on), 'YYYY-MM') as m, sum(amount_minor) as v from payment_milestones where currency = ${c} and collected_on >= date_trunc('month', current_date) - interval '5 months' group by 1`.execute(trx)).rows.map((r: any) => [r.m, Number(r.v)]));
          const exp = new Map<string, number>(); if (showExp) {
            for (const r of (await sql<any>`select to_char(date_trunc('month', spent_on), 'YYYY-MM') as m, sum(amount_minor) as v from expenses where currency = ${c} and status = 'APPROVED' and deleted_at is null and spent_on >= date_trunc('month', current_date) - interval '5 months' group by 1`.execute(trx)).rows) exp.set(r.m, Number(r.v));
            for (const r of (await sql<any>`select to_char(date_trunc('month', entry_date), 'YYYY-MM') as m, sum(amount_minor) as v from finance_entries where currency = ${c} and kind = 'EXPENSE' and deleted_at is null and entry_date >= date_trunc('month', current_date) - interval '5 months' group by 1`.execute(trx)).rows) exp.set(r.m, (exp.get(r.m) ?? 0) + Number(r.v)); }
          for (let i = 5; i >= 0; i--) { const m = (await sql<any>`select to_char(date_trunc('month', current_date) - make_interval(months => ${i}), 'YYYY-MM') as m`.execute(trx)).rows[0].m; cur[c].series.push({ month: m, revenueMinor: rev.get(m) ?? 0, ...(showExp ? { expensesMinor: exp.get(m) ?? 0 } : {}) }); }
        }
        const items = (limit: number, where: any) => sql<any>`select ${SEL} ${JOIN} where m.collected_on is null ${where} order by m.due_on, m.seq limit ${limit}`;
        out.payments = { currencies: cur, overdue: (await items(5, sql`and m.due_on < current_date`).execute(trx)).rows.map(mDto), upcoming: (await items(8, sql`and m.due_on >= current_date`).execute(trx)).rows.map(mDto) };
      }
      if (can(a, 'users', 'view') || can(a, 'projects', 'view')) {
        const w = (await sql<any>`select coalesce(sum(minutes), 0) as m, count(distinct user_id) as n from time_entries where deleted_at is null and status <> 'REJECTED' and work_date >= current_date - 27`.execute(trx)).rows[0];
        const n = Number((await sql<any>`select count(*) as c from users where status = 'ACTIVE' and not is_owner`.execute(trx)).rows[0].c);
        out.team = { members: n, utilizationPct: n ? Math.min(200, Math.round((Number(w.m) / (n * UTIL_MINUTES)) * 100)) : 0 };
      }
      if (can(a, 'time', 'edit') || can(a, 'expenses', 'edit')) out.approvals = Number((await sql<any>`select (select count(*) from time_entries where status = 'SUBMITTED' and deleted_at is null and user_id <> ${a.userId}) + (select count(*) from expenses where status = 'SUBMITTED' and deleted_at is null and user_id <> ${a.userId}) as c`.execute(trx)).rows[0].c);
      return out;
    });
  });
}
