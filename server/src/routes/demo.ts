// One-click sample data so a new company can look around, and one click to remove it again. Everything goes through the normal operations pipeline.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError } from '../errors.js';
import { audit } from '../audit.js';
import { uuidv7 } from '../uuid7.js';
import { runOps } from './business.js';
import { z } from 'zod';
import { parse } from '../validators.js';

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

export async function demoRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const g = { preHandler: guard({ ownerOnly: true }) };

  f.post('/demo/seed', { ...g, config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req) => {
    const a = req.auth!;
    const empty = await d.db.withTenant(a.tenantId, async ({ trx }) => Number((await sql<any>`select (select count(*) from clients where deleted_at is null) + (select count(*) from projects where deleted_at is null) c`.execute(trx)).rows[0].c) === 0);
    if (!empty) throw new HttpError(409, 'NOT_EMPTY'); // never mix sample data into real records
    const clients = [['Nile Developments', 'info@nile-dev.example'], ['Giza Builders', 'hello@giza-builders.example'], ['Cairo Interiors', 'studio@cairo-interiors.example']].map(([name, email]) => ({ id: uuidv7(), name, email }));
    const projects = [
      { id: uuidv7(), c: 0, code: 'DEMO-01', name: 'Nile Tower: structural design', contract: 120_000_000, phase: 'final_design', specialty: 'structural', type: 'commercial', progress: 55 },
      { id: uuidv7(), c: 1, code: 'DEMO-02', name: 'Giza Villas: architecture', contract: 84_000_000, phase: 'preliminary', specialty: 'architecture', type: 'villa', progress: 30 },
      { id: uuidv7(), c: 2, code: 'DEMO-03', name: 'Cairo Office fit-out', contract: 36_000_000, phase: 'site', specialty: 'supervision', type: 'renovation', progress: 80 },
    ];
    const ops: any[] = [
      ...clients.map((c) => ({ opId: uuidv7(), entity: 'client', op: 'create', id: c.id, data: { name: c.name, email: c.email, notes: 'DEMO' } })),
      ...projects.map((p) => ({ opId: uuidv7(), entity: 'project', op: 'create', id: p.id, data: { clientId: clients[p.c].id, code: p.code, name: p.name, currency: 'EGP', contractMinor: p.contract, budgetMinor: Math.round(p.contract * 0.6), phase: p.phase, specialty: p.specialty, projectType: p.type, progressPct: p.progress, startOn: day(-60) } })),
      ...projects.map((p) => ({ opId: uuidv7(), entity: 'project', op: 'transition', id: p.id, action: 'start', baseVersion: 1 })),
      ...[0, 1, 2, 3, 4].flatMap((k) => projects.slice(0, 2).map((p, i) => ({ opId: uuidv7(), entity: 'time_entry', op: 'create', id: uuidv7(), data: { projectId: p.id, workDate: day(-k), minutes: 90 + 30 * ((k + i) % 4), note: 'Design review' } }))),
    ];
    const res = await runOps(d, a, ops, req.log); const bad = res.find((r: any) => r.status !== 'APPLIED');
    if (bad) throw new HttpError(500, 'DEMO_FAILED');
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      for (const [pi, p] of projects.entries()) { // contract instalments: one collected, one overdue (project 1), the rest upcoming
        const parts = 4; const each = Math.floor(p.contract / parts);
        for (let s = 1; s <= parts; s++) {
          const due = day(-45 + (s - 1) * 30 + pi * 5); const collected = s === 1 || (pi === 2 && s === 2);
          await sql`insert into payment_milestones (id, tenant_id, project_id, title, seq, amount_minor, currency, due_on, collected_on, method, reference, created_by)
            values (${uuidv7()}, ${a.tenantId}, ${p.id}, ${`Installment ${s}/${parts}`}, ${s}, ${each}, 'EGP', ${due}, ${collected ? due : null}, ${collected ? 'BANK' : null}, ${collected ? 'DEMO' : null}, ${a.userId})`.execute(trx);
        }
      }
      for (const [kind, category, amount, offset] of [['INCOME', 'Consulting', 4_500_000, -20], ['EXPENSE', 'Rent', 1_200_000, -15], ['EXPENSE', 'Software', 350_000, -10], ['EXPENSE', 'Utilities', 210_000, -8]] as const)
        await sql`insert into finance_entries (id, tenant_id, kind, category, amount_minor, currency, entry_date, description, created_by) values (${uuidv7()}, ${a.tenantId}, ${kind}, ${category}, ${amount}, 'EGP', ${day(offset)}, 'DEMO', ${a.userId})`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'demo.seeded', ip: a.ip });
    });
    return { clients: clients.length, projects: projects.length };
  });

  // Setup checklist for the owner's dashboard: what a new company has done so far.
  f.get('/onboarding', { preHandler: guard({ ownerOnly: true, allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const n = async (q: any) => Number((await q.execute(trx)).rows[0].c);
      const steps = { logo: !!(await sql<any>`select logo_mime is not null as has_logo from tenant_profile`.execute(trx)).rows[0]?.has_logo,
        client: (await n(sql`select count(*) c from clients where deleted_at is null`)) > 0, project: (await n(sql`select count(*) c from projects where deleted_at is null`)) > 0,
        team: (await n(sql`select count(*) c from users where status in ('ACTIVE','PENDING_APPROVAL')`)) > 1, time: (await n(sql`select (select count(*) from time_entries where deleted_at is null) + (select count(*) from invoices) c`)) > 0,
        payments: (await n(sql`select count(*) c from payment_milestones`)) > 0 };
      return { steps, done: Object.values(steps).filter(Boolean).length, total: Object.keys(steps).length };
    });
  });

  f.delete('/demo', g, async (req) => {
    const a = req.auth!;
    const found = await d.db.withTenant(a.tenantId, async ({ trx }) => {
      const pr = (await sql<any>`select id, version from projects where code like 'DEMO-%' and deleted_at is null`.execute(trx)).rows; const ids = pr.map((p: any) => p.id);
      const te = ids.length ? (await sql<any>`select id, version from time_entries where deleted_at is null and project_id = any(${ids}::uuid[])`.execute(trx)).rows : [];
      const cl = (await sql<any>`select id, version from clients where notes = 'DEMO' and deleted_at is null`.execute(trx)).rows;
      if (ids.length) await sql`delete from payment_milestones where project_id = any(${ids}::uuid[])`.execute(trx);
      await sql`update finance_entries set deleted_at = now() where description = 'DEMO' and deleted_at is null`.execute(trx);
      return { pr, te, cl };
    });
    const del = (entity: string, r: any) => ({ opId: uuidv7(), entity, op: 'delete', id: r.id, baseVersion: Number(r.version) });
    const res = await runOps(d, a, [...found.te.map((r: any) => del('time_entry', r)), ...found.pr.map((r: any) => del('project', r)), ...found.cl.map((r: any) => del('client', r))], req.log);
    await d.db.withTenant(a.tenantId, ({ trx }) => audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'demo.cleared', ip: a.ip }));
    return { removed: res.filter((r: any) => r.status === 'APPLIED').length };
  });

  // Owner-chosen erasure of whole data sets (not the books of record: projects, clients, time and invoices go through their own delete + audit flow). Needs the password again.
  const eraseBody = z.object({ password: z.string().min(1).max(200), scopes: z.array(z.enum(['tasks', 'finance', 'notifications'])).min(1).max(3) }).strict();
  f.post('/data/erase', { ...g, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req) => {
    const a = req.auth!; const b = parse(eraseBody, req.body);
    if (a.support) throw new HttpError(403, 'SUPPORT_BLOCKED');
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const u = (await sql<any>`select password_hash from users where id = ${a.userId}`.execute(trx)).rows[0];
      if (!u || !(await d.passwords.verify(u.password_hash, b.password))) throw new HttpError(401, 'INVALID_CREDENTIALS');
      const out: Record<string, number> = {};
      if (b.scopes.includes('tasks')) out.tasks = Number((await sql`delete from tasks`.execute(trx)).numAffectedRows ?? 0);
      if (b.scopes.includes('finance')) out.finance = Number((await sql`update finance_entries set deleted_at = now() where deleted_at is null`.execute(trx)).numAffectedRows ?? 0);
      if (b.scopes.includes('notifications')) out.notifications = Number((await sql`delete from notifications`.execute(trx)).numAffectedRows ?? 0);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'data.erased', ip: a.ip, after: { scopes: b.scopes, ...out } });
      return out;
    });
  });
}
