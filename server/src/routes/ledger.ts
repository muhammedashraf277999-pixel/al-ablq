import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { idempotencyKey, once } from '../idempotency.js';
import type { TenantCtx } from '../db.js';

const money = z.number().int().min(0).max(999_999_999_999_999);
const accountBody = z.object({ code: z.string().regex(/^[0-9A-Za-z.-]{1,20}$/), name: z.string().trim().min(2).max(120),
  type: z.enum(['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE']) }).strict();
const line = z.object({ accountId: uuid, debitMinor: money.default(0), creditMinor: money.default(0) }).strict()
  .refine((l) => (l.debitMinor > 0) !== (l.creditMinor > 0), 'a line is either a debit or a credit, and never zero');
const entryBody = z.object({ postedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), memo: z.string().trim().min(2).max(300),
  currency: z.string().regex(/^[A-Z]{3}$/), lines: z.array(line).min(2).max(50) }).strict();
const idParam = z.object({ id: uuid }).strict();
const listQuery = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50) }).strict();
const tbQuery = z.object({ asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict();

export type EntryInput = z.infer<typeof entryBody> & { reversesId?: string; sourceType?: string; sourceId?: string };
/** Posts one balanced entry inside the caller's transaction. Shared by the ledger routes and billing. */
export async function postEntry(ctx: TenantCtx, tenantId: string, userId: string, e: EntryInput) {
  const debit = e.lines.reduce((s, l) => s + l.debitMinor, 0), credit = e.lines.reduce((s, l) => s + l.creditMinor, 0);
  if (debit !== credit) throw new HttpError(400, 'UNBALANCED'); // friendly early error; the database enforces the same rule at commit
  const ids = [...new Set(e.lines.map((l) => l.accountId))];
  if (ids.length === 0) throw new HttpError(400, 'ACCOUNT_NOT_FOUND');
  const ok = (await sql<any>`select id from ledger_accounts where id in (${sql.join(ids)}) and active`.execute(ctx.trx)).rows.length;
  if (ok !== ids.length) throw new HttpError(400, 'ACCOUNT_NOT_FOUND');
  const id = (await sql<{ id: string }>`insert into journal_entries (tenant_id, posted_on, memo, currency, reverses_id, source_type, source_id, created_by)
    values (${tenantId}, ${e.postedOn}, ${e.memo}, ${e.currency}, ${e.reversesId ?? null}, ${e.sourceType ?? null}, ${e.sourceId ?? null}, ${userId}) returning id`.execute(ctx.trx)).rows[0].id;
  for (const l of e.lines) {
    await sql`insert into journal_lines (tenant_id, entry_id, account_id, debit_minor, credit_minor) values (${tenantId}, ${id}, ${l.accountId}, ${l.debitMinor}, ${l.creditMinor})`.execute(ctx.trx);
  }
  return id;
}

/** Posts the mirror image of an entry (once). Throws HttpError: NOT_FOUND, CANNOT_REVERSE_A_REVERSAL, ENTRY_HAS_NO_LINES, ALREADY_REVERSED. */
export async function reverseEntry(ctx: TenantCtx, tenantId: string, userId: string, id: string, memo?: string): Promise<string> {
  const e = (await sql<any>`select * from journal_entries where id = ${id}`.execute(ctx.trx)).rows[0];
  if (!e) throw notFound();
  if (e.reverses_id) throw conflict('CANNOT_REVERSE_A_REVERSAL');
  const lines = (await sql<any>`select account_id, debit_minor, credit_minor from journal_lines where entry_id = ${id}`.execute(ctx.trx)).rows;
  if (lines.length < 2) throw conflict('ENTRY_HAS_NO_LINES');
  try {
    return await postEntry(ctx, tenantId, userId, { postedOn: new Date().toISOString().slice(0, 10), memo: (memo ?? `Reversal of ${e.memo}`).slice(0, 300), currency: e.currency, reversesId: id,
      lines: lines.map((l: any) => ({ accountId: l.account_id, debitMinor: Number(l.credit_minor), creditMinor: Number(l.debit_minor) })) });
  } catch (err: any) { if (err?.code === '23505') throw conflict('ALREADY_REVERSED'); throw err; }
}

export async function ledgerRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  f.get('/ledger/accounts', { preHandler: guard({ perm: ['ledger', 'view'] }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ accounts: (await sql<any>`select id, code, name, type, active from ledger_accounts order by code`.execute(trx)).rows }));
  });
  f.post('/ledger/accounts', { preHandler: guard({ perm: ['ledger', 'create'] }) }, async (req, reply) => {
    const a = req.auth!; const b = parse(accountBody, req.body); const key = idempotencyKey(req.headers['idempotency-key']);
    const out = await d.db.withTenant(a.tenantId, (ctx) => once(ctx.trx, a.tenantId, key, 'ledger:account', b, async () => {
      let r: any;
      try { r = (await sql<any>`insert into ledger_accounts (tenant_id, code, name, type) values (${a.tenantId}, ${b.code}, ${b.name}, ${b.type}) returning id`.execute(ctx.trx)).rows[0]; }
      catch (e: any) { if (e?.code === '23505') throw conflict('ACCOUNT_CODE_TAKEN'); throw e; }
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'ledger.account_created', entity: 'ledger_account', entityId: r.id, after: b, ip: a.ip });
      return { status: 201, body: { id: r.id } };
    }));
    return reply.code(out.status).header('Idempotent-Replayed', String(out.replayed)).send(out.body);
  });

  // Entries are immutable. Mistakes are fixed by a reversing entry, never by editing.
  f.post('/ledger/entries', { preHandler: guard({ perm: ['ledger', 'create'] }) }, async (req, reply) => {
    const a = req.auth!; const b = parse(entryBody, req.body); const key = idempotencyKey(req.headers['idempotency-key']);
    const out = await d.db.withTenant(a.tenantId, (ctx) => once(ctx.trx, a.tenantId, key, 'ledger:entry', b, async () => {
      const id = await postEntry(ctx, a.tenantId, a.userId, b);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'ledger.posted', entity: 'journal_entry', entityId: id,
        after: { memo: b.memo, currency: b.currency, lines: b.lines.length, totalMinor: b.lines.reduce((s, l) => s + l.debitMinor, 0) }, ip: a.ip });
      return { status: 201, body: { id } };
    }));
    return reply.code(out.status).header('Idempotent-Replayed', String(out.replayed)).send(out.body);
  });
  f.post('/ledger/entries/:id/reverse', { preHandler: guard({ perm: ['ledger', 'create'] }) }, async (req, reply) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const key = idempotencyKey(req.headers['idempotency-key']);
    const out = await d.db.withTenant(a.tenantId, (ctx) => once(ctx.trx, a.tenantId, key, 'ledger:reverse:' + id, {}, async () => {
      const rid = await reverseEntry(ctx, a.tenantId, a.userId, id);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'ledger.reversed', entity: 'journal_entry', entityId: id, after: { reversalId: rid }, ip: a.ip });
      return { status: 201, body: { id: rid, reverses: id } };
    }));
    return reply.code(out.status).header('Idempotent-Replayed', String(out.replayed)).send(out.body);
  });

  f.get('/ledger/entries', { preHandler: guard({ perm: ['ledger', 'view'] }) }, async (req) => {
    const a = req.auth!; const q = parse(listQuery, req.query);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const entries = (await sql<any>`select id, posted_on, memo, currency, reverses_id, created_by, created_at from journal_entries
        where true ${q.from ? sql`and posted_on >= ${q.from}` : sql``} ${q.to ? sql`and posted_on <= ${q.to}` : sql``}
        order by posted_on desc, created_at desc limit ${q.limit}`.execute(trx)).rows;
      const lines = entries.length ? (await sql<any>`select entry_id, account_id, debit_minor, credit_minor from journal_lines where entry_id in (${sql.join(entries.map((e: any) => e.id))})`.execute(trx)).rows : [];
      return { entries: entries.map((e: any) => ({ id: e.id, postedOn: e.posted_on, memo: e.memo, currency: e.currency, reversesId: e.reverses_id, createdAt: e.created_at,
        lines: lines.filter((l: any) => l.entry_id === e.id).map((l: any) => ({ accountId: l.account_id, debitMinor: l.debit_minor, creditMinor: l.credit_minor })) })) };
    });
  });
  f.get('/ledger/trial-balance', { preHandler: guard({ perm: ['ledger', 'view'] }) }, async (req) => {
    const a = req.auth!; const q = parse(tbQuery, req.query);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const rows = (await sql<any>`select a.id, a.code, a.name, a.type, coalesce(sum(l.debit_minor), 0) as debit, coalesce(sum(l.credit_minor), 0) as credit
        from ledger_accounts a left join journal_lines l on l.account_id = a.id
        left join journal_entries e on e.id = l.entry_id ${q.asOf ? sql`and e.posted_on <= ${q.asOf}` : sql``}
        where (l.id is null or e.id is not null) group by a.id order by a.code`.execute(trx)).rows;
      const accounts = rows.map((r: any) => ({ id: r.id, code: r.code, name: r.name, type: r.type, debitMinor: Number(r.debit), creditMinor: Number(r.credit) }));
      return { accounts, totalDebitMinor: accounts.reduce((s: number, x: any) => s + x.debitMinor, 0), totalCreditMinor: accounts.reduce((s: number, x: any) => s + x.creditMinor, 0) };
    });
  });

  // ---------- period lock ----------
  const day = z.object({ through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((x) => !Number.isNaN(Date.parse(x)), 'invalid date') }).strict();
  const reopenBody = z.object({ through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), reason: z.string().trim().min(5).max(300) }).strict();
  f.get('/ledger/period', { preHandler: guard({ perm: ['ledger', 'view'], allowReadOnly: true }) }, async (req) =>
    d.db.withTenant(req.auth!.tenantId, async ({ trx }) => ({ lockedThrough: (await sql<any>`select to_char(locked_through, 'YYYY-MM-DD') d from accounting_locks`.execute(trx)).rows[0]?.d ?? null })));
  f.post('/ledger/period/close', { preHandler: guard({ ownerOnly: true }) }, async (req) => {
    const a = req.auth!; const { through } = parse(day, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      if (through > new Date().toISOString().slice(0, 10)) throw new HttpError(400, 'FUTURE_DATE');
      const cur = (await sql<any>`select to_char(locked_through, 'YYYY-MM-DD') d from accounting_locks for update`.execute(trx)).rows[0]?.d as string | undefined;
      if (cur && through <= cur) throw conflict('ALREADY_CLOSED'); // closing only moves forward; use reopen to go back
      await sql`insert into accounting_locks (tenant_id, locked_through, updated_by) values (${a.tenantId}, ${through}, ${a.userId})
        on conflict (tenant_id) do update set locked_through = excluded.locked_through, updated_by = excluded.updated_by, updated_at = now()`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'ledger.period_closed', before: { through: cur ?? null }, after: { through }, ip: a.ip });
      return { lockedThrough: through };
    });
  });
  f.post('/ledger/period/reopen', { preHandler: guard({ ownerOnly: true }) }, async (req) => {
    const a = req.auth!; const b = parse(reopenBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const cur = (await sql<any>`select to_char(locked_through, 'YYYY-MM-DD') d from accounting_locks for update`.execute(trx)).rows[0]?.d as string | undefined;
      if (!cur) throw conflict('NOT_CLOSED');
      if (b.through && b.through >= cur) throw new HttpError(400, 'MUST_MOVE_BACK');
      if (b.through) await sql`update accounting_locks set locked_through = ${b.through}, updated_by = ${a.userId}, updated_at = now()`.execute(trx);
      else await sql`delete from accounting_locks`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'ledger.period_reopened', before: { through: cur }, after: { through: b.through, reason: b.reason }, ip: a.ip });
      return { lockedThrough: b.through };
    });
  });
}
