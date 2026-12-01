import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AuthCtx, Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, forbidden, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { once } from '../idempotency.js';
import { type Entity, applyOp, can, canSeeMoney, opSchema, ownRows, syncBody, toDto } from '../sync.js';

// `since` is a client cursor (an ISO timestamp with up to microseconds); `afterId` continues a page inside one entity.
const sinceQuery = z.object({ since: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/).optional(), afterId: uuid.optional(),
  entity: z.enum(['clients', 'projects', 'timeEntries', 'expenses']).optional() }).strict()
  .refine((q) => !q.afterId || (q.since && q.entity), 'afterId needs since and entity');
// updated_at is the transaction START time, so a write that began before a pull can commit after it. Handing out
// (now - LOOKBACK) as the next cursor makes such late commits visible; clients dedupe by id+version. Transactions are
// bounded below this value by statement_timeout / idle_in_transaction_session_timeout (see db.ts).
const LOOKBACK_SECONDS = 60;
const idParam = z.object({ id: uuid }).strict();
const LIMIT = 500;
const TABLES: { key: string; entity: Entity; table: string; screen: 'clients' | 'projects' | 'time' | 'expenses' }[] = [
  { key: 'clients', entity: 'client', table: 'clients', screen: 'clients' },
  { key: 'projects', entity: 'project', table: 'projects', screen: 'projects' },
  { key: 'timeEntries', entity: 'time_entry', table: 'time_entries', screen: 'time' },
  { key: 'expenses', entity: 'expense', table: 'expenses', screen: 'expenses' },
];

/** Applies a batch of operations as `a`: each atomic, idempotent on its opId, authorised on its own. Shared by /sync and the Master Node push. */
export async function runOps(d: Deps, a: AuthCtx, ops: unknown[], log: { error: (o: object, m: string) => void }): Promise<any[]> {
    const results: unknown[] = [];
    for (const raw of ops) {
      const id = (raw as any)?.opId;
      const parsed = opSchema.safeParse(raw);
      if (!parsed.success) { results.push({ opId: typeof id === 'string' ? id : null, status: 'REJECTED', error: { code: 'VALIDATION', message: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300) } }); continue; }
      const op = parsed.data;
      try {
        const out = await d.db.withTenant(a.tenantId, (ctx) => once(ctx.trx, a.tenantId, op.opId, 'sync:' + a.userId, op, async () => {
          const r = await applyOp(ctx, a, op);
          if (r.status === 'APPLIED' && !r.noop) await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: `${op.entity}.${op.op === 'transition' ? op.action : op.op}`, entity: op.entity, entityId: op.id, ip: a.ip });
          return { status: 200, body: { status: r.status, record: r.record, ...(r.status === 'CONFLICT' ? { serverVersion: r.serverVersion } : {}) } };
        }));
        results.push({ opId: op.opId, replayed: out.replayed, ...(out.body as object) });
      } catch (e: any) {
        if (e instanceof HttpError) results.push({ opId: op.opId, status: 'REJECTED', error: { code: e.code } });
        else { log.error({ type: e?.name, code: e?.code }, 'sync op failed'); results.push({ opId: op.opId, status: 'REJECTED', error: { code: 'INTERNAL' } }); }
      }
    }
  return results;
}

/** Delta pull of the four synced entities. viewAll (Master Node replica) skips per-user visibility. */
export async function pullChanges(d: Deps, a: AuthCtx, q: z.infer<typeof sinceQuery>, viewAll = false) {
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const serverTime = (await sql<{ t: string }>`select to_char((clock_timestamp() - make_interval(secs => ${LOOKBACK_SECONDS})) at time zone 'utc',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t`.execute(ctx.trx)).rows[0].t;
      const changes: Record<string, unknown[]> = {}; const next: Record<string, { since: string; afterId: string }> = {};
      for (const t of TABLES) {
        if (q.entity && q.entity !== t.key) { changes[t.key] = []; continue; }
        if (!(viewAll || can(a, t.screen, 'view')) && !ownRows(t.entity)) { changes[t.key] = []; continue; }
        const mineOnly = ownRows(t.entity) && !(viewAll || can(a, t.screen, 'view'));
        const since = q.since ?? '1970-01-01T00:00:00.000000Z';
        const after = q.afterId ? sql`(updated_at, id) > (${since}::timestamptz, ${q.afterId}::uuid)` : sql`updated_at >= ${since}::timestamptz`;
        const rows = (await sql<any>`select *, to_char(updated_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_ts from ${sql.table(t.table)}
          where ${after} ${mineOnly ? sql`and user_id = ${a.userId}` : sql``} order by updated_at, id limit ${LIMIT + 1}`.execute(ctx.trx)).rows;
        if (rows.length > LIMIT) { rows.pop(); const last = rows[rows.length - 1]; next[t.key] = { since: last.cursor_ts, afterId: last.id }; }
        changes[t.key] = await Promise.all(rows.map((r: any) => toDto(ctx, t.entity, r, a)));
      }
      return { serverTime, hasMore: Object.keys(next).length > 0, next, changes };
    });
}

export async function businessRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  /**
   * The ONLY write path for clients, projects, time and expenses. Online UIs send a batch of one;
   * offline clients flush their outbox. Each operation is atomic and idempotent on its opId (UUIDv7), is authorised
   * individually, and a rejected operation never blocks the ones after it. Licence state and user status are
   * enforced by the guard before anything is applied.
   */
  f.post('/sync', { preHandler: guard() }, async (req) => {
    const a = req.auth!; const { ops } = parse(syncBody, req.body);
    return { results: await runOps(d, a, ops, req.log), serverTime: new Date().toISOString() };
  });

  // Delta pull for offline clients: everything the caller may see that changed since the cursor, tombstones included.
  // Pages of an entity are ordered by (updated_at, id); when `next[entity]` is present, call again with its since+afterId+entity.
  // When no `next` is returned, use `serverTime` (already shifted back by the lookback) as the next `since`.
  f.get('/sync/changes', { preHandler: guard({ allowReadOnly: true }) }, async (req) => pullChanges(d, req.auth!, parse(sinceQuery, req.query)));

  // Project health: budget against APPROVED expenses and hours only.
  f.get('/projects/:id/summary', { preHandler: guard({ perm: ['projects', 'view'] }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    if (!canSeeMoney(a)) throw forbidden('PERMISSION_DENIED'); // budgets and spend are financial
    const r = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select p.id, p.code, p.name, p.status, p.currency, p.budget_minor,
      coalesce((select sum(amount_minor) from expenses where project_id = p.id and status = 'APPROVED' and deleted_at is null), 0) as expenses_minor,
      coalesce((select sum(minutes) from time_entries where project_id = p.id and status = 'APPROVED' and deleted_at is null), 0) as minutes
      from projects p where p.id = ${id} and p.deleted_at is null`.execute(trx)).rows[0]);
    if (!r) throw notFound();
    const budget = Number(r.budget_minor), spent = Number(r.expenses_minor);
    return { id: r.id, code: r.code, name: r.name, status: r.status, currency: r.currency, budgetMinor: budget, approvedExpensesMinor: spent,
      approvedMinutes: Number(r.minutes), budgetUsedPct: budget > 0 ? Math.round((spent / budget) * 1000) / 10 : null };
  });
}
