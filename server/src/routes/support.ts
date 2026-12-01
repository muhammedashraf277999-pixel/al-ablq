// Support access: the company owner grants the developer a time-limited window (read-only or edit); the developer enters from the Licence Studio.
// Nothing here is reachable by a support session itself (see guard.ts), so a developer can never extend or create their own access.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { COOKIE } from '../deps.js';
import { csrfFor, type Guard } from '../guard.js';
import { HttpError, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { notify } from '../notify.js';
import { sha256 as sha256hex } from '../crypto.js';
import { uuidv7 } from '../uuid7.js';

const grantBody = z.object({ hours: z.union([z.literal(1), z.literal(4), z.literal(24), z.literal(72)]), mode: z.enum(['READ', 'EDIT']) }).strict();
const idParam = z.object({ id: uuid }).strict();
const enterQuery = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
export const ENTER_KEY = (token: string) => `sup:enter:${sha256hex(token)}`;

export async function supportRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const owner = { preHandler: guard({ ownerOnly: true, allowLocked: true, allowReadOnly: true }) };
  const noSupport = (req: any) => { if (req.auth?.support) throw new HttpError(403, 'SUPPORT_BLOCKED'); };

  f.get('/support/grants', owner, async (req) => { const a = req.auth!; noSupport(req);
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({
      grants: (await sql<any>`select id, mode, expires_at, created_at, revoked_at, (revoked_at is null and expires_at > now()) as active from support_grants order by created_at desc limit 20`.execute(trx)).rows
        .map((g: any) => ({ id: g.id, mode: g.mode, expiresAt: g.expires_at, createdAt: g.created_at, revokedAt: g.revoked_at, active: g.active })),
      activity: (await sql<any>`select action, actor_type, after, created_at from audit_log where action like 'support.%' order by created_at desc limit 40`.execute(trx)).rows
        .map((e: any) => ({ action: e.action, actor: e.actor_type, detail: e.after, at: e.created_at })) })); });

  f.post('/support/grants', owner, async (req) => { const a = req.auth!; noSupport(req); const b = parse(grantBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`update support_grants set revoked_at = now() where revoked_at is null and expires_at > now()`.execute(trx); // one open grant at a time
      const id = uuidv7();
      const g = (await sql<any>`insert into support_grants (id, tenant_id, mode, expires_at, granted_by) values (${id}, ${a.tenantId}, ${b.mode}, now() + make_interval(hours => ${b.hours}), ${a.userId}) returning expires_at`.execute(trx)).rows[0];
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'support.granted', entity: 'support_grant', entityId: id, after: { mode: b.mode, hours: b.hours }, ip: a.ip });
      return { id, mode: b.mode, expiresAt: g.expires_at };
    }); });

  f.post('/support/grants/:id/revoke', owner, async (req) => { const a = req.auth!; noSupport(req); const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`update support_grants set revoked_at = now() where id = ${id} and revoked_at is null returning id`.execute(trx)).rows[0]; if (!r) throw notFound();
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'support.revoked', entity: 'support_grant', entityId: id, ip: a.ip });
      return { id, revoked: true };
    }); });

  // One-time link minted by the Licence Studio. Opens a short (15 min) tenant session as the owner's identity, marked as support: every change is audited as the developer.
  f.get('/support/enter', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { token } = parse(enterQuery, req.query);
    const raw = await d.redis.getdel(ENTER_KEY(token)); if (!raw) throw new HttpError(410, 'LINK_EXPIRED');
    const { adminId, tenantId, grantId } = JSON.parse(raw) as { adminId: string; tenantId: string; grantId: string };
    const ownerId = await d.db.withTenant(tenantId, async ({ trx }) => {
      const g = (await sql<any>`select 1 from support_grants where id = ${grantId} and revoked_at is null and expires_at > now()`.execute(trx)).rows[0]; if (!g) return null;
      const o = (await sql<any>`select id from users where is_owner and status = 'ACTIVE' limit 1`.execute(trx)).rows[0]; if (!o) return null;
      await audit(trx, tenantId, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'support.session_started', entity: 'support_grant', entityId: grantId, ip: req.ip });
      await notify(trx, tenantId, [o.id], { kind: 'support.session', title: 'A support session started', body: 'The developer opened your company under the access you granted. Every change is recorded under Settings > Security.', link: '/settings' });
      return o.id as string;
    });
    if (!ownerId) throw new HttpError(403, 'SUPPORT_NOT_ALLOWED');
    const sid = uuidv7(); const base = { secure: true, sameSite: 'strict' as const, path: '/' };
    reply.setCookie(COOKIE.at, await d.tokens.signAccess({ userId: ownerId, tenantId, sid, scope: 'full', sup: adminId, grant: grantId }), { ...base, httpOnly: true, maxAge: 15 * 60 });
    reply.setCookie(COOKIE.csrf, csrfFor(d, sid), { ...base, httpOnly: false, maxAge: 15 * 60 });
    return reply.redirect('/');
  });
}
