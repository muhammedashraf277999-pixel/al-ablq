// Counts database round trips and Redis commands per request, single user, idle server: where does the time go?   npx tsx scripts/profile.ts
import pg from 'pg';
import { sql } from 'kysely';
import { buildApp } from '../src/app.js';
import { PW, activate, cfg, makePlan, makePlatformAdmin, newTenant, owner } from '../test/helpers.js';

let q = 0; const orig = (pg.Client.prototype as any).query; (pg.Client.prototype as any).query = function (...a: any[]) { q++; return orig.apply(this, a); };
const app = await buildApp({ ...cfg, TRUST_PROXY: '127.0.0.1', GUARD_CACHE_MS: Number(process.env.GUARD_CACHE_MS ?? cfg.GUARD_CACHE_MS) }); await app.deps.redis.flushdb();
let r = 0; const rc = (app.deps.redis as any).sendCommand.bind(app.deps.redis); (app.deps.redis as any).sendCommand = (...a: any[]) => { r++; return rc(...a); };
await app.fastify.listen({ port: 0, host: '127.0.0.1' }); const base = `http://127.0.0.1:${(app.fastify.server.address() as any).port}`;
const own = owner(); const P = (await makePlatformAdmin(app, own)).c; const { t } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 10 })).id);
const hash = await app.deps.passwords.hash(PW);
await app.deps.db.withTenant(t.id, async ({ trx }) => { const role = (await sql<any>`select id from roles where permissions @> '{"time":["create"]}'::jsonb limit 1`.execute(trx)).rows[0]?.id;
  await sql`insert into users (tenant_id, email, full_name, password_hash, status, role_id, email_verified_at) values (${t.id}, ${`s@${t.slug}.test`}, 'Staff', ${hash}, 'ACTIVE', ${role}, now())`.execute(trx); });
const call = async (m: string, p: string, body?: unknown, tok?: string) => { q = 0; r = 0; const s = performance.now(); const x = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined }); const j: any = await x.json().catch(() => null); return { ms: performance.now() - s, q, r, status: x.status, j }; };
const login = await call('POST', '/auth/login', { tenant: t.slug, email: `s@${t.slug}.test`, password: PW, client: 'mobile', deviceName: 'p' }); console.log(`login            ${login.ms.toFixed(0)}ms  db=${login.q} redis=${login.r}`);
const tok = login.j.accessToken;
for (const [n, p] of [['/auth/me', '/auth/me'], ['/dashboard', '/dashboard'], ['/tasks', '/tasks'], ['/sync/changes', '/sync/changes?entity=projects'], ['/attendance/me', '/attendance/me'], ['/notifications', '/notifications']] as const) {
  await call('GET', p, undefined, tok); const x = await call('GET', p, undefined, tok); console.log(`${n.padEnd(16)} ${x.ms.toFixed(0).padStart(4)}ms  db=${x.q} redis=${x.r}  status=${x.status}`);
}
await app.close(); await own.end();
