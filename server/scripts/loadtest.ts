// Load test: N staff in one company hit a real HTTP server (same process, so the numbers are pessimistic).
//   npx tsx scripts/loadtest.ts [users=100] [companies=1]
import { sql } from 'kysely';
import { buildApp } from '../src/app.js';
import { PW, activate, cfg, makePlan, makePlatformAdmin, newTenant, owner } from '../test/helpers.js';
import { uuidv7 } from '../src/uuid7.js';

const N = Number(process.argv[2] ?? 100);   // total staff;  second argument: number of companies
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0; };
const report = (name: string, lat: number[], codes: Record<string, number>, wall: number) => console.log(`${name.padEnd(28)} n=${String(lat.length).padStart(4)}  p50=${pct(lat, .5).toFixed(0).padStart(5)}ms  p95=${pct(lat, .95).toFixed(0).padStart(5)}ms  max=${Math.max(0, ...lat).toFixed(0).padStart(5)}ms  wall=${wall.toFixed(0)}ms  status=${JSON.stringify(codes)}`);

const app = await buildApp({ ...cfg, TRUST_PROXY: '127.0.0.1', AUTH_RATE_MAX: Number(process.env.AUTH_RATE_MAX ?? cfg.AUTH_RATE_MAX), LOGIN_RATE_MAX: Number(process.env.LOGIN_RATE_MAX ?? cfg.LOGIN_RATE_MAX), RATE_MAX: Number(process.env.RATE_MAX ?? cfg.RATE_MAX), GUARD_CACHE_MS: Number(process.env.GUARD_CACHE_MS ?? cfg.GUARD_CACHE_MS) }); await app.deps.redis.flushdb();
// BASE_URL=http://127.0.0.1:3100 tests a separately started server (e.g. WORKERS=4) that shares this database and Redis; otherwise an in-process server is used.
let base = process.env.BASE_URL ?? '';
if (!base) { await app.fastify.listen({ port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${(app.fastify.server.address() as any).port}`; }
const own = owner(); const P = (await makePlatformAdmin(app, own)).c;

// COMPANIES companies, N staff in total, spread evenly. Staff get a known password (inserted directly: the e-mail invitation flow is not what is being measured).
const COMPANIES = Number(process.argv[3] ?? 1); const per = Math.ceil(N / COMPANIES);
const hash = await app.deps.passwords.hash(PW);
const staff: { slug: string; email: string; projectId: string }[] = [];
if (process.env.REUSE) {   // REUSE=1: use the companies a previous run created (their staff and project exist), instead of creating them again
  const rows = (await app.deps.db.platform.selectFrom('tenants').select(['id', 'slug']).where('db_name', 'is not', null).orderBy('created_at', 'desc').limit(COMPANIES).execute()) as any[];
  for (const r of rows) { const pid = await app.deps.db.withTenant(r.id, async ({ trx }) => (await sql<any>`select id from projects limit 1`.execute(trx)).rows[0]?.id); if (pid) staff.push({ slug: r.slug, email: `u0@${r.slug}.test`, projectId: pid }); }
} else {
for (let k = 0; k < COMPANIES; k++) {
  if (k % 20 === 0) for (const key of await app.deps.redis.keys('rl:*')) await app.deps.redis.del(key);   // the sign-up limiter (5 per address per hour) is not what is being measured
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: per + 20 })).id);
  const n = Math.min(per, N - staff.length);
  await app.deps.db.withTenant(t.id, async ({ trx }) => {
    const role = (await sql<any>`select id from roles where permissions @> '{"time":["create"]}'::jsonb limit 1`.execute(trx)).rows[0]?.id;
    for (let i = 0; i < n; i++) await sql`insert into users (tenant_id, email, full_name, password_hash, status, role_id, email_verified_at) values (${t.id}, ${`u${i}@${t.slug}.test`}, ${'Staff ' + i}, ${hash}, 'ACTIVE', ${role}, now())`.execute(trx);
  });
  const clientId = uuidv7(), projectId = uuidv7();
  await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: clientId, data: { name: 'Load Client' } }, { opId: uuidv7(), entity: 'project', op: 'create', id: projectId, data: { clientId, code: 'LOAD-1', name: 'Load project', currency: 'EGP', contractMinor: 100000, budgetMinor: 50000 } }] });
  await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'project', op: 'transition', id: projectId, action: 'start', baseVersion: 1 }] });
  for (let i = 0; i < n; i++) staff.push({ slug: t.slug, email: `u${i}@${t.slug}.test`, projectId });
}
}
console.log(`${staff.length} staff in ${COMPANIES} companies ready`);

type R = { ms: number; status: number; body: any };
const call = async (ip: string, method: string, path: string, body?: unknown, token?: string): Promise<R> => {
  const s = performance.now(); const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => null); return { ms: performance.now() - s, status: r.status, body: j };
};
const phase = async (name: string, fn: (i: number) => Promise<R>) => {
  const s = performance.now(); const rs = await Promise.all(Array.from({ length: N }, (_, i) => fn(i))); const codes: Record<string, number> = {}; rs.forEach((x) => (codes[x.status] = (codes[x.status] ?? 0) + 1));
  report(name, rs.map((x) => x.ms), codes, performance.now() - s); return rs;
};
const ip = (i: number) => `10.1.${Math.floor(i / 250)}.${(i % 250) + 1}`;

console.log(`--- ${N} staff, each from its own address ---`);
const logins = await phase(`${N} logins at once`, (i) => call(ip(i), 'POST', '/auth/login', { tenant: staff[i].slug, email: staff[i].email, password: PW, client: 'mobile', deviceName: 'load' }));
const tok = logins.map((l) => l.body?.accessToken as string | undefined);
if (tok.some((x) => !x)) console.log('  note: some logins gave no token (e.g. 2FA enrolment is required for staff):', JSON.stringify(logins.find((l) => !l.body?.accessToken)?.body));
for (const [name, path] of [['GET /auth/me', '/auth/me'], ['GET /dashboard', '/dashboard'], ['GET /tasks', '/tasks'], ['GET /sync/changes', '/sync/changes?entity=projects']] as const)
  for (let k = 0; k < 3; k++) await phase(`${name} (round ${k + 1})`, (i) => call(ip(i), 'GET', path, undefined, tok[i]));
for (let k = 0; k < 3; k++) await phase(`POST /sync time entry (r${k + 1})`, (i) => call(ip(i), 'POST', '/sync', { ops: [{ opId: uuidv7(), entity: 'time_entry', op: 'create', id: uuidv7(), data: { projectId: staff[i].projectId, workDate: new Date().toISOString().slice(0, 10), minutes: 60 + k } }] }, tok[i]));
await phase('mixed page load (4 calls)', async (i) => { const s = performance.now(); const rs = await Promise.all(['/auth/me', '/dashboard', '/tasks', '/sync/changes?entity=projects'].map((p) => call(ip(i), 'GET', p, undefined, tok[i]))); return { ms: performance.now() - s, status: Math.max(...rs.map((r) => r.status)), body: null }; });

console.log(`--- the same ${N} staff behind ONE office address (no per-user addresses) ---`);
await phase(`${N} page loads, one IP`, async (i) => { const s = performance.now(); const rs = await Promise.all(['/auth/me', '/dashboard', '/tasks', '/sync/changes?entity=projects'].map((p) => call('10.9.9.9', 'GET', p, undefined, tok[i]))); return { ms: performance.now() - s, status: Math.max(...rs.map((r) => r.status)), body: null }; });
for (let k = 0; k < 3; k++) await phase(`one IP, page loads (round ${k + 1})`, async (i) => { const s = performance.now(); const rs = await Promise.all(['/auth/me', '/dashboard', '/tasks', '/sync/changes?entity=projects'].map((p) => call('10.9.9.9', 'GET', p, undefined, tok[i]))); return { ms: performance.now() - s, status: Math.max(...rs.map((r) => r.status)), body: null }; });
await phase(`${N} logins at once, one IP`, (i) => call('10.9.9.8', 'POST', '/auth/login', { tenant: staff[i].slug, email: staff[i].email, password: PW, client: 'mobile', deviceName: 'load' }));
await app.close(); await own.end();
