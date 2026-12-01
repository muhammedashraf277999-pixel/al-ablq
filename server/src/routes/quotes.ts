// Price quotes: build from line items, send, mark accepted/rejected, and turn an accepted quote into a project (contract value = quote total).
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { jsonb } from '../db.js';
import { uuidv7 } from '../uuid7.js';
import { runOps } from './business.js';

const line = z.object({ description: z.string().trim().min(1).max(300), qty: z.number().positive().max(1_000_000), unitMinor: z.number().int().min(0).max(999_999_999_999) }).strict();
// No defaults in the shared shape: Zod 4 applies defaults inside .partial(), which would reset the tax rate on every edit.
const shape = { clientId: uuid, currency: z.string().regex(/^[A-Z]{3}$/), validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), taxBp: z.number().int().min(0).max(10000),
  notes: z.string().trim().max(2000).nullable().optional(), lines: z.array(line).min(1).max(50) };
const body = z.object({ ...shape, taxBp: shape.taxBp.default(0) }).strict();
const patch = z.object(shape).partial().strict();
const idP = z.object({ id: uuid }).strict();
const statusB = z.object({ status: z.enum(['SENT', 'ACCEPTED', 'REJECTED']) }).strict();
const convertB = z.object({ code: z.string().regex(/^[A-Za-z0-9._-]{2,30}$/), name: z.string().trim().min(2).max(160).optional() }).strict();

/** Integer money: line = round(qty x unit), tax = round(subtotal x bp / 10000). Computed here only; the browser never decides a total. */
export const totals = (lines: { qty: number; unitMinor: number }[], taxBp: number) => { const subtotal = lines.reduce((s, l) => s + Math.round(l.qty * l.unitMinor), 0); const tax = Math.round((subtotal * taxBp) / 10000); return { subtotal, tax, total: subtotal + tax }; };
const dto = (r: any, name?: string) => ({ id: r.id, number: r.number, status: r.status, clientId: r.client_id, clientName: name ?? r.client_name, currency: r.currency, validUntil: r.vu ?? null, taxBp: r.tax_bp, subtotalMinor: Number(r.subtotal_minor), taxMinor: Number(r.tax_minor), totalMinor: Number(r.total_minor),
  notes: r.notes, lines: r.lines, projectId: r.project_id, createdAt: r.created_at });
const SEL = sql`q.*, to_char(q.valid_until, 'YYYY-MM-DD') vu, c.name client_name`;

export async function quoteRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const g = (act: 'view' | 'create' | 'edit') => ({ preHandler: guard({ perm: ['billing', act], allowReadOnly: act === 'view' }) });

  f.get('/quotes', g('view'), async (req) => d.db.withTenant(req.auth!.tenantId, async ({ trx }) => ({ quotes: (await sql<any>`select ${SEL} from quotes q join clients c on c.id = q.client_id and c.tenant_id = q.tenant_id order by q.created_at desc limit 300`.execute(trx)).rows.map((r: any) => dto(r)) })));
  f.get('/quotes/:id', g('view'), async (req) => { const { id } = parse(idP, req.params);
    return d.db.withTenant(req.auth!.tenantId, async ({ trx }) => { const r = (await sql<any>`select ${SEL} from quotes q join clients c on c.id = q.client_id and c.tenant_id = q.tenant_id where q.id = ${id}`.execute(trx)).rows[0]; if (!r) throw notFound(); return dto(r); }); });

  f.post('/quotes', g('create'), async (req, reply) => {
    const a = req.auth!; const b = parse(body, req.body); const t = totals(b.lines, b.taxBp);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      if (!(await sql`select 1 from clients where id = ${b.clientId} and deleted_at is null`.execute(trx)).rows.length) throw new HttpError(400, 'CLIENT_NOT_FOUND');
      await sql`select pg_advisory_xact_lock(hashtextextended(${'quote:' + a.tenantId}, 0))`.execute(trx); // gap-free numbering per company
      const year = new Date().getUTCFullYear(); const n = Number((await sql<any>`select count(*) c from quotes where number like ${`Q-${year}-%`}`.execute(trx)).rows[0].c) + 1; const number = `Q-${year}-${String(n).padStart(4, '0')}`; const id = uuidv7();
      await sql`insert into quotes (id, tenant_id, number, client_id, currency, valid_until, tax_bp, subtotal_minor, tax_minor, total_minor, notes, lines, created_by)
        values (${id}, ${a.tenantId}, ${number}, ${b.clientId}, ${b.currency}, ${b.validUntil ?? null}, ${b.taxBp}, ${t.subtotal}, ${t.tax}, ${t.total}, ${b.notes ?? null}, ${jsonb(b.lines)}, ${a.userId})`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'quote.created', entity: 'quote', entityId: id, after: { number, total: t.total }, ip: a.ip });
      return reply.code(201).send({ id, number, totalMinor: t.total });
    });
  });

  f.patch('/quotes/:id', g('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idP, req.params); const b = parse(patch, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const cur = (await sql<any>`select * from quotes where id = ${id} for update`.execute(trx)).rows[0]; if (!cur) throw notFound(); if (cur.status !== 'DRAFT') throw new HttpError(409, 'QUOTE_LOCKED'); // a sent quote is what the client saw: copy it instead
      const lines = b.lines ?? cur.lines; const taxBp = b.taxBp ?? cur.tax_bp; const t = totals(lines, taxBp);
      await sql`update quotes set client_id = ${b.clientId ?? cur.client_id}, currency = ${b.currency ?? cur.currency}, valid_until = ${b.validUntil === undefined ? cur.valid_until : b.validUntil}, tax_bp = ${taxBp}, notes = ${b.notes === undefined ? cur.notes : b.notes},
        lines = ${jsonb(lines)}, subtotal_minor = ${t.subtotal}, tax_minor = ${t.tax}, total_minor = ${t.total}, updated_at = now() where id = ${id}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'quote.updated', entity: 'quote', entityId: id, ip: a.ip }); return { id, totalMinor: t.total };
    });
  });

  f.post('/quotes/:id/status', g('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idP, req.params); const { status } = parse(statusB, req.body);
    const allowed: Record<string, string[]> = { SENT: ['DRAFT'], ACCEPTED: ['SENT'], REJECTED: ['SENT'] };
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`update quotes set status = ${status}, updated_at = now() where id = ${id} and status = any(${allowed[status]}::text[]) returning id`.execute(trx)).rows[0]; if (!r) throw new HttpError(409, 'BAD_TRANSITION');
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: `quote.${status.toLowerCase()}`, entity: 'quote', entityId: id, ip: a.ip }); return { id, status };
    });
  });

  f.delete('/quotes/:id', g('edit'), async (req) => {
    const a = req.auth!; const { id } = parse(idP, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => { const r = (await sql<any>`delete from quotes where id = ${id} and status = 'DRAFT' returning id`.execute(trx)).rows[0]; if (!r) throw new HttpError(409, 'QUOTE_LOCKED');
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'quote.deleted', entity: 'quote', entityId: id, ip: a.ip }); return { id }; });
  });

  // Accepted quote -> a started project whose contract value is the quote total (tax excluded: contracts are tracked ex-VAT like invoices).
  f.post('/quotes/:id/convert', g('create'), async (req) => {
    const a = req.auth!; const { id } = parse(idP, req.params); const b = parse(convertB, req.body);
    const q = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select q.*, c.name client_name from quotes q join clients c on c.id = q.client_id and c.tenant_id = q.tenant_id where q.id = ${id}`.execute(trx)).rows[0]); if (!q) throw notFound();
    if (q.status !== 'ACCEPTED') throw new HttpError(409, 'NOT_ACCEPTED'); if (q.project_id) throw new HttpError(409, 'ALREADY_CONVERTED');
    const pid = uuidv7(); const res = await runOps(d, a, [{ opId: uuidv7(), entity: 'project', op: 'create', id: pid, data: { clientId: q.client_id, code: b.code, name: b.name ?? `${q.client_name} (${q.number})`, currency: q.currency, contractMinor: Number(q.subtotal_minor), budgetMinor: 0 } },
      { opId: uuidv7(), entity: 'project', op: 'transition', id: pid, action: 'start', baseVersion: 1 }], req.log);
    if (res[0].status !== 'APPLIED') throw new HttpError(res[0].error?.code === 'DUPLICATE' ? 409 : 400, res[0].error?.code ?? 'PROJECT_FAILED');
    await d.db.withTenant(a.tenantId, async ({ trx }) => { await sql`update quotes set project_id = ${pid}, updated_at = now() where id = ${id}`.execute(trx); await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'quote.converted', entity: 'quote', entityId: id, after: { projectId: pid }, ip: a.ip }); });
    return { projectId: pid };
  });
}
