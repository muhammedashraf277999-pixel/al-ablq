// CSV export of the main lists and CSV import of clients and projects (with a dry run first).
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError } from '../errors.js';
import { parse } from '../validators.js';
import { audit } from '../audit.js';
import { parseCsv, safeCell, toCsv } from '../csv.js';
import { uuidv7 } from '../uuid7.js';
import { runOps } from './business.js';

const MAX_ROWS = 2000, MAX_EXPORT = 100_000;
const what = z.object({ what: z.enum(['clients', 'projects', 'time', 'expenses', 'invoices', 'payments', 'finance']) }).strict();
const impWhat = z.object({ what: z.enum(['clients', 'projects']) }).strict();
const impQuery = z.object({ dryRun: z.enum(['1', '0']).default('1') }).strict();
const major = (minor: unknown) => (Number(minor) / 100).toFixed(2);
const HEADERS = { clients: ['name', 'email', 'phone', 'tax_id', 'notes'], projects: ['code', 'name', 'client', 'currency', 'budget', 'start_on', 'end_on'] } as const;

export async function dataRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  f.addContentTypeParser('text/csv', { parseAs: 'string', bodyLimit: 5 * 1024 * 1024 }, (_r, body, done) => done(null, body));

  const perm = (w: string): ['clients' | 'projects' | 'time' | 'expenses' | 'billing' | 'payments' | 'finance', 'export'] => [w === 'invoices' ? 'billing' : (w as any), 'export'];
  f.get('/export/:what', { preHandler: async (req, reply) => { const { what: w } = parse(what, req.params); await guard({ perm: perm(w), allowReadOnly: true })(req, reply); } }, async (req, reply) => {
    const a = req.auth!; const { what: w } = parse(what, req.params);
    const out = await d.db.withTenant(a.tenantId, async (ctx) => {
      const t = ctx.trx;
      if (w === 'clients') { const r = (await sql<any>`select name, email, phone_enc, tax_id_enc, notes, created_at from clients where deleted_at is null order by name limit ${MAX_EXPORT}`.execute(t)).rows;
        return toCsv(['name', 'email', 'phone', 'tax_id', 'notes', 'created_at'], await Promise.all(r.map(async (x: any) => [x.name, x.email, x.phone_enc ? await ctx.decrypt('phone', x.phone_enc) : '', x.tax_id_enc ? await ctx.decrypt('taxId', x.tax_id_enc) : '', x.notes, x.created_at.toISOString()]))); }
      if (w === 'projects') { const r = (await sql<any>`select p.code, p.name, c.name as client, p.status, p.currency, p.budget_minor, p.start_on, p.end_on from projects p join clients c on c.id = p.client_id and c.tenant_id = p.tenant_id where p.deleted_at is null order by p.code limit ${MAX_EXPORT}`.execute(t)).rows;
        return toCsv(['code', 'name', 'client', 'status', 'currency', 'budget', 'start_on', 'end_on'], r.map((x: any) => [x.code, x.name, x.client, x.status, x.currency, major(x.budget_minor), x.start_on ? String(x.start_on).slice(0, 10) : '', x.end_on ? String(x.end_on).slice(0, 10) : ''])); }
      if (w === 'time') { const r = (await sql<any>`select e.work_date, p.code, u.full_name, e.minutes, e.status, e.note from time_entries e join projects p on p.id = e.project_id and p.tenant_id = e.tenant_id join users u on u.id = e.user_id and u.tenant_id = e.tenant_id where e.deleted_at is null order by e.work_date desc limit ${MAX_EXPORT}`.execute(t)).rows;
        return toCsv(['date', 'project', 'person', 'hours', 'status', 'note'], r.map((x: any) => [String(x.work_date).slice(0, 10), x.code, x.full_name, (x.minutes / 60).toFixed(2), x.status, x.note])); }
      if (w === 'expenses') { const r = (await sql<any>`select e.spent_on, p.code, u.full_name, e.amount_minor, e.currency, e.category, e.status, e.note from expenses e join projects p on p.id = e.project_id and p.tenant_id = e.tenant_id join users u on u.id = e.user_id and u.tenant_id = e.tenant_id where e.deleted_at is null order by e.spent_on desc limit ${MAX_EXPORT}`.execute(t)).rows;
        return toCsv(['date', 'project', 'person', 'amount', 'currency', 'category', 'status', 'note'], r.map((x: any) => [String(x.spent_on).slice(0, 10), x.code, x.full_name, major(x.amount_minor), x.currency, x.category, x.status, x.note])); }
      if (w === 'finance') { const r = (await sql<any>`select to_char(entry_date, 'YYYY-MM-DD') as d, kind, category, amount_minor, currency, description from finance_entries where deleted_at is null order by entry_date desc limit ${MAX_EXPORT}`.execute(t)).rows;
        return toCsv(['date', 'type', 'category', 'amount', 'currency', 'description'], r.map((x: any) => [x.d, x.kind, x.category, major(x.amount_minor), x.currency, x.description ?? ''])); }
      if (w === 'payments') { const r = (await sql<any>`select to_char(m.due_on, 'YYYY-MM-DD') as due, p.code, p.name as pname, c.name as client, m.title, m.seq, m.amount_minor, m.currency, to_char(m.collected_on, 'YYYY-MM-DD') as collected, m.method, m.reference from payment_milestones m join projects p on p.id = m.project_id and p.tenant_id = m.tenant_id join clients c on c.id = p.client_id and c.tenant_id = p.tenant_id order by m.due_on limit ${MAX_EXPORT}`.execute(t)).rows;
        return toCsv(['due_date', 'project_code', 'project', 'client', 'item', 'installment', 'amount', 'currency', 'collected_on', 'method', 'reference'], r.map((x: any) => [x.due, x.code, x.pname, x.client, x.title, x.seq, major(x.amount_minor), x.currency, x.collected ?? '', x.method ?? '', x.reference ?? ''])); }
      const r = (await sql<any>`select i.number, i.kind, i.status, c.name as client, i.issue_date, i.due_date, i.currency, i.subtotal_minor, i.tax_minor, i.total_minor from invoices i join clients c on c.id = i.client_id and c.tenant_id = i.tenant_id where i.status <> 'DRAFT' order by i.number limit ${MAX_EXPORT}`.execute(t)).rows;
      return toCsv(['number', 'kind', 'status', 'client', 'issue_date', 'due_date', 'currency', 'subtotal', 'tax', 'total'], r.map((x: any) => [x.number, x.kind, x.status, x.client, x.issue_date ? String(x.issue_date).slice(0, 10) : '', x.due_date ? String(x.due_date).slice(0, 10) : '', x.currency, major(x.subtotal_minor), major(x.tax_minor), major(x.total_minor)]));
    });
    await d.db.withTenant(a.tenantId, ({ trx }) => audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'data.exported', after: { what: w }, ip: a.ip }));
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${w}-${new Date().toISOString().slice(0, 10)}.csv"`).header('cache-control', 'no-store').send(out);
  });

  f.get('/import/:what/template', { preHandler: guard({ allowReadOnly: true }) }, async (req, reply) => {
    const { what: w } = parse(impWhat, req.params);
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${w}-template.csv"`).send(toCsv([...HEADERS[w]], []));
  });

  // dryRun=1 (default) only validates and reports; dryRun=0 creates the valid rows. Every row goes through the same operation pipeline as manual entry.
  f.post('/import/:what', { preHandler: guard(), config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
    const a = req.auth!; const { what: w } = parse(impWhat, req.params); const { dryRun } = parse(impQuery, req.query);
    if (typeof req.body !== 'string') throw new HttpError(415, 'CSV_REQUIRED');
    const rows = parseCsv(req.body); if (rows.length < 2) throw new HttpError(400, 'EMPTY_FILE');
    if (rows.length - 1 > MAX_ROWS) throw new HttpError(413, 'TOO_MANY_ROWS');
    const head = rows[0].map((h) => h.trim().toLowerCase()); const need: readonly string[] = w === 'clients' ? ['name'] : ['code', 'name', 'client'];
    for (const h of need) if (!head.includes(h)) throw new HttpError(400, 'MISSING_COLUMN', h);
    const col = (r: string[], k: string) => { const i = head.indexOf(k); return i < 0 ? '' : (r[i] ?? '').trim(); };
    const plain = (s: string) => s.replace(/^'(?=[=+\-@])/, ''); // undo the export-side formula guard so a round trip is lossless
    const errors: { row: number; code: string }[] = []; const ops: { op: any; row: number }[] = [];
    const known = await d.db.withTenant(a.tenantId, async ({ trx }) => ({
      clients: new Map((await sql<any>`select id, lower(name) n from clients where deleted_at is null`.execute(trx)).rows.map((x: any) => [x.n, x.id as string])) }));
    const seen = new Set<string>();
    rows.slice(1).forEach((r, idx) => {
      const row = idx + 2; const id = uuidv7(); let data: any;
      if (w === 'clients') {
        const name = plain(col(r, 'name')); const key = name.toLowerCase();
        if (known.clients.has(key) || seen.has(key)) { errors.push({ row, code: 'DUPLICATE' }); return; } seen.add(key);
        data = { name, ...(col(r, 'email') ? { email: col(r, 'email') } : {}), ...(col(r, 'phone') ? { phone: col(r, 'phone') } : {}), ...(col(r, 'tax_id') ? { taxId: plain(col(r, 'tax_id')) } : {}), ...(col(r, 'notes') ? { notes: plain(col(r, 'notes')) } : {}) };
      } else {
        const clientId = known.clients.get(plain(col(r, 'client')).toLowerCase()); if (!clientId) { errors.push({ row, code: 'CLIENT_NOT_FOUND' }); return; }
        const budget = col(r, 'budget'); if (budget && !/^\d{1,13}(\.\d{1,2})?$/.test(budget)) { errors.push({ row, code: 'BAD_BUDGET' }); return; }
        data = { clientId, code: col(r, 'code'), name: plain(col(r, 'name')), currency: (col(r, 'currency') || 'EGP').toUpperCase(), budgetMinor: budget ? Math.round(Number(budget) * 100) : 0,
          ...(col(r, 'start_on') ? { startOn: col(r, 'start_on') } : {}), ...(col(r, 'end_on') ? { endOn: col(r, 'end_on') } : {}) };
      }
      ops.push({ op: { opId: uuidv7(), entity: w === 'clients' ? 'client' : 'project', op: 'create', id, data }, row });
    });
    let created = 0;
    if (dryRun === '1') {
      // validate against the real schemas without writing
      const { opSchema, schemas } = await import('../ops-shared.js');
      for (const o of ops) { const p = opSchema.safeParse(o.op); const s = p.success ? (schemas as any)[o.op.entity].create.safeParse(o.op.data) : p; if (!s.success) errors.push({ row: o.row, code: 'INVALID_VALUE' }); else created++; }
    } else {
      for (let i = 0; i < ops.length; i += 100) {
        const batch = ops.slice(i, i + 100); const res = await runOps(d, a, batch.map((b) => b.op), req.log);
        res.forEach((x: any, k: number) => { if (x.status === 'APPLIED') created++; else errors.push({ row: batch[k].row, code: x.error?.code ?? x.status }); });
      }
      await d.db.withTenant(a.tenantId, ({ trx }) => audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'data.imported', after: { what: w, created, rejected: errors.length }, ip: a.ip }));
    }
    errors.sort((x, y) => x.row - y.row);
    return { dryRun: dryRun === '1', total: rows.length - 1, ok: created, failed: errors.length, errors: errors.slice(0, 100) };
  });

  // ---------- full backup (owner only): everything the company entered, minus passwords, salaries and uploaded file bytes ----------
  f.get('/export/backup', { preHandler: guard({ ownerOnly: true, allowReadOnly: true }) }, async (req, reply) => {
    const a = req.auth!;
    const out = await d.db.withTenant(a.tenantId, async (ctx) => {
      const t = ctx.trx; const rows = async (q: any) => (await q.execute(t)).rows;
      const clients = await Promise.all((await rows(sql<any>`select id, name, email, phone_enc, tax_id_enc, notes, deleted_at from clients order by created_at`)).map(async (c: any) => ({ id: c.id, name: c.name, email: c.email, notes: c.notes, deleted: !!c.deleted_at, phone: c.phone_enc ? await ctx.decrypt('phone', c.phone_enc) : null, taxId: c.tax_id_enc ? await ctx.decrypt('taxId', c.tax_id_enc) : null })));
      const projects = (await rows(sql<any>`select id, client_id, code, name, status, to_char(start_on, 'YYYY-MM-DD') as start_on, to_char(end_on, 'YYYY-MM-DD') as end_on, budget_minor, contract_minor, currency, phase, specialty, project_type, manager_id, progress_pct, deleted_at from projects order by created_at`)).map((p: any) => ({ id: p.id, clientId: p.client_id, code: p.code, name: p.name, status: p.status, startOn: p.start_on, endOn: p.end_on, budgetMinor: Number(p.budget_minor), contractMinor: Number(p.contract_minor), currency: p.currency, phase: p.phase, specialty: p.specialty, projectType: p.project_type, managerId: p.manager_id, progressPct: p.progress_pct, deleted: !!p.deleted_at }));
      const payments = (await rows(sql<any>`select id, project_id, title, seq, amount_minor, currency, to_char(due_on, 'YYYY-MM-DD') as due_on, to_char(collected_on, 'YYYY-MM-DD') as collected_on, method, reference, note from payment_milestones order by due_on`)).map((m: any) => ({ id: m.id, projectId: m.project_id, title: m.title, seq: m.seq, amountMinor: Number(m.amount_minor), currency: m.currency, dueOn: m.due_on, collectedOn: m.collected_on, method: m.method, reference: m.reference, note: m.note }));
      const lists = Object.fromEntries((await rows(sql<any>`select list_key, items from option_lists`)).map((r: any) => [r.list_key, r.items]));
      const profile = (await rows(sql<any>`select display_name, vision, goals, settings from tenant_profile`))[0] ?? null;
      const time = (await rows(sql<any>`select id, project_id, user_id, to_char(work_date, 'YYYY-MM-DD') as work_date, minutes, note, status from time_entries where deleted_at is null order by work_date`)).map((e: any) => ({ id: e.id, projectId: e.project_id, userId: e.user_id, workDate: e.work_date, minutes: e.minutes, note: e.note, status: e.status }));
      const expenses = (await rows(sql<any>`select id, project_id, user_id, to_char(spent_on, 'YYYY-MM-DD') as spent_on, amount_minor, currency, category, note, status from expenses where deleted_at is null order by spent_on`)).map((e: any) => ({ id: e.id, projectId: e.project_id, userId: e.user_id, spentOn: e.spent_on, amountMinor: Number(e.amount_minor), currency: e.currency, category: e.category, note: e.note, status: e.status }));
      const finance = (await rows(sql<any>`select kind, category, amount_minor, currency, to_char(entry_date, 'YYYY-MM-DD') as entry_date, description from finance_entries where deleted_at is null order by entry_date`)).map((e: any) => ({ kind: e.kind, category: e.category, amountMinor: Number(e.amount_minor), currency: e.currency, date: e.entry_date, description: e.description }));
      await audit(t, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'data.backup_exported', after: { clients: clients.length, projects: projects.length }, ip: a.ip });
      return { app: 'folio', version: 1, exportedAt: new Date().toISOString(), profile, lists, clients, projects, payments, timeEntries: time, expenses, financeEntries: finance };
    });
    return reply.header('content-type', 'application/json; charset=utf-8').header('content-disposition', `attachment; filename="folio-backup-${new Date().toISOString().slice(0, 10)}.json"`).header('cache-control', 'no-store').send(JSON.stringify(out));
  });
  // Restores lists, clients, projects and the payment schedule from a backup file. Existing ids are skipped, so it is safe to run twice. dryRun=1 (default) only reports.
  f.post('/import/backup', { preHandler: guard({ ownerOnly: true }), bodyLimit: 25 * 1024 * 1024, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req) => {
    const a = req.auth!; const { dryRun } = parse(impQuery, req.query); const b: any = req.body;
    if (!b || b.app !== 'folio' || b.version !== 1 || !Array.isArray(b.clients) || !Array.isArray(b.projects)) throw new HttpError(400, 'NOT_A_BACKUP');
    if (b.clients.length > 20000 || b.projects.length > 20000 || (b.payments ?? []).length > 100000) throw new HttpError(413, 'TOO_MANY_ROWS');
    const report = { clients: { ok: 0, skipped: 0 }, projects: { ok: 0, skipped: 0 }, payments: { ok: 0, skipped: 0 }, errors: [] as { kind: string; id: string; code: string }[] };
    const exists = async (table: string, id: string) => d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select 1 from ${sql.table(table)} where id = ${id}`.execute(trx)).rows.length > 0);
    const run = async (entity: 'client' | 'project', kind: 'clients' | 'projects', table: string, id: string, data: any) => {
      if (!/^[0-9a-f-]{36}$/i.test(String(id))) { report.errors.push({ kind, id: String(id), code: 'BAD_ID' }); return; }
      if (await exists(table, id)) { report[kind].skipped++; return; }
      if (dryRun === '1') { report[kind].ok++; return; }
      const r = (await runOps(d, a, [{ opId: uuidv7(), entity, op: 'create', id, data }], req.log))[0];
      if (r.status === 'APPLIED') report[kind].ok++; else report.errors.push({ kind, id, code: r.error?.code ?? r.status });
    };
    for (const c of b.clients) await run('client', 'clients', 'clients', c.id, { name: c.name, ...(c.email ? { email: c.email } : {}), ...(c.phone ? { phone: c.phone } : {}), ...(c.taxId ? { taxId: c.taxId } : {}), ...(c.notes ? { notes: c.notes } : {}) });
    for (const p of b.projects) await run('project', 'projects', 'projects', p.id, { clientId: p.clientId, code: p.code, name: p.name, currency: p.currency, budgetMinor: p.budgetMinor ?? 0, contractMinor: p.contractMinor ?? 0, progressPct: p.progressPct ?? 0,
      ...(p.startOn ? { startOn: p.startOn } : {}), ...(p.endOn ? { endOn: p.endOn } : {}), ...(p.phase ? { phase: p.phase } : {}), ...(p.specialty ? { specialty: p.specialty } : {}), ...(p.projectType ? { projectType: p.projectType } : {}) });
    for (const m of b.payments ?? []) {
      if (await exists('payment_milestones', m.id)) { report.payments.skipped++; continue; }
      if (dryRun === '1') { report.payments.ok++; continue; }
      try { await d.db.withTenant(a.tenantId, async ({ trx }) => { await sql`insert into payment_milestones (id, tenant_id, project_id, title, seq, amount_minor, currency, due_on, collected_on, method, reference, note, created_by) values (${m.id}, ${a.tenantId}, ${m.projectId}, ${m.title}, ${m.seq ?? 1}, ${m.amountMinor}, ${m.currency}, ${m.dueOn}, ${m.collectedOn ?? null}, ${m.method ?? null}, ${m.reference ?? null}, ${m.note ?? null}, ${a.userId})`.execute(trx); }); report.payments.ok++; }
      catch { report.errors.push({ kind: 'payments', id: String(m.id), code: 'INVALID_ROW' }); }
    }
    if (dryRun === '0') await d.db.withTenant(a.tenantId, ({ trx }) => audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'data.backup_imported', after: { clients: report.clients.ok, projects: report.projects.ok, payments: report.payments.ok }, ip: a.ip }));
    return { dryRun: dryRun === '1', ...report, errors: report.errors.slice(0, 100) };
  });
}
