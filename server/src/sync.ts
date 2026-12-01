import { sql } from 'kysely';
import { z } from 'zod';
import type { AuthCtx } from './deps.js';
import type { TenantCtx } from './db.js';
import { HttpError, conflict, forbidden, notFound } from './errors.js';
import type { Action, Screen } from './validators.js';
import { notify, usersWith } from './notify.js';
import { type Entity, type Op, SCREEN, canDo, opSchema, ownRows, PROJECT_FLOW, schemas, syncBody } from './ops-shared.js';
export { opSchema, syncBody, ownRows };
export type { Entity, Op };

const TABLE: Record<Entity, string> = { client: 'clients', project: 'projects', time_entry: 'time_entries', expense: 'expenses' };

export const can = (a: AuthCtx, s: Screen, act: Action) => canDo(a, s, act);
const need = (a: AuthCtx, s: Screen, act: Action) => { if (!can(a, s, act)) throw forbidden('PERMISSION_DENIED'); };
const check = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, 'VALIDATION', r.error.issues.map((i) => `${i.path.join('.') || 'data'}: ${i.message}`).join('; '));
  return r.data;
};

/** Who may read a record: time/expenses are visible to their author and to holders of the screen's `view` permission. */

// ---------- serialisation ----------
/** Budgets are financial data: only people who manage projects or can see the ledger get them. */
export const canSeeMoney = (a: AuthCtx) => can(a, 'projects', 'edit') || can(a, 'ledger', 'view');

export async function toDto(ctx: TenantCtx, e: Entity, r: any, a: AuthCtx) {
  if (r.deleted_at) return { id: r.id, version: r.version, updatedAt: r.updated_at, deletedAt: r.deleted_at };
  const common = { id: r.id, version: r.version, updatedAt: r.updated_at, createdAt: r.created_at, deletedAt: null };
  switch (e) {
    case 'client': return { ...common, name: r.name, email: r.email, notes: r.notes,
      phone: r.phone_enc ? await ctx.decrypt('phone', r.phone_enc) : null, taxId: r.tax_id_enc ? await ctx.decrypt('taxId', r.tax_id_enc) : null };
    case 'project': return { ...common, clientId: r.client_id, code: r.code, name: r.name, status: r.status, startOn: r.start_on, endOn: r.end_on, budgetMinor: canSeeMoney(a) ? r.budget_minor : null, contractMinor: canSeeMoney(a) ? r.contract_minor : null, currency: r.currency,
      phase: r.phase, specialty: r.specialty, projectType: r.project_type, managerId: r.manager_id, progressPct: r.progress_pct };
    case 'time_entry': return { ...common, projectId: r.project_id, userId: r.user_id, workDate: r.work_date, minutes: r.minutes, note: r.note, status: r.status };
    case 'expense': return { ...common, projectId: r.project_id, userId: r.user_id, spentOn: r.spent_on, amountMinor: r.amount_minor, currency: r.currency, category: r.category, note: r.note, status: r.status };
  }
}

const row = async (ctx: TenantCtx, e: Entity, id: string, lock = false) =>
  (await sql<any>`select * from ${sql.table(TABLE[e])} where id = ${id} ${lock ? sql`for update` : sql``}`.execute(ctx.trx)).rows[0];

export type OpResult =
  | { status: 'APPLIED'; record: unknown; noop?: true } // noop: the record already existed, nothing changed (and nothing is audited)
  | { status: 'CONFLICT'; serverVersion: number; record: unknown };

/** Applies ONE operation inside the caller's transaction. Throws HttpError to reject. */
export async function applyOp(ctx: TenantCtx, a: AuthCtx, op: Op): Promise<OpResult> {
  const e = op.entity as Entity; const screen = SCREEN[e]; const T = sql.table(TABLE[e]);
  const done = async (id: string): Promise<OpResult> => ({ status: 'APPLIED', record: await toDto(ctx, e, await row(ctx, e, id), a) });
  const stale = async (cur: any): Promise<OpResult> => ({ status: 'CONFLICT', serverVersion: cur.version, record: await toDto(ctx, e, cur, a) });

  // ----- create -----
  if (op.op === 'create') {
    need(a, screen, 'create');
    const existing = await row(ctx, e, op.id);
    if (existing) { // same id again (a client that lost its op ids): idempotent only for the record's own author
      const mine = existing.created_by === a.userId || existing.user_id === a.userId;
      if (!mine) throw conflict('ID_TAKEN');
      return { status: 'APPLIED', record: await toDto(ctx, e, existing, a), noop: true };
    }
    const d: any = check(schemas[e].create, op.data);
    try {
      if (e === 'client') {
        await sql`insert into clients (id, tenant_id, name, email, phone_enc, tax_id_enc, notes, created_by) values (${op.id}, ${ctx.tenantId}, ${d.name}, ${d.email ?? null},
          ${d.phone ? await ctx.encrypt('phone', d.phone) : null}, ${d.taxId ? await ctx.encrypt('taxId', d.taxId) : null}, ${d.notes ?? null}, ${a.userId})`.execute(ctx.trx);
      } else if (e === 'project') {
        const c = await row(ctx, 'client', d.clientId);
        if (!c || c.deleted_at) throw new HttpError(400, 'CLIENT_NOT_FOUND');
        await sql`insert into projects (id, tenant_id, client_id, code, name, start_on, end_on, budget_minor, contract_minor, currency, phase, specialty, project_type, manager_id, progress_pct, created_by) values (${op.id}, ${ctx.tenantId}, ${d.clientId},
          ${d.code}, ${d.name}, ${d.startOn ?? null}, ${d.endOn ?? null}, ${d.budgetMinor}, ${d.contractMinor}, ${d.currency}, ${d.phase ?? null}, ${d.specialty ?? null}, ${d.projectType ?? null}, ${d.managerId ?? null}, ${d.progressPct}, ${a.userId})`.execute(ctx.trx);
      } else {
        const pr = await row(ctx, 'project', d.projectId);
        if (!pr || pr.deleted_at) throw new HttpError(400, 'PROJECT_NOT_FOUND');
        if (pr.status !== 'ACTIVE') throw conflict('PROJECT_NOT_ACTIVE');
        if (e === 'time_entry') {
          await sql`insert into time_entries (id, tenant_id, project_id, user_id, work_date, minutes, note) values (${op.id}, ${ctx.tenantId}, ${d.projectId}, ${a.userId}, ${d.workDate}, ${d.minutes}, ${d.note ?? null})`.execute(ctx.trx);
        } else {
          if (d.currency !== pr.currency) throw new HttpError(400, 'CURRENCY_MISMATCH');
          await sql`insert into expenses (id, tenant_id, project_id, user_id, spent_on, amount_minor, currency, category, note) values (${op.id}, ${ctx.tenantId}, ${d.projectId}, ${a.userId},
            ${d.spentOn}, ${d.amountMinor}, ${d.currency}, ${d.category}, ${d.note ?? null})`.execute(ctx.trx);
        }
      }
    } catch (err: any) {
      if (err?.code === '23503') throw new HttpError(400, 'UNKNOWN_MANAGER');
      if (err?.code === '23505') throw conflict(err.constraint?.includes('code') ? 'PROJECT_CODE_TAKEN' : 'ID_TAKEN');
      throw err;
    }
    return done(op.id);
  }

  // ----- update / delete / transition: load, authorise, version-check -----
  const cur = await row(ctx, e, op.id, true);
  if (!cur) throw notFound();
  const ownsIt = cur.user_id === a.userId;
  if (ownRows(e) && !ownsIt && !can(a, screen, 'view')) throw notFound(); // never reveal other people's rows
  if (op.op === 'restore') { // undo of a delete: same permission as deleting, only shortly after, only if the parent is still alive
    if (!cur.deleted_at) throw conflict('NOT_DELETED');
    if (cur.version !== op.baseVersion) return stale(cur);
    if (ownRows(e)) { if (!ownsIt) throw forbidden('NOT_YOURS'); need(a, screen, 'create'); } else need(a, screen, 'delete');
    const recent = (await sql<any>`select (${cur.deleted_at}::timestamptz > now() - interval '1 hour') as ok`.execute(ctx.trx)).rows[0].ok;
    if (!recent) throw conflict('UNDO_WINDOW_PASSED');
    const parent = e === 'project' ? await row(ctx, 'client', cur.client_id) : ownRows(e) ? await row(ctx, 'project', cur.project_id) : null;
    if (parent?.deleted_at) throw conflict('PARENT_DELETED');
    await sql`update ${T} set deleted_at = null where id = ${op.id}`.execute(ctx.trx);
    return done(op.id);
  }
  if (cur.deleted_at) throw new HttpError(410, 'GONE');
  if (cur.version !== op.baseVersion) return stale(cur);

  if (op.op === 'transition') {
    if (e === 'client') throw new HttpError(400, 'NO_SUCH_ACTION');
    if (e === 'project') {
      need(a, 'projects', 'edit');
      const f = PROJECT_FLOW[op.action];
      if (!f) throw new HttpError(400, 'NO_SUCH_ACTION');
      if (!f.from.includes(cur.status)) throw conflict('INVALID_TRANSITION');
      await sql`update projects set status = ${f.to} where id = ${op.id}`.execute(ctx.trx);
      return done(op.id);
    }
    if (op.action === 'submit') { // only the author submits their own work
      if (!ownsIt) throw forbidden('NOT_YOURS'); need(a, screen, 'create');
      if (!['DRAFT', 'REJECTED'].includes(cur.status)) throw conflict('INVALID_TRANSITION');
      await sql`update ${T} set status = 'SUBMITTED', decided_by = null, decided_at = null where id = ${op.id}`.execute(ctx.trx);
      await notify(ctx.trx, a.tenantId, (await usersWith(ctx.trx, screen, 'edit')).filter((u) => u !== a.userId), { kind: e + '.submitted', title: e === 'time_entry' ? 'Time entry awaiting approval' : 'Expense awaiting approval', link: e === 'time_entry' ? '/time' : '/projects' });
      return done(op.id);
    }
    if (op.action === 'withdraw') { // the author takes back work that is still waiting for review
      if (!ownsIt) throw forbidden('NOT_YOURS'); need(a, screen, 'create');
      if (cur.status !== 'SUBMITTED') throw conflict('INVALID_TRANSITION');
      await sql`update ${T} set status = 'DRAFT', decided_by = null, decided_at = null where id = ${op.id}`.execute(ctx.trx);
      return done(op.id);
    }
    if (op.action === 'approve' || op.action === 'reject') {
      need(a, screen, 'edit');
      if (ownsIt) throw forbidden('CANNOT_APPROVE_OWN_WORK'); // separation of duties
      if (cur.status !== 'SUBMITTED') throw conflict('INVALID_TRANSITION');
      await sql`update ${T} set status = ${op.action === 'approve' ? 'APPROVED' : 'REJECTED'}, decided_by = ${a.userId}, decided_at = now() where id = ${op.id}`.execute(ctx.trx);
      await notify(ctx.trx, a.tenantId, [cur.user_id], { kind: e + '.' + op.action, title: e === 'time_entry' ? `Time entry ${op.action === 'approve' ? 'approved' : 'rejected'}` : `Expense ${op.action === 'approve' ? 'approved' : 'rejected'}`, link: e === 'time_entry' ? '/time' : '/projects' });
      return done(op.id);
    }
    throw new HttpError(400, 'NO_SUCH_ACTION');
  }

  // update / delete
  if (ownRows(e)) {
    if (!ownsIt) throw forbidden('NOT_YOURS'); need(a, screen, 'create');
    if (!['DRAFT', 'REJECTED'].includes(cur.status)) throw conflict('RECORD_LOCKED'); // submitted/approved work is frozen
  } else need(a, screen, op.op === 'delete' ? 'delete' : 'edit');

  if (op.op === 'delete') {
    if (e === 'client') {
      const n = (await sql<any>`select count(*) as n from projects where client_id = ${op.id} and deleted_at is null`.execute(ctx.trx)).rows[0].n;
      if (Number(n) > 0) throw conflict('HAS_PROJECTS');
    }
    if (e === 'project') {
      const n = (await sql<any>`select (select count(*) from time_entries where project_id = ${op.id} and deleted_at is null) +
        (select count(*) from expenses where project_id = ${op.id} and deleted_at is null) as n`.execute(ctx.trx)).rows[0].n;
      if (Number(n) > 0) throw conflict('HAS_ACTIVITY');
    }
    await sql`update ${T} set deleted_at = now() where id = ${op.id}`.execute(ctx.trx);
    return done(op.id);
  }

  const d: any = check(schemas[e].update, op.data);
  if (Object.keys(d).length === 0) throw new HttpError(400, 'NOTHING_TO_UPDATE');
  const set: Record<string, unknown> = {};
  const map: Record<string, string> = { name: 'name', email: 'email', notes: 'notes', startOn: 'start_on', endOn: 'end_on', budgetMinor: 'budget_minor',
    contractMinor: 'contract_minor', phase: 'phase', specialty: 'specialty', projectType: 'project_type', managerId: 'manager_id', progressPct: 'progress_pct',
    workDate: 'work_date', minutes: 'minutes', note: 'note', spentOn: 'spent_on', amountMinor: 'amount_minor', category: 'category' };
  for (const [k, v] of Object.entries(d)) {
    if (k === 'phone') set.phone_enc = v === null ? null : await ctx.encrypt('phone', v as string);
    else if (k === 'taxId') set.tax_id_enc = v === null ? null : await ctx.encrypt('taxId', v as string);
    else set[map[k]] = v;
  }
  const assigns = Object.entries(set).map(([c, v]) => sql`${sql.ref(c)} = ${v}`);
  if (e === 'project' && (d as any).managerId && !(await sql`select 1 from users where id = ${(d as any).managerId} and status = 'ACTIVE'`.execute(ctx.trx)).rows.length) throw new HttpError(400, 'UNKNOWN_MANAGER');
  await sql`update ${T} set ${sql.join(assigns)} where id = ${op.id}`.execute(ctx.trx);
  return done(op.id);
}
