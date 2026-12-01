// Company switcher: link several company accounts of the same person into one identity, then switch between them from the signed-in session.
// Security model: every account keeps its own password and 2FA. Linking needs the target account's password (+ its 2FA code); switching needs the SOURCE account's
// 2FA code (once per 10 minutes) and is refused if that would move from a 2FA-protected account into one with weaker protection than the target.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { verify as totpVerify } from 'otplib';
import { COOKIE, type Deps } from '../deps.js';
import { HttpError, forbidden, unauthorized } from '../errors.js';
import { email, parse, password, slug, uuid } from '../validators.js';
import { audit, queueMail } from '../audit.js';
import { randomToken, sha256 } from '../crypto.js';
import { uuidv7 } from '../uuid7.js';
import { csrfFor, setSessionCookies, type Guard } from '../guard.js';

const totp = z.string().regex(/^\d{6}$/);
const linkBody = z.object({ tenant: slug, email, password, totp: totp.optional() }).strict();
const switchBody = z.object({ tenantId: uuid, totp: totp.optional() }).strict();
const idP = z.object({ tenantId: uuid }).strict();
const MAX_MEMBERS = 10; const SWITCH_OK_SECONDS = 600;

export async function companyRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const lim = (max: number) => ({ config: { rateLimit: { max, timeWindow: '1 minute' } } });
  const g = { preHandler: guard({ allowReadOnly: true, allowLocked: true }) };
  const noSupport = (req: any) => { if (req.auth.support || req.auth.scope !== 'full') throw forbidden('NOT_ALLOWED'); };
  const p = d.db.platform;
  const code = async (userId: string, secret: string, c: string) => { const r = await totpVerify({ secret, token: c, epochTolerance: 30 }); return r.valid && (await d.redis.set(`totp:${userId}:${c}`, '1', 'EX', 90, 'NX')) === 'OK'; };
  const memberOf = async (tenantId: string, userId: string) => (await sql<any>`select identity_id from identity_members where tenant_id = ${tenantId} and user_id = ${userId}`.execute(p)).rows[0]?.identity_id as string | undefined;

  f.get('/me/companies', g, async (req) => {
    const a = req.auth!; const iid = await memberOf(a.tenantId, a.userId);
    // the links and company names are in the control database; what the person is in each company (owner, role, active) is read from THAT company's own database
    const links = iid ? (await sql<any>`select m.tenant_id, m.user_id, t.slug, t.name from identity_members m join tenants t on t.id = m.tenant_id where m.identity_id = ${iid} and t.status = 'ACTIVE' order by t.name`.execute(p)).rows
      : (await sql<any>`select t.id tenant_id, ${a.userId}::uuid user_id, t.slug, t.name from tenants t where t.id = ${a.tenantId}`.execute(p)).rows;
    const out: any[] = [];
    for (const l of links) {
      try { const u = await d.db.withTenant(l.tenant_id, async ({ trx }) => (await sql<any>`select u.is_owner, u.status, coalesce(r.name, '') role_name from users u left join roles r on r.id = u.role_id where u.id = ${l.user_id}`.execute(trx)).rows[0]);
        if (u && u.status === 'ACTIVE') out.push({ tenantId: l.tenant_id, slug: l.slug, name: l.name, isOwner: u.is_owner, role: u.is_owner ? 'OWNER' : u.role_name, current: l.tenant_id === a.tenantId }); } catch { /* a company that cannot be reached right now is left out of the list, never an error for the others */ }
    }
    return { companies: out };
  });

  f.post('/me/companies/link', { ...g, ...lim(8) }, async (req) => {
    const a = req.auth!; noSupport(req); const b = parse(linkBody, req.body); const invalid = () => unauthorized('INVALID_CREDENTIALS');
    if (await d.loginGuard.ipBlocked(req.ip)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS');
    const t = await d.db.resolveTenant(b.tenant);
    if (!t || t.status !== 'ACTIVE') { await d.passwords.burn(b.password); throw invalid(); }
    if (t.id === a.tenantId) throw new HttpError(400, 'SAME_COMPANY');
    if (await d.loginGuard.locked(t.id, b.email, req.ip)) { await d.passwords.burn(b.password); throw invalid(); }
    const found = await d.db.withTenant(t.id, async (ctx) => { const u = (await sql<any>`select id, password_hash, status, email_verified_at, totp_enabled, totp_secret_enc, full_name from users where email = ${b.email}`.execute(ctx.trx)).rows[0];
      return u ? { u, secret: u.totp_enabled ? await ctx.decrypt('totp', u.totp_secret_enc) : null } : null; });
    const fail = async (uid?: string) => { await d.loginGuard.fail(t.id, b.email, req.ip); await d.db.withTenant(t.id, (ctx) => audit(ctx.trx, t.id, { actorType: 'USER', actorId: uid, action: 'auth.link_failed', ip: req.ip })); throw invalid(); };
    if (!found) { await d.passwords.burn(b.password); return fail(); }
    const { u, secret } = found; if (!(await d.passwords.verify(u.password_hash, b.password))) return fail(u.id);
    if (!u.email_verified_at || u.status !== 'ACTIVE') throw forbidden('ACCOUNT_DISABLED');
    if (secret) { if (!b.totp) throw unauthorized('TOTP_REQUIRED'); if (!(await code(u.id, secret, b.totp))) return fail(u.id); }
    await d.loginGuard.reset(t.id, b.email, req.ip);
    await p.transaction().execute(async (trx) => {
      const mine = await memberOf(a.tenantId, a.userId); const theirs = await memberOf(t.id, u.id);
      if (mine && theirs) throw new HttpError(409, mine === theirs ? 'ALREADY_LINKED' : 'ALREADY_LINKED_ELSEWHERE');
      let iid = mine ?? theirs;
      if (!iid) { iid = (await sql<any>`insert into identities default values returning id`.execute(trx)).rows[0].id; await sql`insert into identity_members (identity_id, tenant_id, user_id) values (${iid}, ${a.tenantId}, ${a.userId})`.execute(trx); }
      if ((await sql<any>`select count(*) c from identity_members where identity_id = ${iid}`.execute(trx)).rows[0].c >= MAX_MEMBERS) throw new HttpError(409, 'LINK_LIMIT');
      if (!mine && theirs) await sql`insert into identity_members (identity_id, tenant_id, user_id) values (${iid}, ${a.tenantId}, ${a.userId})`.execute(trx);
      if (mine) await sql`insert into identity_members (identity_id, tenant_id, user_id) values (${iid}, ${t.id}, ${u.id})`.execute(trx);
      if (!mine && !theirs) await sql`insert into identity_members (identity_id, tenant_id, user_id) values (${iid}, ${t.id}, ${u.id})`.execute(trx);
    });
    await d.db.withTenant(a.tenantId, ({ trx }) => audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.company_linked', after: { company: b.tenant }, ip: a.ip }));
    await d.db.withTenant(t.id, async ({ trx }) => { await audit(trx, t.id, { actorType: 'USER', actorId: u.id, action: 'auth.company_linked', ip: req.ip }); await queueMail(trx, t.id, (await sql<any>`select email from users where id = ${u.id}`.execute(trx)).rows[0].email, 'Your account was linked to another company', 'Your account in this company was linked to another company account of the same person so you can switch between them. If this was not you, change your password and unlink it in Settings.'); });
    return { linked: b.tenant };
  });

  f.post('/me/companies/switch', { ...g, ...lim(20) }, async (req, reply) => {
    const a = req.auth!; noSupport(req); const b = parse(switchBody, req.body);
    if (b.tenantId === a.tenantId) throw new HttpError(400, 'SAME_COMPANY');
    const iid = await memberOf(a.tenantId, a.userId); const target = iid ? (await sql<any>`select m.user_id, t.slug, t.status from identity_members m join tenants t on t.id = m.tenant_id where m.identity_id = ${iid} and m.tenant_id = ${b.tenantId}`.execute(p)).rows[0] : null;
    if (!target) throw forbidden('NOT_LINKED'); // same answer whether the company exists or not
    if (target.status !== 'ACTIVE' || (await d.revocations.tenantSuspended(b.tenantId))) throw forbidden('TENANT_SUSPENDED');
    const src = await d.db.withTenant(a.tenantId, async (ctx) => { const u = (await sql<any>`select totp_enabled, totp_secret_enc from users where id = ${a.userId}`.execute(ctx.trx)).rows[0]; return { on: !!u.totp_enabled, secret: u.totp_enabled ? await ctx.decrypt('totp', u.totp_secret_enc) : null }; });
    const dst = await d.db.withTenant(b.tenantId, async ({ trx }) => (await sql<any>`select u.id, u.status, u.is_owner, u.totp_enabled, r.requires_2fa from users u left join roles r on r.id = u.role_id where u.id = ${target.user_id}`.execute(trx)).rows[0]);
    if (!dst || dst.status !== 'ACTIVE') throw forbidden('ACCOUNT_DISABLED');
    if (dst.totp_enabled && !src.on) throw forbidden('SWITCH_NEEDS_2FA'); // never reach a 2FA-protected account from one that has no second factor
    if (src.on) { // fresh proof of the source account's second factor, valid for 10 minutes so several switches in a row do not nag
      const okKey = `sw:ok:${iid}`; if (!(await d.redis.get(okKey))) { if (!b.totp) throw unauthorized('TOTP_REQUIRED'); if (!(await code(a.userId, src.secret!, b.totp))) { await d.loginGuard.fail(a.tenantId, 'switch:' + a.userId, req.ip); throw unauthorized('INVALID_CREDENTIALS'); } await d.redis.set(okKey, '1', 'EX', SWITCH_OK_SECONDS); }
    }
    const sid = uuidv7(); const refresh = `${b.tenantId}.${randomToken(32)}`; const scope = (dst.is_owner || dst.requires_2fa) && !dst.totp_enabled ? 'enroll_2fa' : 'full';
    await d.db.withTenant(b.tenantId, async ({ trx }) => { await sql`insert into refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at, ip, user_agent, remember) values (${b.tenantId}, ${dst.id}, ${sid}, ${sha256(refresh)}, now() + make_interval(days => 7), ${req.ip}, ${String(req.headers['user-agent'] ?? '').slice(0, 200)}, false)`.execute(trx);
      await audit(trx, b.tenantId, { actorType: 'USER', actorId: dst.id, action: 'auth.switched_in', ip: req.ip }); });
    await d.db.withTenant(a.tenantId, async ({ trx }) => { await sql`update refresh_tokens set revoked_at = now() where family_id = ${a.sid} and revoked_at is null`.execute(trx); await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.switched_out', after: { to: target.slug }, ip: a.ip }); });
    await d.revocations.revokeSession(a.sid);
    const access = await d.tokens.signAccess({ userId: dst.id, tenantId: b.tenantId, sid, scope });
    if (!req.cookies[COOKIE.at]) return { company: target.slug, scope, accessToken: access, refreshToken: refresh, expiresIn: 900 }; // the Android app uses Bearer tokens
    const csrf = setSessionCookies(d, reply, access, refresh, sid); void csrfFor; return { company: target.slug, scope, csrfToken: csrf };
  });

  f.delete('/me/companies/:tenantId', g, async (req) => {
    const a = req.auth!; noSupport(req); const { tenantId } = parse(idP, req.params); const iid = await memberOf(a.tenantId, a.userId); if (!iid) throw new HttpError(404, 'NOT_FOUND');
    const m = (await sql<any>`delete from identity_members where identity_id = ${iid} and tenant_id = ${tenantId} returning user_id`.execute(p)).rows[0]; if (!m) throw new HttpError(404, 'NOT_FOUND');
    if (Number((await sql<any>`select count(*) c from identity_members where identity_id = ${iid}`.execute(p)).rows[0].c) <= 1) await sql`delete from identities where id = ${iid}`.execute(p);
    await d.db.withTenant(tenantId, ({ trx }) => audit(trx, tenantId, { actorType: 'USER', actorId: m.user_id, action: 'auth.company_unlinked', ip: a.ip }));
    return { unlinked: true };
  });
}
