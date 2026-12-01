import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { type Deps } from '../deps.js';
import { HttpError, unauthorized, forbidden, notFound } from '../errors.js';
import { parse, slug, uuid } from '../validators.js';
import { randomToken, sha256 } from '../crypto.js';
import { uuidv7 } from '../uuid7.js';
import { audit } from '../audit.js';
import { type Guard, setSessionCookies } from '../guard.js';
import { REMEMBER_DAYS, pickTenant, scopeFor } from './auth.js';
import { perIdentity } from '../antibot.js';

/** Sign in with the device's own unlock (fingerprint, face, Windows Hello PIN). The private key stays in the device; we keep the public key.
 *  A passkey is two factors in one (the device + the person), so it replaces both the password and the 6-digit code. */
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64url');
const ttl = 300;

export async function passkeyRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const extra = d.cfg.WEBAUTHN_ORIGINS.split(',').map((x) => x.trim()).filter(Boolean);
  const origins = [...d.cfg.ALLOWED_ORIGINS.split(',').map((x) => x.trim()).filter(Boolean), ...extra];
  /** The origin the browser really used. The Windows client forwards its own address in a header because it rewrites Origin for the server. */
  const originOf = (req: FastifyRequest): { origin: string; rpID: string } => {
    const h = String(req.headers['x-client-origin'] ?? ''); const o = extra.includes(h) ? h : String(req.headers.origin ?? '');
    let host = ''; try { host = new URL(o).hostname; } catch { /* fallthrough */ }
    const ok = origins.includes(o) || (!!host && (host === d.cfg.BASE_DOMAIN || host.endsWith('.' + d.cfg.BASE_DOMAIN)));
    if (!ok || !host) throw forbidden('ORIGIN_NOT_ALLOWED');
    const rp = d.cfg.WEBAUTHN_RP_ID; return { origin: o, rpID: rp && (host === rp || host.endsWith('.' + rp)) ? rp : host };
  };
  const keep = async (kind: string, data: object) => { const id = randomToken(16); await d.redis.set(`pk:${kind}:${id}`, JSON.stringify(data), 'EX', ttl); return id; };
  const take = async (kind: string, id: string) => { const k = `pk:${kind}:${id}`; const v = await d.redis.get(k); if (!v) throw new HttpError(400, 'CHALLENGE_EXPIRED'); await d.redis.del(k); return JSON.parse(v); };
  const lim = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  const resp = z.object({ id: z.string().max(1400) }).passthrough();

  // ---- add a passkey to the signed-in account ----
  f.post('/auth/passkey/register/options', { preHandler: guard({ allowReadOnly: true }), ...lim }, async (req) => {
    const a = req.auth!; const { rpID } = originOf(req);
    const me = await d.db.withTenant(a.tenantId, async ({ trx }) => ({
      u: (await sql<any>`select email, full_name from users where id = ${a.userId}`.execute(trx)).rows[0],
      have: (await sql<any>`select credential_id from passkeys where user_id = ${a.userId} and rp_id = ${rpID}`.execute(trx)).rows as { credential_id: string }[] }));
    const options = await generateRegistrationOptions({ rpName: 'Muhandes Manager', rpID, userName: me.u.email, userDisplayName: me.u.full_name, userID: new TextEncoder().encode(a.userId), attestationType: 'none',
      excludeCredentials: me.have.map((c) => ({ id: c.credential_id })), authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    return { options, cid: await keep('reg', { challenge: options.challenge, userId: a.userId, tenantId: a.tenantId }) };
  });
  f.post('/auth/passkey/register/verify', { preHandler: guard({ allowReadOnly: true }), ...lim }, async (req) => {
    const a = req.auth!; const { origin, rpID } = originOf(req);
    const b = parse(z.object({ cid: z.string().max(100), response: resp, name: z.string().trim().min(1).max(80).default('Device') }).strict(), req.body);
    const st = await take('reg', b.cid); if (st.userId !== a.userId || st.tenantId !== a.tenantId) throw forbidden();
    const v = await verifyRegistrationResponse({ response: b.response as any, expectedChallenge: st.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }).catch(() => null);
    if (!v?.verified || !v.registrationInfo) throw new HttpError(400, 'PASSKEY_REJECTED');
    const c = v.registrationInfo.credential;
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`insert into passkeys (tenant_id, user_id, credential_id, public_key, counter, transports, rp_id, name) values (${a.tenantId}, ${a.userId}, ${c.id}, ${Buffer.from(c.publicKey)}, ${c.counter}, ${c.transports ?? []}, ${rpID}, ${b.name})`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.passkey_added', after: { name: b.name }, ip: a.ip });
    });
    return { ok: true };
  });
  f.get('/auth/passkeys', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    return { passkeys: (await d.db.withTenant(a.tenantId, ({ trx }) => sql<any>`select id, name, created_at, last_used_at from passkeys where user_id = ${a.userId} order by created_at`.execute(trx))).rows
      .map((r: any) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at })) };
  });
  f.delete('/auth/passkeys/:id', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!; const { id } = parse(z.object({ id: uuid }).strict(), req.params);
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      if (!(await sql`delete from passkeys where id = ${id} and user_id = ${a.userId} returning id`.execute(trx)).rows.length) throw notFound();
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.passkey_removed', ip: a.ip });
    });
    return { id };
  });

  // ---- sign in with a passkey (no username, no password) ----
  f.post('/auth/passkey/login/options', lim, async (req) => {
    const { rpID } = originOf(req); const b = parse(z.object({ tenant: slug.optional() }).strict(), req.body);
    const t = await pickTenant(d, req, b.tenant); if (!t || t.status !== 'ACTIVE') throw unauthorized('INVALID_CREDENTIALS');
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });   // no list: the device offers the passkeys it has for this site
    return { options, cid: await keep('auth', { challenge: options.challenge, tenantId: t.id }) };
  });
  f.post('/auth/passkey/login/verify', lim, async (req, reply) => {
    const { origin, rpID } = originOf(req); const b = parse(z.object({ cid: z.string().max(100), response: resp }).strict(), req.body);
    const invalid = () => unauthorized('INVALID_CREDENTIALS');
    if (await d.loginGuard.ipBlocked(req.ip)) throw new HttpError(429, 'TOO_MANY_ATTEMPTS');
    const st = await take('auth', b.cid); const tenantId = st.tenantId as string;
    const row = await d.db.withTenant(tenantId, async ({ trx }) => (await sql<any>`select p.id pid, p.public_key, p.counter, p.transports, p.rp_id, p.created_at, u.tokens_valid_after, u.id, u.status, u.is_owner, u.full_name, u.email, u.email_verified_at, u.totp_enabled, r.requires_2fa
      from passkeys p join users u on u.id = p.user_id left join roles r on r.id = u.role_id where p.credential_id = ${b.response.id}`.execute(trx)).rows[0]);
    const fail = async () => { await d.loginGuard.fail(tenantId, 'passkey', req.ip); throw invalid(); };
    if (!row || row.rp_id !== rpID) return fail();
    if (row.tokens_valid_after && new Date(row.created_at) < new Date(row.tokens_valid_after)) return fail();   // a password / 2FA reset cancels passkeys made before it
    const v = await verifyAuthenticationResponse({ response: b.response as any, expectedChallenge: st.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: { id: b.response.id, publicKey: new Uint8Array(row.public_key), counter: Number(row.counter), transports: row.transports } }).catch(() => null);
    if (!v?.verified) return fail();
    if (!row.email_verified_at) throw forbidden('EMAIL_NOT_VERIFIED');
    if (row.status === 'PENDING_APPROVAL') throw forbidden('PENDING_APPROVAL');
    if (row.status !== 'ACTIVE') throw forbidden('ACCOUNT_DISABLED');
    const sid = uuidv7(); const refresh = `${tenantId}.${randomToken(32)}`; const scope = scopeFor({ ...row, totp_enabled: true });   // the passkey is the second factor: no TOTP enrolment is demanded
    await d.db.withTenant(tenantId, async ({ trx }) => {
      await sql`update passkeys set counter = ${v.authenticationInfo.newCounter}, last_used_at = now() where id = ${row.pid}`.execute(trx);
      await sql`insert into refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at, ip, user_agent, remember) values (${tenantId}, ${row.id}, ${sid}, ${sha256(refresh)}, now() + make_interval(days => ${REMEMBER_DAYS}), ${req.ip}, ${String(req.headers['user-agent'] ?? '').slice(0, 200)}, true)`.execute(trx);
      await audit(trx, tenantId, { actorType: 'USER', actorId: row.id, action: 'auth.login_passkey', ip: req.ip });
    });
    const access = await d.tokens.signAccess({ userId: row.id, tenantId, sid, scope });
    const csrf = setSessionCookies(d, reply, access, refresh, sid, REMEMBER_DAYS);
    return { user: { id: row.id, fullName: row.full_name, email: row.email, isOwner: row.is_owner }, scope, csrfToken: csrf };
  });
}
