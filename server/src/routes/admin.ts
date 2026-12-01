import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, forbidden, notFound } from '../errors.js';
import { isSubset, parse, perms, uuid, type Perms } from '../validators.js';
import { randomToken, sha256 } from '../crypto.js';
import { audit, queueMail } from '../audit.js';
import { jsonb, type TenantCtx } from '../db.js';
import { idempotencyKey, once } from '../idempotency.js';
import { loadLicense } from '../license.js';
import type { AuthCtx } from '../deps.js';

const idParam = z.object({ id: uuid }).strict();
const decisionBody = z.object({
  decision: z.enum(['approve', 'reject']),
  roleId: uuid.optional(),
  note: z.string().trim().max(500).optional(),
}).strict();
const patchUserBody = z.object({ roleId: uuid.optional(), status: z.enum(['ACTIVE', 'SUSPENDED']).optional() })
  .strict().refine((b) => b.roleId !== undefined || b.status !== undefined, 'nothing to change');
const roleBody = z.object({ name: z.string().trim().min(2).max(60), permissions: perms, requires2fa: z.boolean().default(false) }).strict();
const rolePatch = z.object({ name: z.string().trim().min(2).max(60).optional(), permissions: perms.optional(), requires2fa: z.boolean().optional() })
  .strict().refine((b) => b.permissions !== undefined || b.requires2fa !== undefined || b.name !== undefined, 'nothing to change');
/** Money and salary screens always need two-factor sign-in, whatever the role's own switch says. */
const sensitive = (p?: Perms) => !!p && ((p.finance?.length ?? 0) > 0 || (p.payroll?.length ?? 0) > 0);
const linkBody = z.object({ ttlDays: z.number().int().min(1).max(30).default(7) }).strict();
const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.iso.datetime().optional() }).strict();

/** An admin may only hand out permissions they hold themselves (the owner holds all). */
export async function assignableRole(ctx: TenantCtx, a: AuthCtx, roleId: string) {
  const role = (await sql<any>`select id, name, permissions from roles where id = ${roleId}`.execute(ctx.trx)).rows[0];
  if (!role) throw new HttpError(400, 'ROLE_NOT_FOUND');
  if (!a.isOwner && !isSubset(role.permissions as Perms, a.permissions)) throw forbidden('CANNOT_GRANT_ABOVE_OWN');
  return role;
}

/** Seat limit: a per-tenant advisory lock serialises parallel approvals (the app role may not UPDATE subscriptions, so no row lock), then count. */
export async function ensureSeat(d: Deps, ctx: TenantCtx) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${'seats:' + ctx.tenantId}, 0))`.execute(ctx.trx);
  const lic = await loadLicense(ctx.trx, new Date(), await d.db.platformSettings());
  const used = Number((await sql<any>`select count(*) c from users where status = 'ACTIVE'`.execute(ctx.trx)).rows[0].c);
  if (used >= lic.maxUsers) throw conflict('SEAT_LIMIT_REACHED');
}

export async function adminRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  // ---- license overview (owner can still read it while LOCKED, to renew) ----
  f.get('/license', { preHandler: guard({ perm: ['license', 'view'], allowLocked: true, allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    const used = await d.db.withTenant(a.tenantId, async ({ trx }) =>
      Number((await sql<any>`select count(*) c from users where status = 'ACTIVE'`.execute(trx)).rows[0].c));
    const s = await d.db.platformSettings();
    return { license: a.license, seatsUsed: used, reminderDays: s.reminderDays };
  });

  // Names for people who review work (approvers, managers): ids and full names of ACTIVE members, nothing else.
  f.get('/directory', { preHandler: guard() }, async (req) => {
    const a = req.auth!;
    const ok = a.isOwner || (a.permissions.users ?? []).includes('view') || ['time', 'expenses'].some((s) => ['view', 'edit'].some((x) => (a.permissions[s as 'time'] ?? []).includes(x as 'view'))) || (a.permissions.projects ?? []).includes('edit');
    if (!ok) throw forbidden('PERMISSION_DENIED');
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ users: (await sql<any>`select id, full_name from users where status = 'ACTIVE' order by full_name`.execute(trx)).rows.map((u: any) => ({ id: u.id, fullName: u.full_name })) }));
  });

  // ---- join links ----
  f.post('/admin/join-links', { preHandler: guard({ perm: ['users', 'create'] }) }, async (req, reply) => {
    const a = req.auth!; const b = parse(linkBody, req.body);
    const code = randomToken(32);
    const row = await d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`insert into join_links (tenant_id, code_hash, expires_at, created_by)
        values (${a.tenantId}, ${sha256(code)}, now() + make_interval(days => ${b.ttlDays}), ${a.userId}) returning id, expires_at`.execute(trx)).rows[0];
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'join_link.created', entity: 'join_link', entityId: r.id, ip: a.ip });
      return r;
    });
    return reply.code(201).send({ id: row.id, code, expiresAt: row.expires_at }); // the code is shown once and stored hashed
  });
  f.delete('/admin/join-links/:id', { preHandler: guard({ perm: ['users', 'edit'] }) }, async (req, reply) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    const n = await d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = await sql`update join_links set active = false where id = ${id} and active returning id`.execute(trx);
      if (r.rows.length) await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'join_link.revoked', entity: 'join_link', entityId: id, ip: a.ip });
      return r.rows.length;
    });
    if (!n) throw notFound();
    return reply.code(204).send();
  });

  // ---- onboarding queue ----
  f.get('/admin/join-requests', { preHandler: guard({ perm: ['users', 'view'] }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const rows = (await sql<any>`select id, full_name, email, job_title, department, phone_enc, created_at from users
        where status = 'PENDING_APPROVAL' and email_verified_at is not null order by created_at`.execute(ctx.trx)).rows;
      return { requests: await Promise.all(rows.map(async (r: any) => ({ id: r.id, fullName: r.full_name, email: r.email,
        jobTitle: r.job_title, department: r.department, createdAt: r.created_at,
        phone: r.phone_enc ? await ctx.decrypt('phone', r.phone_enc) : null }))) };
    });
  });

  f.post('/admin/users/:id/decision', { preHandler: guard({ perm: ['users', 'edit'] }) }, async (req, reply) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(decisionBody, req.body);
    const key = idempotencyKey(req.headers['idempotency-key']);
    if (b.decision === 'approve' && !b.roleId) throw new HttpError(400, 'ROLE_REQUIRED');
    const out = await d.db.withTenant(a.tenantId, (ctx) => once(ctx.trx, a.tenantId, key, `decision:${id}`, b, async () => {
      const cur = (await sql<any>`select id, email, status from users where id = ${id} for update`.execute(ctx.trx)).rows[0];
      if (!cur) throw notFound();
      if (cur.status !== 'PENDING_APPROVAL') throw conflict('NOT_PENDING');
      let roleId: string | null = null;
      if (b.decision === 'approve') {
        await assignableRole(ctx, a, b.roleId!);
        await ensureSeat(d, ctx);
        roleId = b.roleId!;
      }
      const next = b.decision === 'approve' ? 'ACTIVE' : 'REJECTED';
      await sql`update users set status = ${next}, role_id = ${roleId}, decided_by = ${a.userId}, decided_at = now(), decision_note = ${b.note ?? null}
        where id = ${id}`.execute(ctx.trx);
      await queueMail(ctx.trx, a.tenantId, cur.email, next === 'ACTIVE' ? 'Your account was approved' : 'Your request was declined',
        next === 'ACTIVE' ? 'You can now sign in.' : (b.note ?? 'Contact your administrator for details.'));
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: `user.${b.decision}`, entity: 'user', entityId: id,
        before: { status: 'PENDING_APPROVAL' }, after: { status: next, roleId }, ip: a.ip });
      return { status: 200, body: { id, status: next, roleId } };
    }));
    return reply.code(out.status).header('Idempotent-Replayed', String(out.replayed)).send(out.body);
  });

  f.get('/admin/users', { preHandler: guard({ perm: ['users', 'view'] }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ users: (await sql<any>`select u.id, u.full_name, u.email, u.status, u.is_owner,
      u.job_title, u.department, u.role_id, r.name as role_name, u.totp_enabled from users u left join roles r on r.id = u.role_id
      order by u.created_at`.execute(trx)).rows.map((u: any) => ({ id: u.id, fullName: u.full_name, email: u.email, status: u.status,
      isOwner: u.is_owner, jobTitle: u.job_title, department: u.department, roleId: u.role_id, role: u.role_name, totpEnabled: u.totp_enabled })) }));
  });

  f.patch('/admin/users/:id', { preHandler: guard({ perm: ['users', 'edit'] }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(patchUserBody, req.body);
    if (id === a.userId) throw forbidden('CANNOT_EDIT_SELF');
    const result = await d.db.withTenant(a.tenantId, async (ctx) => {
      const cur = (await sql<any>`select id, status, is_owner, role_id from users where id = ${id} for update`.execute(ctx.trx)).rows[0];
      if (!cur) throw notFound();
      if (cur.is_owner) throw forbidden('OWNER_PROTECTED');
      if (cur.status === 'PENDING_APPROVAL' || cur.status === 'REJECTED') throw conflict('USE_DECISION_ENDPOINT');
      if (b.roleId) await assignableRole(ctx, a, b.roleId);
      if (b.status === 'ACTIVE' && cur.status === 'SUSPENDED') await ensureSeat(d, ctx);
      await sql`update users set role_id = ${b.roleId ?? cur.role_id}, status = ${b.status ?? cur.status},
        tokens_valid_after = ${b.status === 'SUSPENDED' ? sql`${new Date()}::timestamptz` : sql`tokens_valid_after`} where id = ${id}`.execute(ctx.trx); // reactivating must NOT revive tokens issued before the suspension
      if (b.status === 'SUSPENDED') await sql`update refresh_tokens set revoked_at = now() where user_id = ${id} and revoked_at is null`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'user.updated', entity: 'user', entityId: id,
        before: { status: cur.status, roleId: cur.role_id }, after: { status: b.status ?? cur.status, roleId: b.roleId ?? cur.role_id }, ip: a.ip });
      return { id, suspended: b.status === 'SUSPENDED' };
    });
    // Instant cut-off: the Redis blacklist invalidates the user's live access tokens, no waiting for the 15 minute expiry.
    if (result.suspended) await d.revocations.revokeUser(id);
    return { id, status: b.status, roleId: b.roleId };
  });

  // ---- roles ----
  f.get('/admin/roles', { preHandler: guard({ perm: ['roles', 'view'] }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ roles: (await sql<any>`select id, name, permissions, requires_2fa, is_system
      from roles order by name`.execute(trx)).rows.map((r: any) => ({ id: r.id, name: r.name, permissions: r.permissions, requires2fa: r.requires_2fa, isSystem: r.is_system })) }));
  });
  f.post('/admin/roles', { preHandler: guard({ perm: ['roles', 'create'] }) }, async (req, reply) => {
    const a = req.auth!; const b = parse(roleBody, req.body);
    const key = idempotencyKey(req.headers['idempotency-key']);
    if (!a.isOwner && !isSubset(b.permissions, a.permissions)) throw forbidden('CANNOT_GRANT_ABOVE_OWN');
    const out = await d.db.withTenant(a.tenantId, (ctx) => once(ctx.trx, a.tenantId, key, 'role:create', b, async () => {
      let r: any;
      try {
        r = (await sql<any>`insert into roles (tenant_id, name, permissions, requires_2fa) values (${a.tenantId}, ${b.name},
          ${jsonb(b.permissions)}, ${b.requires2fa || sensitive(b.permissions)}) returning id`.execute(ctx.trx)).rows[0];
      } catch (e: any) { if (e?.code === '23505') throw conflict('ROLE_NAME_TAKEN'); throw e; }
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'role.created', entity: 'role', entityId: r.id, after: b, ip: a.ip });
      return { status: 201, body: { id: r.id } };
    }));
    return reply.code(out.status).header('Idempotent-Replayed', String(out.replayed)).send(out.body);
  });
  f.patch('/admin/roles/:id', { preHandler: guard({ perm: ['roles', 'edit'] }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(rolePatch, req.body);
    if (b.permissions && !a.isOwner && !isSubset(b.permissions, a.permissions)) throw forbidden('CANNOT_GRANT_ABOVE_OWN');
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      const cur = (await sql<any>`select permissions, requires_2fa, is_system, name from roles where id = ${id} for update`.execute(trx)).rows[0];
      if (!cur) throw notFound();
      if (b.name !== undefined && cur.is_system) throw forbidden('SYSTEM_ROLE'); // built-in roles keep their names
      const nextPerms = b.permissions ?? cur.permissions;
      try {
        await sql`update roles set name = ${b.name ?? cur.name}, permissions = ${jsonb(nextPerms)}, requires_2fa = ${(b.requires2fa ?? cur.requires_2fa) || sensitive(nextPerms)} where id = ${id}`.execute(trx);
      } catch (e: any) { if (e?.code === '23505') throw conflict('ROLE_NAME_TAKEN'); throw e; }
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'role.updated', entity: 'role', entityId: id,
        before: { permissions: cur.permissions, requires2fa: cur.requires_2fa }, after: b, ip: a.ip });
    });
    return { id }; // permissions are read per request, so the change applies to live sessions immediately
  });

  f.delete('/admin/roles/:id', { preHandler: guard({ perm: ['roles', 'delete'] }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`select is_system, name from roles where id = ${id} for update`.execute(trx)).rows[0];
      if (!r) throw notFound(); if (r.is_system) throw forbidden('SYSTEM_ROLE');
      if (Number((await sql<any>`select count(*) c from users where role_id = ${id}`.execute(trx)).rows[0].c) > 0) throw conflict('ROLE_IN_USE'); // reassign people first
      await sql`delete from roles where id = ${id}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'role.deleted', entity: 'role', entityId: id, before: { name: r.name }, ip: a.ip });
      return { id };
    });
  });

  // ---- audit trail ----
  f.get('/admin/audit', { preHandler: guard({ perm: ['audit', 'view'] }) }, async (req) => {
    const a = req.auth!; const q = parse(auditQuery, req.query); const priv = a.isOwner || (a.permissions.license ?? []).includes('view');   // subscription events are part of the subscription: same audience
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ events: (await sql<any>`select id, actor_type, actor_id, action, entity, entity_id,
      before, after, ip, created_at from audit_log where true ${q.before ? sql`and created_at < ${q.before}` : sql``} ${priv ? sql`` : sql`and action not like 'subscription.%' and action not like 'license.%'`}
      order by created_at desc limit ${q.limit}`.execute(trx)).rows }));
  });
}
