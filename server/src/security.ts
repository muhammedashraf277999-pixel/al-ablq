// Account protection: configurable sign-in limits, the security dashboards (platform owner and company owner) and per-user session management.
import { sql } from 'kysely';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import type { Guard } from './guard.js';
import { audit } from './audit.js';
import { HttpError, notFound } from './errors.js';
import { parse, uuid } from './validators.js';
import { DEFAULT_LOGIN_POLICY, POLICY_KEY } from './session.js';

const int = (min: number, max: number) => z.number().int().min(min).max(max);
const policyBody = z.object({ pairMax: int(3, 20), windowMinutes: int(5, 240), baseLockSeconds: int(10, 600), maxLockSeconds: int(60, 86400), accountMax: int(10, 200), accountLockMinutes: int(5, 240), ipMax: int(20, 1000), ipWindowMinutes: int(5, 120), confirm: z.literal(true) }).strict()
  .refine((p) => p.maxLockSeconds >= p.baseLockSeconds, 'maxLockSeconds must not be below baseLockSeconds');   // bounds keep a mistake from turning the policy into a lock-everyone switch or a no-protection switch
const unlockBody = z.object({ tenantId: uuid, email: z.string().trim().toLowerCase().email().max(254) }).strict();
const companyUnlock = z.object({ email: z.string().trim().toLowerCase().email().max(254) }).strict();
const ipBody = z.object({ ip: z.string().trim().min(3).max(45) }).strict();
const idParam = z.object({ id: uuid }).strict();
const mask = (e: string) => e.replace(/^(.{2}).*(@.*)$/, '$1***$2');

type PGuard = { preHandler: (req: FastifyRequest, r: FastifyReply) => Promise<void> };
export function platformSecurityRoutes(f: FastifyInstance, d: Deps, g: PGuard) {
  const db = d.db.platform; const who = (req: FastifyRequest) => req.platformAuth!.adminId;
  const log = (req: FastifyRequest, action: string, after?: unknown, before?: unknown) => audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: who(req), action, after, before, ip: req.ip });

  f.get('/platform/security', g, async () => {
    const names = new Map<string, string>(((await sql<any>`select id, name from tenants`.execute(db)).rows as any[]).map((t) => [t.id, t.name]));
    // every company has its own database: the dashboard gathers from all of them (bounded concurrency), an unreachable one is skipped
    const each = async (q: () => any): Promise<any[]> => (await d.db.fanOut(async (k) => (await q().execute(k)).rows as any[])).rows;
    const locks = (await d.loginGuard.locks()).map((l) => ({ ...l, company: names.get(l.tenant) ?? l.tenant, email: mask(l.email) }));
    const newest = (rows: any[], n: number) => rows.sort((x, y) => +new Date(y.created_at) - +new Date(x.created_at)).slice(0, n);
    const failed = newest(await each(() => sql`select a.created_at, a.tenant_id, a.ip, u.email from audit_log a left join users u on u.id = a.actor_id where a.action = 'auth.login_failed' order by a.created_at desc limit 40`), 40);
    const success = newest(await each(() => sql`select a.created_at, a.tenant_id, a.ip, a.action, u.email from audit_log a left join users u on u.id = a.actor_id where a.action in ('auth.login', 'auth.login_mobile') order by a.created_at desc limit 30`), 30);
    const ipRows = await each(() => sql`select ip, count(*)::int failures, count(distinct actor_id)::int accounts, count(distinct tenant_id)::int companies from audit_log where action = 'auth.login_failed' and created_at > now() - interval '1 hour' and ip is not null group by ip`);
    const merged = new Map<string, any>(); for (const r of ipRows) { const m = merged.get(r.ip) ?? { ip: r.ip, failures: 0, accounts: 0, companies: 0 }; m.failures += r.failures; m.accounts += r.accounts; m.companies += r.companies; merged.set(r.ip, m); }   // accounts and companies are per database, so their sum is exact
    const byIp = [...merged.values()].filter((r) => r.failures >= 10 || r.accounts >= 3).sort((a, b) => b.failures - a.failures).slice(0, 15);
    const counts: Record<string, number> = {}; for (const r of await each(() => sql`select action, count(*)::int c from audit_log where created_at > now() - interval '24 hours' and action = any(${['auth.login_failed', 'auth.account_locked', 'auth.recovery_code_used', 'auth.totp_enabled', 'auth.reset_requested', 'auth.password_reset', 'auth.trusted_devices_revoked', 'auth.logout']}) group by action`)) counts[r.action] = (counts[r.action] ?? 0) + r.c;
    const ss = await each(() => sql`select count(*) filter (where user_agent like 'app:%')::int app, count(*) filter (where user_agent not like 'app:%' or user_agent is null)::int web from (select distinct on (family_id) family_id, user_agent from refresh_tokens where revoked_at is null and expires_at > now()) s`);
    const sessions = { app: ss.reduce((a, r) => a + r.app, 0), web: ss.reduce((a, r) => a + r.web, 0) };
    return { policy: await d.loginGuard.policy(), defaults: DEFAULT_LOGIN_POLICY, locks, blockedIps: await d.loginGuard.blockedIps(), counts24h: counts, sessions,
      failed: failed.map((r) => ({ at: r.created_at, company: names.get(r.tenant_id) ?? null, ip: r.ip, user: r.email ? mask(r.email) : null })), success: success.map((r) => ({ at: r.created_at, company: names.get(r.tenant_id) ?? null, ip: r.ip, via: r.action === 'auth.login_mobile' ? 'app' : 'web', user: r.email ? mask(r.email) : null })),
      suspiciousIps: byIp.map((r) => ({ ip: r.ip, failures: r.failures, accounts: r.accounts, companies: r.companies, note: r.accounts >= 3 ? 'many different accounts from one address' : 'many failures from one address' })) };
  });
  f.put('/platform/security/policy', g, async (req) => {
    const { confirm: _c, ...p } = parse(policyBody, req.body); const before = await d.loginGuard.policy();
    await d.redis.set(POLICY_KEY, JSON.stringify(p)); d.loginGuard.forgetPolicy(); await log(req, 'security.login_policy_changed', p, before); return { policy: p };
  });
  f.post('/platform/security/unlock', g, async (req) => {
    const b = parse(unlockBody, req.body); const n = await d.loginGuard.unlock(b.tenantId, b.email); await log(req, 'security.account_unlocked', { tenantId: b.tenantId, locks: n }); return { unlocked: n };
  });
  f.post('/platform/security/unblock-ip', g, async (req) => { const b = parse(ipBody, req.body); await d.loginGuard.unblockIp(b.ip); await log(req, 'security.ip_unblocked', { ip: b.ip }); return { ok: true }; });
}

/** For a company: the owner sees their own company's sign-in events and can lift a lock; every user manages their own sessions. */
export function securityRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  f.get('/security/events', { preHandler: guard({ ownerOnly: true, allowReadOnly: true }) }, async (req) => {
    const a = req.auth!; const locks = (await d.loginGuard.locks()).filter((l) => l.tenant === a.tenantId);
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({
      locks: locks.map((l) => ({ kind: l.kind, email: l.email, ip: l.ip, secondsLeft: l.secondsLeft })),
      failed: (await sql<any>`select a.created_at, a.ip, u.email from audit_log a left join users u on u.id = a.actor_id where a.action = 'auth.login_failed' and a.created_at > now() - interval '7 days' order by a.created_at desc limit 50`.execute(trx)).rows.map((r: any) => ({ at: r.created_at, ip: r.ip, email: r.email })),
      logins: (await sql<any>`select a.created_at, a.ip, a.action, u.email from audit_log a left join users u on u.id = a.actor_id where a.action in ('auth.login', 'auth.login_mobile') order by a.created_at desc limit 30`.execute(trx)).rows.map((r: any) => ({ at: r.created_at, ip: r.ip, via: r.action === 'auth.login_mobile' ? 'app' : 'web', email: r.email })) }));
  });
  f.post('/security/unlock', { preHandler: guard({ ownerOnly: true }) }, async (req) => {
    const a = req.auth!; const b = parse(companyUnlock, req.body); const n = await d.loginGuard.unlock(a.tenantId, b.email);
    await d.db.withTenant(a.tenantId, ({ trx }) => audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'security.account_unlocked', after: { locks: n }, ip: a.ip })); return { unlocked: n };
  });

  // ---- my sessions (browser and phone sign-ins that are still alive) ----
  f.get('/me/sessions', { preHandler: guard({ allowReadOnly: true, allowLocked: true }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ sessions: (await sql<any>`select family_id, min(created_at) as started, max(created_at) as last_used, max(ip) as ip, max(user_agent) as agent, bool_or(remember) as remember
      from refresh_tokens where user_id = ${a.userId} group by family_id having bool_and(revoked_at is null) and max(expires_at) > now() order by max(created_at) desc limit 30`.execute(trx)).rows
      .map((r: any) => ({ id: r.family_id, current: r.family_id === a.sid, startedAt: r.started, lastUsedAt: r.last_used, ip: r.ip, device: String(r.agent ?? '').startsWith('app:') ? String(r.agent).slice(4) : /Mobile|Android|iPhone/.test(String(r.agent)) ? 'Phone browser' : 'Browser', kind: String(r.agent ?? '').startsWith('app:') ? 'app' : 'web', remember: !!r.remember })) }));
  });
  const kill = async (a: NonNullable<FastifyRequest['auth']>, familyIds: string[]) => {
    await d.db.withTenant(a.tenantId, async ({ trx }) => { await sql`update refresh_tokens set revoked_at = now() where user_id = ${a.userId} and family_id = any(${familyIds}::uuid[]) and revoked_at is null`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'auth.session_revoked', after: { count: familyIds.length }, ip: a.ip }); });
    for (const id of familyIds) await d.revocations.revokeSession(id);                   // the short-lived access token dies at once too, not in 15 minutes
  };
  f.delete('/me/sessions/:id', { preHandler: guard({ allowReadOnly: true, allowLocked: true }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    const own = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select 1 from refresh_tokens where user_id = ${a.userId} and family_id = ${id} limit 1`.execute(trx)).rows.length > 0);
    if (!own) throw notFound(); await kill(a, [id]); return { revoked: 1 };
  });
  f.post('/me/sessions/revoke-others', { preHandler: guard({ allowReadOnly: true, allowLocked: true }), config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const a = req.auth!; const ids = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select family_id from refresh_tokens where user_id = ${a.userId} group by family_id having bool_and(revoked_at is null) and max(expires_at) > now()`.execute(trx)).rows.map((r: any) => r.family_id).filter((x: string) => x !== a.sid));
    if (ids.length) await kill(a, ids); return { revoked: ids.length };
  });
  // ---- compromised account: the owner signs a person out everywhere (their sessions, their trusted devices) ----
  f.post('/security/revoke-user', { preHandler: guard({ ownerOnly: true }), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = req.auth!; const b = parse(z.object({ userId: uuid }).strict(), req.body); if (a.support) throw new HttpError(403, 'SUPPORT_BLOCKED');
    const ok = await d.db.withTenant(a.tenantId, async ({ trx }) => { const r = await sql`update users set tokens_valid_after = now() where id = ${b.userId} returning id`.execute(trx); if (!r.rows.length) return false;
      await sql`update refresh_tokens set revoked_at = now() where user_id = ${b.userId} and revoked_at is null`.execute(trx); await sql`delete from trusted_devices where user_id = ${b.userId}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'security.user_signed_out_everywhere', entity: 'user', entityId: b.userId, ip: a.ip }); return true; });
    if (!ok) throw notFound(); await d.revocations.revokeUser(b.userId); return { ok: true };
  });
}
