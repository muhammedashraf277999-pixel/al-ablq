import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, forbidden, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { can } from '../sync.js';
import { notify } from '../notify.js';

const create = z.object({ title: z.string().trim().min(2).max(200), details: z.string().trim().max(2000).optional(), assigneeId: uuid.optional(), projectId: uuid.optional(),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict();
const setStatus = z.object({ status: z.enum(['OPEN', 'DONE', 'CANCELLED']) }).strict();
const idParam = z.object({ id: uuid }).strict();
const readBody = z.object({ ids: z.array(uuid).max(200).optional() }).strict();
const dto = (r: any) => ({ id: r.id, title: r.title, details: r.details, assigneeId: r.assignee_id, createdBy: r.created_by, projectId: r.project_id, dueOn: r.due_on && String(r.due_on).slice(0, 10), status: r.status, createdAt: r.created_at, doneAt: r.done_at });

export async function taskRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  // Everyone sees their own tasks and the ones they created; people who manage projects see all.
  f.get('/tasks', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!; const all = can(a, 'projects', 'edit');
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ tasks: (await sql<any>`select * from tasks where (${all} or assignee_id = ${a.userId} or created_by = ${a.userId})
      order by (status = 'OPEN') desc, due_on nulls last, created_at desc limit 500`.execute(trx)).rows.map(dto) }));
  });
  f.post('/tasks', { preHandler: guard() }, async (req, reply) => {
    const a = req.auth!; const b = parse(create, req.body); const assignee = b.assigneeId ?? a.userId;
    if (assignee !== a.userId && !can(a, 'projects', 'edit')) throw forbidden('PERMISSION_DENIED'); // assigning work to others needs a manager role
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      if (!(await sql`select 1 from users where id = ${assignee} and status = 'ACTIVE'`.execute(trx)).rows.length) throw new HttpError(400, 'UNKNOWN_ASSIGNEE');
      let r: any;
      try { r = (await sql<any>`insert into tasks (tenant_id, title, details, assignee_id, created_by, project_id, due_on) values (${a.tenantId}, ${b.title}, ${b.details ?? null}, ${assignee}, ${a.userId}, ${b.projectId ?? null}, ${b.dueOn ?? null}) returning *`.execute(trx)).rows[0]; }
      catch (e: any) { if (e?.code === '23503') throw new HttpError(400, 'UNKNOWN_PROJECT'); throw e; }
      if (assignee !== a.userId) await notify(trx, a.tenantId, [assignee], { kind: 'task.assigned', title: b.title, link: '/tasks' });
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'task.created', entity: 'task', entityId: r.id, ip: a.ip });
      return reply.code(201).send(dto(r));
    });
  });
  f.patch('/tasks/:id', { preHandler: guard() }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(setStatus, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const t = (await sql<any>`select * from tasks where id = ${id} for update`.execute(trx)).rows[0];
      if (!t || (t.assignee_id !== a.userId && t.created_by !== a.userId && !can(a, 'projects', 'edit'))) throw notFound(); // never confirm other people's tasks exist
      const r = (await sql<any>`update tasks set status = ${b.status}, done_at = ${b.status === 'DONE' ? sql`now()` : null} where id = ${id} returning *`.execute(trx)).rows[0];
      if (b.status === 'DONE' && t.created_by !== a.userId) await notify(trx, a.tenantId, [t.created_by], { kind: 'task.done', title: t.title, link: '/tasks' });
      return dto(r);
    });
  });

  f.get('/notifications', { preHandler: guard({ allowReadOnly: true, allowLocked: true }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const rows = (await sql<any>`select id, kind, title, body, link, read_at, created_at from notifications where user_id = ${a.userId} order by created_at desc limit 50`.execute(trx)).rows;
      const unread = Number((await sql<any>`select count(*) c from notifications where user_id = ${a.userId} and read_at is null`.execute(trx)).rows[0].c);
      return { unread, notifications: rows.map((r: any) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, link: r.link, read: !!r.read_at, createdAt: r.created_at })) };
    });
  });
  f.post('/notifications/read', { preHandler: guard({ allowReadOnly: true, allowLocked: true }) }, async (req) => {
    const a = req.auth!; const b = parse(readBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`update notifications set read_at = now() where user_id = ${a.userId} and read_at is null and (${b.ids === undefined} or id = any(${b.ids ?? []}::uuid[]))`.execute(trx);
      await sql`update announcement_deliveries x set status = 'READ', read_at = now() from notifications n where n.announcement_id = x.announcement_id and n.user_id = x.user_id and x.user_id = ${a.userId} and x.channel = 'in_app' and x.status in ('SENT', 'DELIVERED') and n.read_at is not null`.execute(trx);   // opening the notification is "read"
      return { ok: true };
    });
  });
}
