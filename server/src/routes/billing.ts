import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AuthCtx, Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { idempotencyKey, once } from '../idempotency.js';
import type { TenantCtx } from '../db.js';
import { postEntry, reverseEntry } from './ledger.js';
import { uuidv7 } from '../uuid7.js';

// ---- money: integers only. Totals are computed here (and re-checked by the database); the client never sends one. ----
const lineAmount = (qMilli: number, unit: number) => Number((BigInt(qMilli) * BigInt(unit) + 500n) / 1000n);
const taxOf = (subtotal: number, bp: number) => Number((BigInt(subtotal) * BigInt(bp) + 5000n) / 10000n);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)), 'invalid date');
const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

const lineIn = z.object({ description: z.string().trim().min(1).max(300), quantityMilli: z.number().int().min(1).max(100_000_000),
  unitMinor: z.number().int().min(0).max(10_000_000_000) }).strict();
const taxBp = z.number().int().min(0).max(10000);
const createBody = z.object({ clientId: uuid, projectId: uuid.optional(), currency: z.string().regex(/^[A-Z]{3}$/), dueDate: date.optional(), taxBp: taxBp.optional(),
  memo: z.string().trim().max(1000).optional(), lines: z.array(lineIn).min(1).max(100) }).strict();
const fromProjectBody = z.object({ projectId: uuid, hourlyRateMinor: z.number().int().min(1).max(10_000_000_000).optional(), includeTime: z.boolean().default(true),
  includeExpenses: z.boolean().default(true), markupBp: z.number().int().min(0).max(10000).default(0), dueDate: date.optional(), taxBp: taxBp.optional(),
  memo: z.string().trim().max(1000).optional() }).strict().refine((b) => !b.includeTime || b.hourlyRateMinor, 'hourlyRateMinor is required when billing time')
  .refine((b) => b.includeTime || b.includeExpenses, 'nothing selected to bill');
const patchBody = z.object({ baseVersion: z.number().int().min(1), dueDate: date.nullable().optional(), taxBp: taxBp.optional(), memo: z.string().trim().max(1000).nullable().optional(),
  lines: z.array(lineIn).min(1).max(100).optional() }).strict();
const issueBody = z.object({ issueDate: date.optional() }).strict();
const paymentBody = z.object({ amountMinor: z.number().int().min(1).max(999_999_999_999_999), paidOn: date, method: z.enum(['CASH', 'BANK', 'CARD', 'WALLET', 'OTHER']),
  reference: z.string().trim().max(120).optional() }).strict();
const creditBody = z.object({ lines: z.array(lineIn).min(1).max(50), memo: z.string().trim().max(1000).optional() }).strict();
const settingsBody = z.object({ receivableAccountId: uuid, revenueAccountId: uuid, taxAccountId: uuid.nullable().optional(), cashAccountId: uuid, defaultTaxBp: taxBp }).strict();
const listQuery = z.object({ status: z.enum(['DRAFT', 'ISSUED', 'PAID', 'VOID']).optional(), clientId: uuid.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
const idParam = z.object({ id: uuid }).strict();
type Line = z.infer<typeof lineIn>;

function totals(lines: Line[], bp: number) {
  const amounts = lines.map((l) => lineAmount(l.quantityMilli, l.unitMinor));
  const subtotal = amounts.reduce((s, x) => s + x, 0), tax = taxOf(subtotal, bp);
  if (subtotal + tax >= 1e15) throw new HttpError(400, 'AMOUNT_TOO_LARGE');
  return { amounts, subtotal, tax, total: subtotal + tax };
}
async function insertLines(ctx: TenantCtx, invoiceId: string, lines: Line[], amounts: number[]) {
  for (let i = 0; i < lines.length; i++) {
    await sql`insert into invoice_lines (tenant_id, invoice_id, position, description, quantity_milli, unit_minor, amount_minor)
      values (${ctx.tenantId}, ${invoiceId}, ${i}, ${lines[i].description}, ${lines[i].quantityMilli}, ${lines[i].unitMinor}, ${amounts[i]})`.execute(ctx.trx);
  }
}
const lockInvoice = async (ctx: TenantCtx, id: string) => {
  const r = (await sql<any>`select * from invoices where id = ${id} for update`.execute(ctx.trx)).rows[0];
  if (!r) throw notFound();
  return r;
};
async function outstanding(ctx: TenantCtx, inv: any): Promise<number> {
  const r = (await sql<any>`select coalesce((select sum(amount_minor) from invoice_payments where invoice_id = ${inv.id}), 0) as paid,
    coalesce((select sum(total_minor) from invoices where credits_invoice_id = ${inv.id} and status = 'ISSUED'), 0) as credited`.execute(ctx.trx)).rows[0];
  return Number(inv.total_minor) - Number(r.paid) - Number(r.credited);
}
async function settingsOf(ctx: TenantCtx) {
  const s = (await sql<any>`select * from billing_settings`.execute(ctx.trx)).rows[0];
  if (!s) throw conflict('BILLING_NOT_CONFIGURED');
  return s;
}
async function nextNumber(ctx: TenantCtx, year: number, prefix: string) {
  const n = (await sql<{ last: number }>`insert into invoice_counters (tenant_id, year, prefix, last) values (${ctx.tenantId}, ${year}, ${prefix}, 1)
    on conflict (tenant_id, year, prefix) do update set last = invoice_counters.last + 1 returning last`.execute(ctx.trx)).rows[0].last;
  return `${prefix}-${year}-${String(n).padStart(5, '0')}`;
}

/** DRAFT -> ISSUED: assigns the gapless number and posts the ledger entry, all in the caller's transaction. */
async function finalize(ctx: TenantCtx, a: AuthCtx, inv: any, issueDate: string) {
  const s = await settingsOf(ctx);
  if (Number(inv.total_minor) <= 0) throw conflict('EMPTY_INVOICE');
  if (Number(inv.tax_minor) > 0 && !s.tax_account_id) throw conflict('TAX_ACCOUNT_REQUIRED');
  const isCredit = inv.kind === 'CREDIT_NOTE';
  const number = await nextNumber(ctx, Number(issueDate.slice(0, 4)), isCredit ? 'CN' : 'INV');
  const lines = [
    isCredit ? { accountId: s.revenue_account_id, debitMinor: Number(inv.subtotal_minor), creditMinor: 0 } : { accountId: s.receivable_account_id, debitMinor: Number(inv.total_minor), creditMinor: 0 },
    ...(isCredit && Number(inv.tax_minor) > 0 ? [{ accountId: s.tax_account_id, debitMinor: Number(inv.tax_minor), creditMinor: 0 }] : []),
    ...(isCredit ? [{ accountId: s.receivable_account_id, debitMinor: 0, creditMinor: Number(inv.total_minor) }]
      : [{ accountId: s.revenue_account_id, debitMinor: 0, creditMinor: Number(inv.subtotal_minor) },
         ...(Number(inv.tax_minor) > 0 ? [{ accountId: s.tax_account_id, debitMinor: 0, creditMinor: Number(inv.tax_minor) }] : [])]),
  ];
  const entryId = await postEntry(ctx, ctx.tenantId, a.userId, { postedOn: issueDate, memo: `${isCredit ? 'Credit note' : 'Invoice'} ${number}`, currency: inv.currency, lines, sourceType: isCredit ? 'credit_note' : 'invoice', sourceId: inv.id });
  const due = inv.due_date ?? plusDays(issueDate, 30);
  await sql`update invoices set status = 'ISSUED', number = ${number}, issue_date = ${issueDate}, due_date = ${due}, journal_entry_id = ${entryId}, issued_at = now() where id = ${inv.id}`.execute(ctx.trx);
  await audit(ctx.trx, ctx.tenantId, { actorType: 'USER', actorId: a.userId, action: isCredit ? 'credit_note.issued' : 'invoice.issued', entity: 'invoice', entityId: inv.id,
    after: { number, totalMinor: Number(inv.total_minor), currency: inv.currency, journalEntryId: entryId }, ip: a.ip });
  return { number, entryId };
}

const dto = (r: any) => ({ id: r.id, kind: r.kind, number: r.number, status: r.status, clientId: r.client_id, projectId: r.project_id, creditsInvoiceId: r.credits_invoice_id, currency: r.currency,
  issueDate: r.issue_date, dueDate: r.due_date, taxBp: r.tax_bp, subtotalMinor: Number(r.subtotal_minor), taxMinor: Number(r.tax_minor), totalMinor: Number(r.total_minor), memo: r.memo,
  paidMinor: r.paid === undefined ? undefined : Number(r.paid), creditedMinor: r.credited === undefined ? undefined : Number(r.credited),
  outstandingMinor: r.paid === undefined ? undefined : (r.kind === 'STANDARD' && r.status === 'ISSUED' ? Number(r.total_minor) - Number(r.paid) - Number(r.credited) : 0), version: r.version, createdAt: r.created_at });

export async function billingRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const run = async (req: any, reply: any, perm: ['billing', 'view' | 'create' | 'edit'], route: string, body: unknown, fn: (ctx: TenantCtx, a: AuthCtx) => Promise<{ status: number; body: unknown }>) => {
    const a = req.auth as AuthCtx; const key = idempotencyKey(req.headers['idempotency-key']);
    const out = await d.db.withTenant(a.tenantId, (ctx) => once(ctx.trx, a.tenantId, key, route, body, () => fn(ctx, a)));
    return reply.code(out.status).header('Idempotent-Replayed', String(out.replayed)).send(out.body);
  };
  const g = (act: 'view' | 'create' | 'edit') => ({ preHandler: guard({ perm: ['billing', act] }) });

  // ---- accounts used for posting ----
  f.get('/billing/settings', g('view'), async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => { const s = (await sql<any>`select * from billing_settings`.execute(trx)).rows[0];
      return { configured: !!s, settings: s ? { receivableAccountId: s.receivable_account_id, revenueAccountId: s.revenue_account_id, taxAccountId: s.tax_account_id, cashAccountId: s.cash_account_id, defaultTaxBp: s.default_tax_bp } : null }; });
  });
  f.put('/billing/settings', g('edit'), async (req) => {
    const a = req.auth!; const b = parse(settingsBody, req.body);
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      const want: [string, string | null | undefined, string][] = [['receivable', b.receivableAccountId, 'ASSET'], ['cash', b.cashAccountId, 'ASSET'], ['revenue', b.revenueAccountId, 'REVENUE'], ['tax', b.taxAccountId, 'LIABILITY']];
      for (const [, id, type] of want) {
        if (!id) continue;
        const acc = (await sql<any>`select type, active from ledger_accounts where id = ${id}`.execute(trx)).rows[0];
        if (!acc || !acc.active) throw new HttpError(400, 'ACCOUNT_NOT_FOUND');
        if (acc.type !== type) throw new HttpError(400, 'ACCOUNT_TYPE_MISMATCH');
      }
      await sql`insert into billing_settings (tenant_id, receivable_account_id, revenue_account_id, tax_account_id, cash_account_id, default_tax_bp)
        values (${a.tenantId}, ${b.receivableAccountId}, ${b.revenueAccountId}, ${b.taxAccountId ?? null}, ${b.cashAccountId}, ${b.defaultTaxBp})
        on conflict (tenant_id) do update set receivable_account_id = excluded.receivable_account_id, revenue_account_id = excluded.revenue_account_id,
          tax_account_id = excluded.tax_account_id, cash_account_id = excluded.cash_account_id, default_tax_bp = excluded.default_tax_bp, updated_at = now()`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'billing.settings_updated', after: b, ip: a.ip });
    });
    return { status: 'OK' };
  });

  // ---- drafts ----
  f.post('/billing/invoices', g('create'), (req, reply) => {
    const b = parse(createBody, req.body);
    return run(req, reply, ['billing', 'create'], 'invoice:create', b, async (ctx, a) => {
      const c = (await sql<any>`select id from clients where id = ${b.clientId} and deleted_at is null`.execute(ctx.trx)).rows[0];
      if (!c) throw new HttpError(400, 'CLIENT_NOT_FOUND');
      if (b.projectId) {
        const p = (await sql<any>`select client_id, currency from projects where id = ${b.projectId} and deleted_at is null`.execute(ctx.trx)).rows[0];
        if (!p) throw new HttpError(400, 'PROJECT_NOT_FOUND');
        if (p.client_id !== b.clientId) throw new HttpError(400, 'PROJECT_CLIENT_MISMATCH');
        if (p.currency !== b.currency) throw new HttpError(400, 'CURRENCY_MISMATCH');
      }
      const bp = b.taxBp ?? (await sql<any>`select default_tax_bp from billing_settings`.execute(ctx.trx)).rows[0]?.default_tax_bp ?? 0; const t = totals(b.lines, bp);
      const id = (await sql<{ id: string }>`insert into invoices (tenant_id, client_id, project_id, currency, due_date, tax_bp, subtotal_minor, tax_minor, total_minor, memo, created_by)
        values (${a.tenantId}, ${b.clientId}, ${b.projectId ?? null}, ${b.currency}, ${b.dueDate ?? null}, ${bp}, ${t.subtotal}, ${t.tax}, ${t.total}, ${b.memo ?? null}, ${a.userId}) returning id`.execute(ctx.trx)).rows[0].id;
      await insertLines(ctx, id, b.lines, t.amounts);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'invoice.drafted', entity: 'invoice', entityId: id, after: { totalMinor: t.total, currency: b.currency }, ip: a.ip });
      return { status: 201, body: { id, subtotalMinor: t.subtotal, taxMinor: t.tax, totalMinor: t.total } };
    });
  });

  // Progress billing: approved, not-yet-billed hours and expenses of a project become one draft. Each item can be billed once.
  f.post('/billing/invoices/from-project', g('create'), (req, reply) => {
    const b = parse(fromProjectBody, req.body);
    return run(req, reply, ['billing', 'create'], 'invoice:from-project', b, async (ctx, a) => {
      const p = (await sql<any>`select id, client_id, currency, code from projects where id = ${b.projectId} and deleted_at is null`.execute(ctx.trx)).rows[0];
      if (!p) throw new HttpError(400, 'PROJECT_NOT_FOUND');
      const times = b.includeTime ? (await sql<any>`select id, minutes from time_entries where project_id = ${p.id} and status = 'APPROVED' and deleted_at is null and billed_invoice_id is null for update`.execute(ctx.trx)).rows : [];
      const exps = b.includeExpenses ? (await sql<any>`select id, amount_minor, category, spent_on from expenses where project_id = ${p.id} and status = 'APPROVED' and deleted_at is null and billed_invoice_id is null order by spent_on for update`.execute(ctx.trx)).rows : [];
      if (times.length === 0 && exps.length === 0) throw conflict('NOTHING_TO_BILL');
      const lines: Line[] = [];
      if (times.length) { const mins = times.reduce((s: number, r: any) => s + r.minutes, 0);
        lines.push({ description: `Professional time, ${p.code} (${Math.floor(mins / 60)}h ${mins % 60}m)`, quantityMilli: Math.round((mins * 1000) / 60), unitMinor: b.hourlyRateMinor! }); }
      for (const e of exps) lines.push({ description: `${e.category} (${e.spent_on})`.slice(0, 300), quantityMilli: 1000, unitMinor: Math.round((Number(e.amount_minor) * (10000 + b.markupBp)) / 10000) });
      if (lines.length > 100) throw new HttpError(400, 'TOO_MANY_LINES');
      const bp = b.taxBp ?? (await sql<any>`select default_tax_bp from billing_settings`.execute(ctx.trx)).rows[0]?.default_tax_bp ?? 0; const t = totals(lines, bp);
      const id = (await sql<{ id: string }>`insert into invoices (tenant_id, client_id, project_id, currency, due_date, tax_bp, subtotal_minor, tax_minor, total_minor, memo, created_by)
        values (${a.tenantId}, ${p.client_id}, ${p.id}, ${p.currency}, ${b.dueDate ?? null}, ${bp}, ${t.subtotal}, ${t.tax}, ${t.total}, ${b.memo ?? null}, ${a.userId}) returning id`.execute(ctx.trx)).rows[0].id;
      await insertLines(ctx, id, lines, t.amounts);
      if (times.length) await sql`update time_entries set billed_invoice_id = ${id} where id in (${sql.join(times.map((r: any) => r.id))})`.execute(ctx.trx);
      if (exps.length) await sql`update expenses set billed_invoice_id = ${id} where id in (${sql.join(exps.map((r: any) => r.id))})`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'invoice.drafted_from_project', entity: 'invoice', entityId: id, after: { projectId: p.id, timeEntries: times.length, expenses: exps.length, totalMinor: t.total }, ip: a.ip });
      return { status: 201, body: { id, totalMinor: t.total, timeEntries: times.length, expenses: exps.length } };
    });
  });

  f.patch('/billing/invoices/:id', g('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(patchBody, req.body);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const inv = await lockInvoice(ctx, id);
      if (inv.status !== 'DRAFT') throw conflict('NOT_DRAFT');
      if (inv.version !== b.baseVersion) throw conflict('VERSION_CONFLICT');
      const bp = b.taxBp ?? inv.tax_bp; let sub = Number(inv.subtotal_minor);
      if (b.lines) {
        const billed = (await sql<any>`select (select count(*) from time_entries where billed_invoice_id = ${id}) + (select count(*) from expenses where billed_invoice_id = ${id}) as n`.execute(ctx.trx)).rows[0].n;
        if (Number(billed) > 0) throw conflict('LINES_LOCKED'); // built from project work: delete the draft to release the items, then rebuild
        const t = totals(b.lines, bp);
        await sql`delete from invoice_lines where invoice_id = ${id}`.execute(ctx.trx); await insertLines(ctx, id, b.lines, t.amounts); sub = t.subtotal;
      }
      const tax = taxOf(sub, bp);
      await sql`update invoices set subtotal_minor = ${sub}, tax_minor = ${tax}, total_minor = ${sub + tax}, tax_bp = ${bp},
        due_date = ${b.dueDate === undefined ? inv.due_date : b.dueDate}, memo = ${b.memo === undefined ? inv.memo : b.memo} where id = ${id}`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'invoice.drafted_updated', entity: 'invoice', entityId: id, after: { totalMinor: sub + tax }, ip: a.ip });
      return { id, totalMinor: sub + tax };
    });
  });
  f.delete('/billing/invoices/:id', g('edit'), async (req, reply) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    await d.db.withTenant(a.tenantId, async (ctx) => {
      const inv = await lockInvoice(ctx, id);
      if (inv.status !== 'DRAFT') throw conflict('NOT_DRAFT');
      await sql`update time_entries set billed_invoice_id = null where billed_invoice_id = ${id}`.execute(ctx.trx);
      await sql`update expenses set billed_invoice_id = null where billed_invoice_id = ${id}`.execute(ctx.trx);
      await sql`delete from invoices where id = ${id}`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'invoice.draft_deleted', entity: 'invoice', entityId: id, ip: a.ip });
    });
    return reply.code(204).send();
  });

  // ---- lifecycle ----
  f.post('/billing/invoices/:id/issue', g('edit'), (req, reply) => {
    const { id } = parse(idParam, req.params); const b = parse(issueBody, req.body);
    return run(req, reply, ['billing', 'edit'], 'invoice:issue:' + id, b, async (ctx, a) => {
      const inv = await lockInvoice(ctx, id);
      if (inv.status !== 'DRAFT' || inv.kind !== 'STANDARD') throw conflict('NOT_DRAFT');
      const r = await finalize(ctx, a, inv, b.issueDate ?? today());
      return { status: 200, body: { id, number: r.number, journalEntryId: r.entryId } };
    });
  });

  f.post('/billing/invoices/:id/payments', g('create'), (req, reply) => {
    const { id } = parse(idParam, req.params); const b = parse(paymentBody, req.body);
    return run(req, reply, ['billing', 'create'], 'invoice:payment:' + id, b, async (ctx, a) => {
      const inv = await lockInvoice(ctx, id);
      if (inv.kind !== 'STANDARD' || inv.status !== 'ISSUED') throw conflict('NOT_PAYABLE');
      const left = await outstanding(ctx, inv);
      if (b.amountMinor > left) throw conflict('EXCEEDS_OUTSTANDING');
      const s = await settingsOf(ctx);
      const entryId = await postEntry(ctx, a.tenantId, a.userId, { postedOn: b.paidOn, memo: `Payment for ${inv.number}`, currency: inv.currency, sourceType: 'payment', sourceId: inv.id,
        lines: [{ accountId: s.cash_account_id, debitMinor: b.amountMinor, creditMinor: 0 }, { accountId: s.receivable_account_id, debitMinor: 0, creditMinor: b.amountMinor }] });
      const pid = (await sql<{ id: string }>`insert into invoice_payments (tenant_id, invoice_id, amount_minor, paid_on, method, reference, journal_entry_id, created_by)
        values (${a.tenantId}, ${id}, ${b.amountMinor}, ${b.paidOn}, ${b.method}, ${b.reference ?? null}, ${entryId}, ${a.userId}) returning id`.execute(ctx.trx)).rows[0].id;
      const remaining = left - b.amountMinor;
      if (remaining === 0) await sql`update invoices set status = 'PAID', paid_at = now() where id = ${id}`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'invoice.payment', entity: 'invoice', entityId: id, after: { paymentId: pid, amountMinor: b.amountMinor, method: b.method, remainingMinor: remaining }, ip: a.ip });
      return { status: 201, body: { id: pid, remainingMinor: remaining, status: remaining === 0 ? 'PAID' : 'ISSUED' } };
    });
  });

  f.post('/billing/invoices/:id/void', g('edit'), (req, reply) => {
    const { id } = parse(idParam, req.params);
    return run(req, reply, ['billing', 'edit'], 'invoice:void:' + id, {}, async (ctx, a) => {
      const inv = await lockInvoice(ctx, id);
      if (inv.kind !== 'STANDARD' || inv.status !== 'ISSUED') throw conflict('NOT_VOIDABLE');
      const x = (await sql<any>`select (select count(*) from invoice_payments where invoice_id = ${id}) as p, (select count(*) from invoices where credits_invoice_id = ${id}) as c`.execute(ctx.trx)).rows[0];
      if (Number(x.p) > 0) throw conflict('HAS_PAYMENTS');
      if (Number(x.c) > 0) throw conflict('HAS_CREDITS');
      const rid = await reverseEntry(ctx, a.tenantId, a.userId, inv.journal_entry_id, `Void of ${inv.number}`);
      await sql`update invoices set status = 'VOID', voided_at = now() where id = ${id}`.execute(ctx.trx);
      await sql`update time_entries set billed_invoice_id = null where billed_invoice_id = ${id}`.execute(ctx.trx); // the work can be billed again
      await sql`update expenses set billed_invoice_id = null where billed_invoice_id = ${id}`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'invoice.voided', entity: 'invoice', entityId: id, after: { number: inv.number, reversalEntryId: rid }, ip: a.ip });
      return { status: 200, body: { id, status: 'VOID' } };
    });
  });

  // A credit note corrects an issued invoice without touching it. It can never exceed what is still unpaid.
  f.post('/billing/invoices/:id/credit-note', g('edit'), (req, reply) => {
    const { id } = parse(idParam, req.params); const b = parse(creditBody, req.body);
    return run(req, reply, ['billing', 'edit'], 'invoice:credit:' + id, b, async (ctx, a) => {
      const orig = await lockInvoice(ctx, id);
      if (orig.kind !== 'STANDARD' || orig.status !== 'ISSUED') throw conflict('NOT_CREDITABLE');
      const t = totals(b.lines, orig.tax_bp);
      const left = await outstanding(ctx, orig);
      if (t.total > left) throw conflict('EXCEEDS_OUTSTANDING');
      const cnId = uuidv7();
      await sql`insert into invoices (id, tenant_id, kind, client_id, project_id, credits_invoice_id, currency, tax_bp, subtotal_minor, tax_minor, total_minor, memo, created_by)
        values (${cnId}, ${a.tenantId}, 'CREDIT_NOTE', ${orig.client_id}, ${orig.project_id}, ${id}, ${orig.currency}, ${orig.tax_bp}, ${t.subtotal}, ${t.tax}, ${t.total}, ${b.memo ?? `Credit for ${orig.number}`}, ${a.userId})`.execute(ctx.trx);
      await insertLines(ctx, cnId, b.lines, t.amounts);
      const cn = (await sql<any>`select * from invoices where id = ${cnId}`.execute(ctx.trx)).rows[0];
      const r = await finalize(ctx, a, cn, today());
      if (left - t.total === 0) await sql`update invoices set status = 'PAID', paid_at = now() where id = ${id}`.execute(ctx.trx);
      return { status: 201, body: { id: cnId, number: r.number, totalMinor: t.total, remainingMinor: left - t.total } };
    });
  });

  // ---- reads ----
  const withMoney = sql`coalesce((select sum(amount_minor) from invoice_payments p where p.invoice_id = i.id), 0) as paid,
    coalesce((select sum(total_minor) from invoices c where c.credits_invoice_id = i.id and c.status = 'ISSUED'), 0) as credited`;
  f.get('/billing/invoices', g('view'), async (req) => {
    const a = req.auth!; const q = parse(listQuery, req.query);
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ invoices: (await sql<any>`select i.*, ${withMoney} from invoices i where true
      ${q.status ? sql`and i.status = ${q.status}` : sql``} ${q.clientId ? sql`and i.client_id = ${q.clientId}` : sql``} order by i.created_at desc limit ${q.limit}`.execute(trx)).rows.map(dto) }));
  });
  f.get('/billing/invoices/:id', g('view'), async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const i = (await sql<any>`select i.*, ${withMoney} from invoices i where i.id = ${id}`.execute(trx)).rows[0];
      if (!i) throw notFound();
      const lines = (await sql<any>`select position, description, quantity_milli, unit_minor, amount_minor from invoice_lines where invoice_id = ${id} order by position`.execute(trx)).rows;
      const pays = (await sql<any>`select id, amount_minor, paid_on, method, reference, created_at from invoice_payments where invoice_id = ${id} order by created_at`.execute(trx)).rows;
      const credits = (await sql<any>`select id, number, total_minor, issue_date from invoices where credits_invoice_id = ${id} order by created_at`.execute(trx)).rows;
      return { invoice: dto(i), lines: lines.map((l: any) => ({ position: l.position, description: l.description, quantityMilli: Number(l.quantity_milli), unitMinor: Number(l.unit_minor), amountMinor: Number(l.amount_minor) })),
        payments: pays.map((p: any) => ({ id: p.id, amountMinor: Number(p.amount_minor), paidOn: p.paid_on, method: p.method, reference: p.reference })),
        creditNotes: credits.map((c: any) => ({ id: c.id, number: c.number, totalMinor: Number(c.total_minor), issueDate: c.issue_date })) };
    });
  });
  // Accounts receivable aging, per currency (amounts in different currencies are never added together).
  f.get('/billing/summary', g('view'), async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const rows = (await sql<any>`select i.currency, i.due_date, i.total_minor, ${withMoney} from invoices i where i.kind = 'STANDARD' and i.status = 'ISSUED'`.execute(trx)).rows;
      const out: Record<string, { outstandingMinor: number; overdueMinor: number; buckets: Record<string, number> }> = {};
      const now = Date.parse(today());
      for (const r of rows) {
        const left = Number(r.total_minor) - Number(r.paid) - Number(r.credited); if (left <= 0) continue;
        const c = (out[r.currency] ??= { outstandingMinor: 0, overdueMinor: 0, buckets: { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 } });
        const late = Math.floor((now - Date.parse(r.due_date)) / 86_400_000);
        const k = late <= 0 ? 'current' : late <= 30 ? '1-30' : late <= 60 ? '31-60' : late <= 90 ? '61-90' : '90+';
        c.buckets[k] += left; c.outstandingMinor += left; if (late > 0) c.overdueMinor += left;
      }
      return { currencies: out };
    });
  });
}
