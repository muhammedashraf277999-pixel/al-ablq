import { sql } from 'kysely';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type Deps, COOKIE, hostTenant } from './deps.js';
import { HttpError, forbidden, unauthorized } from './errors.js';
import { hmac, safeEqual } from './crypto.js';
import { loadLicense } from './license.js';
import type { Perms, SCREENS, ACTIONS } from './validators.js';
import { admitTenant } from './admission.js';

export interface GuardOpts {
  perm?: [(typeof SCREENS)[number], (typeof ACTIONS)[number]];
  ownerOnly?: boolean;
  allowLocked?: boolean;    // reachable when the license is LOCKED (owner only)
  allowReadOnly?: boolean;  // writes still allowed in READ_ONLY (logout, refresh)
  allowEnroll?: boolean;    // reachable with an enroll_2fa scoped session
}
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

// Short-lived copy of one user's sign-in state (user row + role + company status + licence): it is the same for every request a page makes, and re-reading it costs half the database work of a request.
const ctxCache = new Map<string, { at: number; epoch: string; p: Promise<any> }>();

export const csrfFor = (d: Deps, sid: string) => hmac(d.cfg.CSRF_SECRET, sid);

export function makeGuard(d: Deps) {
  return (o: GuardOpts = {}) => async (req: FastifyRequest, _reply: FastifyReply) => {
    // Browsers use the HttpOnly cookie (+CSRF header); the Android app sends the same signed token as a Bearer header, which is not ambient and needs no CSRF.
    const auth = req.headers.authorization; const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
    const viaBearer = !req.cookies[COOKIE.at] && !!bearer; const raw = req.cookies[COOKIE.at] ?? bearer;
    if (!raw) throw unauthorized();
    let c;
    try { c = await d.tokens.verifyAccess(raw); } catch { throw unauthorized(); }
    if (await d.revocations.isRevoked(c)) throw unauthorized('SESSION_REVOKED');
    (req as any)._tid = c.tenantId; admitTenant(req, c.tenantId, d.cfg.TENANT_MAX_INFLIGHT);   // one company cannot use up the whole server

    if (await d.revocations.tenantSuspended(c.tenantId)) throw forbidden('TENANT_SUSPENDED');

    // The tenant in the token must match the tenant implied by the host (subdomain / custom domain).
    const ht = await hostTenant(d, req);
    if (ht && ht.id !== c.tenantId) throw forbidden('TENANT_MISMATCH');

    if (!SAFE.has(req.method) && !viaBearer) {
      const h = req.headers['x-csrf-token'];
      if (typeof h !== 'string' || !safeEqual(h, csrfFor(d, c.sid))) throw forbidden('CSRF');
    }

    const settings = await d.db.platformSettings();
    const load = () => d.db.withTenant(c.tenantId, async ({ trx }) => {
      const u = (await sql<any>`select u.id, u.status, u.is_owner, u.totp_enabled, u.tokens_valid_after, r.permissions, r.requires_2fa
        from users u left join roles r on r.id = u.role_id where u.id = ${c.userId}`.execute(trx)).rows[0];
      const ts = (await sql<{ s: string }>`select current_tenant_status() as s`.execute(trx)).rows[0]?.s;
      const sg = c.sup ? (await sql<any>`select mode, expires_at from support_grants where id = ${c.grant ?? null} and revoked_at is null and expires_at > now()`.execute(trx)).rows[0] : undefined;
      return u ? { u, ts, sg, license: await loadLicense(trx, new Date(), settings) } : null;
    });
    let ctx: any;
    if (d.cfg.GUARD_CACHE_MS > 0 && !c.sup) {
      // The cached value is the pending query itself, so the four calls a page makes at the same moment share one database read instead of making four.
      // The epoch changes whenever something that can alter a user's access was written (any change made by a signed-in user, or by the platform admin), in any server process.
      // A cached copy from an earlier epoch is never used, so a person sees their own 2FA enrolment, role or licence change at once; the TTL only bounds the rest.
      const [te, ae] = await d.redis.mget(`ge:${c.tenantId}`, 'ge:all'); const epoch = `${te ?? 0}:${ae ?? 0}`;
      const ck = `${c.tenantId}:${c.userId}`; let e = ctxCache.get(ck);
      if (!e || e.epoch !== epoch || Date.now() - e.at >= d.cfg.GUARD_CACHE_MS) {
        if (ctxCache.size > 20000) ctxCache.clear();
        const p = load(); e = { at: Date.now(), epoch, p }; ctxCache.set(ck, e); const mine = e; p.then((v) => { if (!v && ctxCache.get(ck) === mine) ctxCache.delete(ck); }, () => { if (ctxCache.get(ck) === mine) ctxCache.delete(ck); });
      }
      ctx = await e.p;
    } else ctx = await load();
    // Source of truth is the database; the Redis marker above is only a fast path (Redis may restart).
    if (ctx && ctx.ts !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED');
    if (!ctx || ctx.u.status !== 'ACTIVE') throw forbidden('ACCOUNT_DISABLED');
    // Database-backed cut-off: survives a Redis restart. Tokens issued before a password reset / suspension / 2FA reset are dead.
    if (ctx.u.tokens_valid_after && c.ims < new Date(ctx.u.tokens_valid_after).getTime()) throw unauthorized('SESSION_REVOKED');
    const isOwner = !!ctx.u.is_owner;
    if (c.sup) { // a developer's support session lives only while the owner's grant does, and cannot touch sign-in, 2FA or the grant itself
      if (!ctx.sg) throw unauthorized('SUPPORT_ENDED');
      if (ctx.sg.mode === 'READ' && !SAFE.has(req.method)) throw forbidden('SUPPORT_READ_ONLY');
      const path = req.url.slice(d.cfg.API_PREFIX.length);
      if ((path.startsWith('/auth/') && !path.startsWith('/auth/me') && !path.startsWith('/auth/logout')) || path.startsWith('/support/')) throw forbidden('SUPPORT_BLOCKED');
    }

    // Evaluated on every request (not only at login): a role change that adds requires_2fa must bite live sessions too.
    const mustEnroll = (isOwner || ctx.u.requires_2fa) && !ctx.u.totp_enabled;
    if ((c.scope === 'enroll_2fa' || mustEnroll) && !o.allowEnroll) throw forbidden('TWO_FACTOR_REQUIRED');

    const st = ctx.license.state;
    if (st === 'LOCKED' && !(o.allowLocked && isOwner)) throw new HttpError(402, 'LICENSE_LOCKED');
    if (st === 'READ_ONLY' && !SAFE.has(req.method) && !o.allowReadOnly) throw new HttpError(402, 'LICENSE_READ_ONLY');

    const permissions: Perms = isOwner ? {} : ((ctx.u.permissions as Perms) ?? {});
    if (o.ownerOnly && !isOwner) throw forbidden();
    if (o.perm && !isOwner && !(permissions[o.perm[0]] ?? []).includes(o.perm[1])) throw forbidden('PERMISSION_DENIED');

    if (!SAFE.has(req.method)) (req as any)._bumpTenant = c.tenantId;   // bumped after the response (when the change is committed), see app.ts
    req.auth = { userId: c.userId, tenantId: c.tenantId, sid: c.sid, scope: c.scope, isOwner,
                 permissions, license: ctx.license, ip: req.ip,
                 ...(c.sup && ctx.sg ? { support: { adminId: c.sup, grantId: c.grant!, mode: ctx.sg.mode, expiresAt: new Date(ctx.sg.expires_at).toISOString() } } : {}) };
  };
}

export type Guard = ReturnType<typeof makeGuard>;

export function setSessionCookies(d: Deps, reply: FastifyReply, access: string, refresh: string, sid: string, days = 7) {
  const base = { secure: true, sameSite: 'strict' as const, path: '/' };
  reply.setCookie(COOKIE.at, access, { ...base, httpOnly: true, maxAge: 15 * 60 });
  reply.setCookie(COOKIE.rt, refresh, { ...base, httpOnly: true, maxAge: days * 86400 });
  const csrf = csrfFor(d, sid);
  reply.setCookie(COOKIE.csrf, csrf, { ...base, httpOnly: false, maxAge: days * 86400 });
  return csrf;
}
export function clearSessionCookies(reply: FastifyReply) {
  for (const n of [COOKIE.at, COOKIE.rt, COOKIE.csrf]) reply.clearCookie(n, { path: '/', secure: true, sameSite: 'strict' });
}
