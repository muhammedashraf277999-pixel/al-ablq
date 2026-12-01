// Android app support: version gate for forced updates, and in-app account deletion (a Google Play requirement for apps with accounts).
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError } from '../errors.js';
import { parse } from '../validators.js';
import { audit } from '../audit.js';
import { randomToken } from '../crypto.js';

const pushBody = z.object({ token: z.string().min(20).max(4096), platform: z.literal('android').default('android') }).strict();
const deleteBody = z.object({ password: z.string().min(1).max(200) }).strict();

export async function mobileRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  f.get('/public/app-config', async () => ({ apiVersion: 1, minAppVersion: d.cfg.MOBILE_MIN_VERSION, privacyUrl: `${d.cfg.APP_URL}/privacy`, deleteAccountUrl: `${d.cfg.APP_URL}/delete-account` }));

  // The app registers its Firebase token after sign-in and removes it on sign-out. A token belongs to one user at a time.
  f.post('/me/push-token', { preHandler: guard({ allowReadOnly: true }), config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req) => {
    const a = req.auth!; const b = parse(pushBody, req.body);
    try { await d.db.withTenant(a.tenantId, ({ trx }) => sql`insert into push_tokens (tenant_id, user_id, token, platform) values (${a.tenantId}, ${a.userId}, ${b.token}, ${b.platform}) on conflict (token) do update set user_id = excluded.user_id, tenant_id = excluded.tenant_id, last_seen_at = now()`.execute(trx)); } catch { throw new HttpError(409, 'TOKEN_IN_USE'); } // the phone is still registered to another company: sign out there first
    return { ok: true };
  });
  f.delete('/me/push-token', { preHandler: guard({ allowReadOnly: true, allowLocked: true }) }, async (req) => {
    const a = req.auth!; const b = parse(pushBody.pick({ token: true }).strict(), req.body);
    await d.db.withTenant(a.tenantId, ({ trx }) => sql`delete from push_tokens where token = ${b.token} and user_id = ${a.userId}`.execute(trx)); return { ok: true };
  });

  // Staff delete their own account: sign-in is cut off at once, personal details are erased, the work they logged stays (anonymised) for the company's books.
  // The owner cannot: closing the company is a separate, deliberate step.
  f.post('/me/delete-account', { preHandler: guard({ allowLocked: true, allowReadOnly: true }), config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req, reply) => {
    const a = req.auth!; const b = parse(deleteBody, req.body);
    if (a.support) throw new HttpError(403, 'SUPPORT_BLOCKED');
    if (a.isOwner) throw new HttpError(409, 'OWNER_CANNOT_DELETE');
    const ok = await d.db.withTenant(a.tenantId, async ({ trx }) => { const u = (await sql<any>`select password_hash from users where id = ${a.userId}`.execute(trx)).rows[0]; return !!u && (await d.passwords.verify(u.password_hash, b.password)); });
    if (!ok) throw new HttpError(401, 'INVALID_CREDENTIALS');
    const dead = await d.passwords.hash(randomToken(24));
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`update users set status = 'SUSPENDED', full_name = 'Deleted user', email = ${`deleted-${a.userId}@deleted.invalid`}, password_hash = ${dead}, phone_enc = null, job_title = null, department = null,
        totp_enabled = false, totp_secret_enc = null, tokens_valid_after = now(), updated_at = now() where id = ${a.userId}`.execute(trx);
      await sql`delete from user_avatars where user_id = ${a.userId}`.execute(trx);
      await sql`update refresh_tokens set revoked_at = now() where user_id = ${a.userId} and revoked_at is null`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'user.self_deleted', entity: 'user', entityId: a.userId, ip: a.ip });
    });
    await sql`delete from identity_members where tenant_id = ${a.tenantId} and user_id = ${a.userId}`.execute(d.db.platform).catch(() => {}); // leave any linked identity
    await d.revocations.revokeUser(a.userId);
    reply.clearCookie('__Host-at', { path: '/' }); reply.clearCookie('__Host-rt', { path: '/' });
    return { deleted: true };
  });
}
