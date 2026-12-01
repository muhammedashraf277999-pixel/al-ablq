import { requireHuman, requireHumanIfRisky, perIdentity } from '../antibot.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { generateSecret, generateURI, verify as totpVerify } from 'otplib';
import { type Deps, COOKIE, hostTenant } from '../deps.js';
import { HttpError, forbidden, unauthorized } from '../errors.js';
import { email, parse, password, slug, type Perms } from '../validators.js';
import { passwordProblem } from '../password.js';
import { randomToken, safeEqual, sha256 } from '../crypto.js';
import { randomBytes } from 'node:crypto';
import { uuidv7 } from '../uuid7.js';
import { audit, queueMail } from '../audit.js';
import { consumeOneTime, issueOneTime, tokenTenant } from '../onetime.js';
import { type Guard, clearSessionCookies, csrfFor, setSessionCookies } from '../guard.js';
import type { Scope } from '../session.js';

const totpCode = z.string().regex(/^\d{6}$/);
const recoveryCode = z.string().regex(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
export const REMEMBER_DAYS = 30;
const mobileFields = { deviceToken: z.string().min(20).max(100).optional(), remember: z.boolean().optional(), client: z.literal('mobile').optional(), deviceName: z.string().trim().max(60).optional() }; // Android app: tokens in the JSON body instead of cookies
const refreshBody = z.object({ client: z.literal('mobile'), refreshToken: z.string().min(20).max(300) }).strict();
const loginBody = z.object({ tenant: slug.optional(), email, password, totp: totpCode.optional(), recoveryCode: recoveryCode.optional(), ...mobileFields }).strict()
  .refine((b) => !(b.totp && b.recoveryCode), 'send either totp or recoveryCode');
const regenBody = z.object({ password, code: totpCode }).strict();
const forgotBody = z.object({ tenant: slug.optional(), email }).strict();
const resetBody = z.object({ token: z.string().min(20).max(200), password }).strict();
const tokenBody = z.object({ token: z.string().min(20).max(200) }).strict();
const codeBody = z.object({ code: totpCode }).strict();

const REFRESH_DAYS = 7;
const RECOVERY_CODES = 10;
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** 10 codes of 50 random bits each. Shown once, stored only as SHA-256 (high entropy, so no slow hash needed). */
function newRecoveryCodes() {
  return Array.from({ length: RECOVERY_CODES }, () => {
    const b = randomBytes(10); const c = Array.from(b, (x) => ALPHA[x % 32]).join('');
    return `${c.slice(0, 5)}-${c.slice(5)}`;
  });
}
async function storeRecoveryCodes(ctx: { tenantId: string; trx: any }, userId: string, codes: string[]) {
  await sql`delete from recovery_codes where user_id = ${userId}`.execute(ctx.trx);
  for (const c of codes) await sql`insert into recovery_codes (tenant_id, user_id, code_hash) values (${ctx.tenantId}, ${userId}, ${sha256(c)})`.execute(ctx.trx);
}

export async function pickTenant(d: Deps, req: FastifyRequest, bodyTenant?: string) {
  const ht = await hostTenant(d, req);
  const bt = bodyTenant ? await d.db.resolveTenant(bodyTenant) : null;
  if (ht && bt && ht.id !== bt.id) return null;
  return ht ?? bt;
}

// Owners and roles flagged requires_2fa must enrol in TOTP before the session can do anything else.
export const scopeFor = (u: { is_owner: boolean; requires_2fa: boolean | null; totp_enabled: boolean }): Scope =>
  (u.is_owner || u.requires_2fa) && !u.totp_enabled ? 'enroll_2fa' : 'full';

async function totpOk(d: Deps, userId: string, secret: string, code: string) {
  const r = await totpVerify({ secret, token: code, epochTolerance: 30 });
  if (!r.valid) return false;
  return (await d.redis.set(`totp:${userId}:${code}`, '1', 'EX', 90, 'NX')) === 'OK'; // a code works once
}

export async function authRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const authLimit = { config: { rateLimit: { max: d.cfg.LOGIN_RATE_MAX, timeWindow: '1 minute' } } };

  f.post('/auth/login', authLimit, async (req, reply) => {
    const b = parse(loginBody, req.body);
    await perIdentity(d, 'login', `${b.tenant ?? ''}:${b.email}`, 20, 60); await requireHumanIfRisky(d, req);   // per person, whatever address the attempts come from
    const invalid = () => unauthorized('INVALID_CREDENTIALS'); // one answer for unknown tenant, unknown user, wrong password, lockout
    if (await d.loginGuard.ipBlocked(req.ip)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS');
    const t = await pickTenant(d, req, b.tenant);
    if (!t || t.status !== 'ACTIVE') { await d.passwords.burn(b.password); throw invalid(); }
    if (await d.loginGuard.locked(t.id, b.email, req.ip)) { await d.passwords.burn(b.password); throw invalid(); }

    const found = await d.db.withTenant(t.id, async (ctx) => {
      const u = (await sql<any>`select u.id, u.password_hash, u.status, u.is_owner, u.full_name, u.email, u.email_verified_at,
          u.totp_enabled, u.totp_secret_enc, u.tokens_valid_after, r.requires_2fa from users u left join roles r on r.id = u.role_id
          where u.email = ${b.email}`.execute(ctx.trx)).rows[0];
      if (!u) return null;
      return { u, secret: u.totp_enabled ? await ctx.decrypt('totp', u.totp_secret_enc) : null };
    });
    const fail = async (userId?: string) => {
      const { justLocked } = await d.loginGuard.fail(t.id, b.email, req.ip);
      await d.db.withTenant(t.id, async (ctx) => {
        await audit(ctx.trx, t.id, { actorType: 'USER', actorId: userId, action: 'auth.login_failed', ip: req.ip });
        if (justLocked) { // tell the real owner of the account, once an hour at most (never the person typing: an attacker learns nothing from this, and the answer below stays generic)
          await audit(ctx.trx, t.id, { actorType: 'USER', actorId: userId, action: 'auth.account_locked', ip: req.ip });
          if (userId && (await d.redis.set(`lockmail:${t.id}:${userId}`, '1', 'EX', 3600, 'NX')) === 'OK')
            await queueMail(ctx.trx, t.id, b.email, 'Your account was temporarily locked', 'There were several failed sign-in attempts on your account, so sign-in is paused for a short time and then works again by itself. If it was you, wait a few minutes. If it was not, change your password and contact your administrator.');
        }
      });
      throw invalid();
    };
    if (!found) { await d.passwords.burn(b.password); return fail(); }
    const { u, secret } = found;
    if (!(await d.passwords.verify(u.password_hash, b.password))) return fail(u.id);

    // Only after a correct password do we say anything about the account state.
    if (!u.email_verified_at) throw forbidden('EMAIL_NOT_VERIFIED');
    if (u.status === 'PENDING_APPROVAL') throw forbidden('PENDING_APPROVAL');
    if (u.status !== 'ACTIVE') throw forbidden('ACCOUNT_DISABLED');
    // A browser the user chose to remember skips the 6-digit code (never the password), until the token expires or the account's credentials were reset.
    let trusted = false; let deviceOut: string | undefined; const tdRaw = b.client === 'mobile' ? b.deviceToken : req.cookies[COOKIE.td]; // the Android app keeps its token in the Keystore and sends it in the body
    if (secret && tdRaw && !b.totp && !b.recoveryCode) {
      trusted = await d.db.withTenant(t.id, async ({ trx }) => {
        const row = (await sql<any>`select id from trusted_devices where token_hash = ${sha256(tdRaw)} and user_id = ${u.id} and expires_at > now() and created_at > coalesce(${u.tokens_valid_after ?? null}::timestamptz, '-infinity'::timestamptz)`.execute(trx)).rows[0];
        if (!row) return false;
        const next = randomToken(32); await sql`update trusted_devices set token_hash = ${sha256(next)}, last_used_at = now(), ip = ${req.ip} where id = ${row.id}`.execute(trx); // rotate on every use
        if (b.client === 'mobile') deviceOut = next; else reply.setCookie(COOKIE.td, next, { secure: true, sameSite: 'strict', path: '/', httpOnly: true, maxAge: REMEMBER_DAYS * 86400 });
        return true;
      });
    }
    if (secret && !trusted) {
      if (b.recoveryCode) { // second factor lost: a single-use recovery code replaces the TOTP (the password is still required)
        const left = await d.db.withTenant(t.id, async (ctx) => {
          const used = await sql`update recovery_codes set used_at = now() where user_id = ${u.id} and code_hash = ${sha256(b.recoveryCode!)} and used_at is null returning id`.execute(ctx.trx);
          if (!used.rows.length) return null;
          const n = Number((await sql<any>`select count(*) c from recovery_codes where user_id = ${u.id} and used_at is null`.execute(ctx.trx)).rows[0].c);
          await queueMail(ctx.trx, t.id, u.email, 'A recovery code was used to sign in', `A recovery code was used on your account. ${n} left. If this was not you, contact your administrator at once.`);
          await audit(ctx.trx, t.id, { actorType: 'USER', actorId: u.id, action: 'auth.recovery_code_used', after: { remaining: n }, ip: req.ip });
          return n;
        });
        if (left === null) return fail(u.id);
      } else {
        if (!b.totp) throw unauthorized('TOTP_REQUIRED');
        if (!(await totpOk(d, u.id, secret, b.totp))) return fail(u.id);
      }
    }

    const remember = !!b.remember || b.client === 'mobile'; const days = remember ? REMEMBER_DAYS : REFRESH_DAYS;
    if (secret && !trusted && (b.remember || b.client === 'mobile')) { // the code was just verified: skip it next time on this browser / this phone
      const tok = randomToken(32);
      await d.db.withTenant(t.id, ({ trx }) => sql`insert into trusted_devices (tenant_id, user_id, token_hash, expires_at, ip, user_agent) values (${t.id}, ${u.id}, ${sha256(tok)}, now() + make_interval(days => ${REMEMBER_DAYS}), ${req.ip}, ${String(req.headers['user-agent'] ?? '').slice(0, 200)})`.execute(trx));
      if (b.client === 'mobile') deviceOut = tok; else reply.setCookie(COOKIE.td, tok, { secure: true, sameSite: 'strict', path: '/', httpOnly: true, maxAge: REMEMBER_DAYS * 86400 });
    }
    const sid = uuidv7();
    const refresh = `${t.id}.${randomToken(32)}`;
    const scope = scopeFor(u);
    await d.db.withTenant(t.id, async ({ trx }) => {
      await sql`insert into refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at, ip, user_agent, remember)
        values (${t.id}, ${u.id}, ${sid}, ${sha256(refresh)}, now() + make_interval(days => ${days}), ${req.ip},
                ${b.client === 'mobile' ? `app:${b.deviceName ?? 'android'}` : String(req.headers['user-agent'] ?? '').slice(0, 200)}, ${remember})`.execute(trx);
      await audit(trx, t.id, { actorType: 'USER', actorId: u.id, action: b.client === 'mobile' ? 'auth.login_mobile' : 'auth.login', ip: req.ip });
    });
    await d.loginGuard.reset(t.id, b.email, req.ip);
    const access = await d.tokens.signAccess({ userId: u.id, tenantId: t.id, sid, scope });
    const me = { id: u.id, fullName: u.full_name, email: u.email, isOwner: u.is_owner };
    if (b.client === 'mobile') return { user: me, scope, accessToken: access, refreshToken: refresh, expiresIn: 900, ...(deviceOut ? { deviceToken: deviceOut } : {}) };
    const csrf = setSessionCookies(d, reply, access, refresh, sid, days);
    return { user: me, scope, csrfToken: csrf };
  });

  f.post('/auth/refresh', authLimit, async (req, reply) => {
    const mobile = (req.body as any)?.client === 'mobile' ? parse(refreshBody, req.body) : null;
    const raw = mobile ? mobile.refreshToken : req.cookies[COOKIE.rt];
    const tenantId = raw ? tokenTenant(raw) : null;
    if (!raw || !tenantId) throw unauthorized();
    if (tenantId && (await d.revocations.tenantSuspended(tenantId))) throw forbidden('TENANT_SUSPENDED');
    const csrfHeader = req.headers['x-csrf-token'];

    // Reuse handling must COMMIT (revoking the family), so the transaction returns an outcome instead of throwing.
    const out = await d.db.withTenant(tenantId, async ({ trx }) => {
      const row = (await sql<any>`select id, user_id, family_id, expires_at, used_at, revoked_at, remember from refresh_tokens
        where token_hash = ${sha256(raw)}`.execute(trx)).rows[0];
      if (!row) return { kind: 'invalid' as const };
      if ((await sql<{ s: string }>`select current_tenant_status() as s`.execute(trx)).rows[0]?.s !== 'ACTIVE') return { kind: 'suspended' as const };
      if (!mobile && (typeof csrfHeader !== 'string' || !safeEqual(csrfHeader, csrfFor(d, row.family_id)))) return { kind: 'csrf' as const };
      const killFamily = async (why: string) => {
        await sql`update refresh_tokens set revoked_at = now() where family_id = ${row.family_id} and revoked_at is null`.execute(trx);
        await audit(trx, tenantId, { actorType: 'USER', actorId: row.user_id, action: why, entity: 'session', entityId: row.family_id, ip: req.ip });
        return { kind: 'revoked' as const, family: row.family_id as string };
      };
      if (row.revoked_at || new Date(row.expires_at) <= new Date()) return { kind: 'invalid' as const };
      if (row.used_at) return killFamily('auth.refresh_reuse_detected'); // a rotated token came back: assume theft
      const u = (await sql<any>`select u.id, u.status, u.is_owner, u.totp_enabled, r.requires_2fa from users u
        left join roles r on r.id = u.role_id where u.id = ${row.user_id}`.execute(trx)).rows[0];
      if (!u || u.status !== 'ACTIVE') return killFamily('auth.refresh_denied');
      const claimed = await sql`update refresh_tokens set used_at = now() where id = ${row.id} and used_at is null and revoked_at is null returning id`.execute(trx);
      if (claimed.rows.length === 0) return killFamily('auth.refresh_reuse_detected'); // lost a race with a second use
      const next = `${tenantId}.${randomToken(32)}`;
      await sql`insert into refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at, ip, user_agent, remember)
        values (${tenantId}, ${u.id}, ${row.family_id}, ${sha256(next)}, now() + make_interval(days => ${row.remember ? REMEMBER_DAYS : REFRESH_DAYS}), ${req.ip},
                ${String(req.headers['user-agent'] ?? '').slice(0, 200)}, ${row.remember})`.execute(trx);
      return { kind: 'ok' as const, userId: u.id as string, family: row.family_id as string, next, scope: scopeFor(u), days: row.remember ? REMEMBER_DAYS : REFRESH_DAYS };
    });
    if (out.kind === 'suspended') throw forbidden('TENANT_SUSPENDED');
    if (out.kind === 'csrf') throw forbidden('CSRF');
    if (out.kind === 'revoked') { await d.revocations.revokeSession(out.family); clearSessionCookies(reply); throw unauthorized('SESSION_REVOKED'); }
    if (out.kind !== 'ok') { clearSessionCookies(reply); throw unauthorized(); }
    const access = await d.tokens.signAccess({ userId: out.userId, tenantId, sid: out.family, scope: out.scope });
    if (mobile) return { accessToken: access, refreshToken: out.next, expiresIn: 900, scope: out.scope };
    return { csrfToken: setSessionCookies(d, reply, access, out.next, out.family, out.days), scope: out.scope };
  });

  // "Forget my trusted devices": every browser asks for the 6-digit code again.
  f.post('/auth/trusted-devices/revoke', { preHandler: guard({ allowLocked: true, allowReadOnly: true }) }, async (req, reply) => {
    const a = req.auth!;
    await d.db.withTenant(a.tenantId, async ({ trx }) => { await sql`delete from trusted_devices where user_id = ${a.userId}`.execute(trx); await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.trusted_devices_revoked', ip: a.ip }); });
    reply.clearCookie(COOKIE.td, { path: '/', secure: true, sameSite: 'strict' }); return { revoked: true };
  });

  f.post('/auth/logout', async (req, reply) => {
    const raw = (req.body as any)?.client === 'mobile' ? parse(refreshBody, req.body).refreshToken : req.cookies[COOKIE.rt];
    const tenantId = raw ? tokenTenant(raw) : null;
    if (raw && tenantId) {
      const fam = await d.db.withTenant(tenantId, async ({ trx }) => {
        const r = (await sql<any>`update refresh_tokens set revoked_at = now() where family_id =
          (select family_id from refresh_tokens where token_hash = ${sha256(raw)}) and revoked_at is null returning family_id, user_id`.execute(trx)).rows[0];
        if (r) await audit(trx, tenantId, { actorType: 'USER', actorId: r.user_id, action: 'auth.logout', ip: req.ip });
        return r?.family_id as string | undefined;
      });
      if (fam) await d.revocations.revokeSession(fam);
    }
    clearSessionCookies(reply);
    return reply.code(204).send();
  });

  f.get('/auth/me', { preHandler: guard({ allowLocked: true, allowReadOnly: true, allowEnroll: true }) }, async (req) => {
    const a = req.auth!;
    let seats = 0;
    const u = await d.db.withTenant(a.tenantId, async ({ trx }) => {
      seats = Number((await sql<any>`select count(*) c from users where status = 'ACTIVE'`.execute(trx)).rows[0].c);
      return (await sql<any>`select u.id, u.full_name, u.email, u.job_title, u.department, u.is_owner, u.totp_enabled, av.version as avatar_version, u.phone_enc is not null as has_phone
        from users u left join user_avatars av on av.user_id = u.id and av.tenant_id = u.tenant_id where u.id = ${a.userId}`.execute(trx)).rows[0];
    });
    // the subscription (plan, dates, duration, seats, features) is for the owner and people who hold the licence permission only; everyone else learns just whether the system is usable
    const priv = a.isOwner || (a.permissions.license ?? []).includes('view');
    const lic = priv ? a.license : { state: a.license.state === 'EXPIRING' ? 'ACTIVE' : a.license.state, expiresAt: null, readOnlyUntil: null, daysLeft: null, maxUsers: 0, planName: null, features: {} };
    return { usage: priv ? { seats } : null, user: { id: u.id, fullName: u.full_name, email: u.email, jobTitle: u.job_title, department: u.department,
      isOwner: u.is_owner, totpEnabled: u.totp_enabled, avatarVersion: u.avatar_version ?? null }, scope: a.scope, permissions: a.permissions, license: lic, support: a.support ? { mode: a.support.mode, expiresAt: a.support.expiresAt } : null, system: await d.db.platformSettings().then((x) => ({ announcement: x.announcement, maintenance: x.maintenance, flags: x.flags })) };
  });

  // ---- TOTP enrolment ----
  const enroll = { preHandler: guard({ allowEnroll: true, allowLocked: true, allowReadOnly: true }) };
  f.post('/auth/totp/setup', enroll, async (req) => {
    const a = req.auth!;
    const secret = generateSecret();
    const ok = await d.db.withTenant(a.tenantId, async (ctx) => {
      const enc = await ctx.encrypt('totp', secret);
      const r = await sql`update users set totp_secret_enc = ${enc} where id = ${a.userId} and totp_enabled = false returning email`.execute(ctx.trx);
      return r.rows[0] as { email: string } | undefined;
    });
    if (!ok) throw new HttpError(409, 'TOTP_ALREADY_ENABLED');
    return { secret, otpauthUri: generateURI({ issuer: 'Muhandes Manager', label: ok.email, secret }) };
  });
  f.post('/auth/totp/enable', enroll, async (req, reply) => {
    const a = req.auth!;
    const b = parse(codeBody, req.body); let codes: string[] = [];
    const done = await d.db.withTenant(a.tenantId, async (ctx) => {
      const u = (await sql<any>`select totp_secret_enc, totp_enabled from users where id = ${a.userId}`.execute(ctx.trx)).rows[0];
      if (!u?.totp_secret_enc || u.totp_enabled) return false;
      if (!(await totpOk(d, a.userId, await ctx.decrypt('totp', u.totp_secret_enc), b.code))) return false;
      await sql`update users set totp_enabled = true where id = ${a.userId}`.execute(ctx.trx);
      codes = newRecoveryCodes(); await storeRecoveryCodes(ctx, a.userId, codes);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.totp_enabled', ip: req.ip });
      return true;
    });
    if (!done) throw new HttpError(400, 'INVALID_CODE');
    const access = await d.tokens.signAccess({ userId: a.userId, tenantId: a.tenantId, sid: a.sid, scope: 'full' });
    reply.setCookie(COOKIE.at, access, { secure: true, sameSite: 'strict', path: '/', httpOnly: true, maxAge: 15 * 60 });
    return { scope: 'full', recoveryCodes: codes }; // shown ONCE: store them offline
  });

  // New set of recovery codes (old ones die). Needs the password AND a current TOTP: a stolen session alone cannot mint codes.
  f.post('/auth/recovery-codes/regenerate', { preHandler: guard(), ...authLimit }, async (req) => {
    const a = req.auth!; const b = parse(regenBody, req.body);
    const u = await d.db.withTenant(a.tenantId, async (ctx) => { const r = (await sql<any>`select password_hash, totp_secret_enc, totp_enabled from users where id = ${a.userId}`.execute(ctx.trx)).rows[0];
      return r && { ...r, secret: r.totp_enabled ? await ctx.decrypt('totp', r.totp_secret_enc) : null }; });
    if (!u?.secret || !(await d.passwords.verify(u.password_hash, b.password)) || !(await totpOk(d, a.userId, u.secret, b.code))) throw new HttpError(400, 'INVALID_CREDENTIALS');
    const codes = newRecoveryCodes();
    await d.db.withTenant(a.tenantId, async (ctx) => { await storeRecoveryCodes(ctx, a.userId, codes);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.recovery_codes_regenerated', ip: req.ip }); });
    return { recoveryCodes: codes };
  });

  // ---- password reset: always 202, same timing whether or not the account exists ----
  f.post('/auth/forgot-password', authLimit, async (req, reply) => {
    const b = parse(forgotBody, req.body);
    await requireHuman(d, req); await perIdentity(d, 'forgot', `${b.tenant ?? ''}:${b.email}`, 5, 900);
    reply.code(202).send({ status: 'ACCEPTED' });
    setImmediate(async () => {
      try {
        const t = await pickTenant(d, req, b.tenant);
        if (!t || t.status !== 'ACTIVE') return;
        const n = await d.redis.incr(`fp:${t.id}:${b.email}`); await d.redis.expire(`fp:${t.id}:${b.email}`, 3600);
        if (n > 3) return; // mail-bomb protection
        await d.db.withTenant(t.id, async (ctx) => {
          const u = (await sql<any>`select id from users where email = ${b.email} and status = 'ACTIVE' and email_verified_at is not null`.execute(ctx.trx)).rows[0];
          if (!u) return;
          const token = await issueOneTime(ctx, u.id, 'reset_password', 15);
          await queueMail(ctx.trx, t.id, b.email, 'Reset your password', `${d.cfg.APP_URL}/reset-password?token=${token}`);
          await audit(ctx.trx, t.id, { actorType: 'USER', actorId: u.id, action: 'auth.reset_requested', ip: req.ip });
        });
      } catch (e: any) { req.log.error({ type: e?.name }, 'forgot-password failed'); }
    });
    return reply;
  });

  // "Which company is mine?": always answers 202 (no hint whether the address exists) and e-mails the list only to that address.
  f.post('/auth/find-company', authLimit, async (req, reply) => {
    const b = parse(z.object({ email }).strict(), req.body);
    await requireHuman(d, req); await perIdentity(d, 'find', b.email, 5, 900);
    reply.code(202).send({ status: 'ACCEPTED' });
    setImmediate(async () => {
      try {
        const n = await d.redis.incr(`fc:${b.email}`); await d.redis.expire(`fc:${b.email}`, 3600); if (n > 3) return; // mail-bomb protection
        // every company has its own database, so the address is looked up in each one (shared database first). This is rare and rate-limited per address and for the whole platform.
        const hour = Math.floor(Date.now() / 3_600_000); if ((await d.redis.incr(`fc:all:${hour}`)) > 300) return; await d.redis.expire(`fc:all:${hour}`, 7200);
        const rows: any[] = [];
        for (const k of await d.db.everyPlatform()) { try { rows.push(...(await sql<any>`select t.slug, t.name from users u join tenants t on t.id = u.tenant_id where u.email = ${b.email} and u.status = 'ACTIVE' and u.email_verified_at is not null and t.status = 'ACTIVE' and ${k === d.db.platform ? sql`t.db_name is null` : sql`true`} limit 20`.execute(k)).rows); } catch { /* an unreachable company database is skipped */ } if (rows.length >= 20) break; }
        rows.sort((x, y) => String(x.name).localeCompare(String(y.name)));
        if (!rows.length) return;
        await queueMail(d.db.platform, null, b.email, 'Your Muhandes Manager companies', `You asked which company this e-mail belongs to:\n\n${rows.map((r: any) => `${r.name}  -  company code: ${r.slug}`).join('\n')}\n\nSign in at ${d.cfg.APP_URL}/login`);
      } catch (e: any) { req.log.error({ type: e?.name }, 'find-company failed'); }
    });
    return reply;
  });

  f.post('/auth/reset-password', authLimit, async (req) => {
    const b = parse(resetBody, req.body);
    const tenantId = tokenTenant(b.token);
    const problem = passwordProblem(b.password);
    if (problem) throw new HttpError(400, problem);
    if (!tenantId) throw new HttpError(400, 'INVALID_TOKEN');
    const hash = await d.passwords.hash(b.password);
    const userId = await d.db.withTenant(tenantId, async (ctx) => {
      const uid = await consumeOneTime(ctx, b.token, 'reset_password');
      if (!uid) return null;
      // receiving the token by e-mail proves the mailbox works, so an invited member is verified by setting their first password
      await sql`update users set password_hash = ${hash}, tokens_valid_after = ${new Date()}, email_verified_at = coalesce(email_verified_at, now()) where id = ${uid}`.execute(ctx.trx);
      await sql`update refresh_tokens set revoked_at = now() where user_id = ${uid} and revoked_at is null`.execute(ctx.trx);
      const u = (await sql<any>`select email from users where id = ${uid}`.execute(ctx.trx)).rows[0];
      await queueMail(ctx.trx, tenantId, u.email, 'Your password was changed', 'If this was not you, contact your administrator immediately.');
      await audit(ctx.trx, tenantId, { actorType: 'USER', actorId: uid, action: 'auth.password_reset', ip: req.ip });
      return uid as string;
    });
    if (!userId) throw new HttpError(400, 'INVALID_TOKEN');
    await d.revocations.revokeUser(userId); // every live session dies instantly. 2FA is NOT bypassed by a reset.
    return { status: 'OK' };
  });

  f.post('/auth/resend-verification', authLimit, async (req, reply) => {
    const b = parse(forgotBody, req.body);
    await requireHuman(d, req); await perIdentity(d, 'resend', `${b.tenant ?? ''}:${b.email}`, 5, 900);
    reply.code(202).send({ status: 'ACCEPTED' }); // identical answer for every input
    setImmediate(async () => {
      try {
        const t = await pickTenant(d, req, b.tenant);
        if (!t || t.status !== 'ACTIVE') return;
        const n = await d.redis.incr(`rv:${t.id}:${b.email}`); await d.redis.expire(`rv:${t.id}:${b.email}`, 3600);
        if (n > 3) return;
        await d.db.withTenant(t.id, async (ctx) => {
          const u = (await sql<any>`select id from users where email = ${b.email} and email_verified_at is null and status in ('ACTIVE','PENDING_APPROVAL')`.execute(ctx.trx)).rows[0];
          if (!u) return;
          const token = await issueOneTime(ctx, u.id, 'verify_email', 60 * 24);
          await queueMail(ctx.trx, t.id, b.email, 'Verify your email', `${d.cfg.APP_URL}/verify-email?token=${token}`);
        });
      } catch (e: any) { req.log.error({ type: e?.name }, 'resend-verification failed'); }
    });
    return reply;
  });

  f.post('/auth/verify-email', authLimit, async (req) => {
    const b = parse(tokenBody, req.body);
    const tenantId = tokenTenant(b.token);
    if (!tenantId) throw new HttpError(400, 'INVALID_TOKEN');
    const ok = await d.db.withTenant(tenantId, async (ctx) => {
      const uid = await consumeOneTime(ctx, b.token, 'verify_email');
      if (!uid) return false;
      await sql`update users set email_verified_at = now() where id = ${uid}`.execute(ctx.trx);
      await audit(ctx.trx, tenantId, { actorType: 'USER', actorId: uid, action: 'auth.email_verified', ip: req.ip });
      return true;
    });
    if (!ok) throw new HttpError(400, 'INVALID_TOKEN');
    return { status: 'VERIFIED' };
  });
}
