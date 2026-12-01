// Operations Center backend: each server process publishes what it measures about itself to Redis, and the platform owner reads the merged picture plus real database facts.
import { mailConfig } from './mailconf.js';
import { statfsSync } from 'node:fs';
import { sql } from 'kysely';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import { BUCKETS_MS, metrics, percentiles } from './metrics.js';
import { inflight } from './admission.js';

/** Runs a background job and remembers how it went, so the owner can see which jobs ran, when, how long, and which failed. */
export async function trackJob<T>(d: Deps, name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const t0 = Date.now();
  try { const r = await fn(); await d.redis.set(`job:${name}`, JSON.stringify({ at: new Date().toISOString(), ok: true, ms: Date.now() - t0 }), 'EX', 86400); return r; }
  catch (e: any) { await d.redis.set(`job:${name}`, JSON.stringify({ at: new Date().toISOString(), ok: false, ms: Date.now() - t0, error: String(e?.name ?? 'Error') }), 'EX', 86400).catch(() => {}); await d.redis.incr(`jobfail:${name}`).then(() => d.redis.expire(`jobfail:${name}`, 86400)).catch(() => {}); throw e; }
}
let certCache: { at: number; v: { host: string; validTo: string; daysLeft: number } | null } = { at: 0, v: null };
/** Days until the public TLS certificate expires, read from the address people actually use (cached 6 h). Null for localhost or plain http. */
async function certificate(d: Deps) {
  if (Date.now() - certCache.at < 6 * 3600_000) return certCache.v;
  certCache = { at: Date.now(), v: null };
  try { const u = new URL(d.cfg.APP_URL); if (u.protocol !== 'https:' || /^(localhost|127\.|10\.|192\.168\.)/.test(u.hostname)) return null;
    const { connect } = await import('node:tls'); certCache.v = await new Promise((res) => { const s = connect({ host: u.hostname, port: Number(u.port || 443), servername: u.hostname, timeout: 4000 }, () => { const c = s.getPeerCertificate(); s.end(); res(c?.valid_to ? { host: u.hostname, validTo: new Date(c.valid_to).toISOString(), daysLeft: Math.floor((Date.parse(c.valid_to) - Date.now()) / 86400000) } : null); }); s.on('error', () => res(null)); s.on('timeout', () => { s.destroy(); res(null); }); }); } catch { /* not checkable from here */ }
  return certCache.v;
}

export const VERSION = process.env.APP_VERSION ?? '1.1.0';

export async function publishSnapshot(d: Deps) {
  const t0 = performance.now(); const redisMs = await d.redis.ping().then(() => Math.round((performance.now() - t0) * 10) / 10).catch(() => null);
  const snap = metrics.snapshot({ inflight: inflight(), db: d.db.poolStats(), redisMs, version: VERSION });
  await d.redis.set(`ops:${snap.host}:${snap.pid}`, JSON.stringify(snap), 'EX', 25);
  return snap;
}
export function startOpsPublisher(d: Deps) { void publishSnapshot(d).catch(() => {}); setInterval(() => publishSnapshot(d).catch(() => {}), 5000).unref(); }
export async function recordDeployment(d: Deps) {
  const s = await publishSnapshot(d); await sql`insert into deployments (version, host, pid) values (${VERSION}, ${s.host}, ${s.pid})`.execute(d.db.platform).catch(() => {});
}

const SECURITY_ACTIONS = ['auth.login_failed', 'auth.recovery_code_used', 'auth.login', 'auth.login_mobile', 'user.self_deleted', 'data.erased', 'node.approved', 'node.revoked', 'support.session_started', 'support.granted'];

const fleet = new Map<string, { at: number; rows: any[]; unreachable: number }>();
export async function collectOps(d: Deps) {
  const db = d.db.platform; const q = async <T = any>(s: any, fallback: T): Promise<T> => { try { return (await s.execute(db)).rows as T; } catch { return fallback; } };

    // ---- application instances (what each process published in the last 25 s)
    const keys = await d.redis.keys('ops:*'); const raw = keys.length ? await d.redis.mget(...keys) : [];
    const instances = raw.filter(Boolean).map((x) => JSON.parse(x as string)).sort((a, b) => (a.host + a.pid).localeCompare(b.host + b.pid));
    const hist = new Array(BUCKETS_MS.length + 1).fill(0); let reqs = 0, e4 = 0, e5 = 0, shed = 0; const tenants = new Map<string, any>(); const slow: any[] = [];
    for (const i of instances) { i.window.hist.forEach((v: number, k: number) => (hist[k] += v)); reqs += i.window.requests; e4 += i.window.clientErrors; e5 += i.window.serverErrors; shed += i.window.shed;
      for (const t of i.topTenants) { const c = tenants.get(t.tenant) ?? { tenant: t.tenant, requests: 0, errors: 0, throttled: 0, ms: 0 }; c.requests += t.requests; c.errors += t.errors; c.throttled += t.throttled; c.ms += t.avgMs * t.requests; tenants.set(t.tenant, c); }
      slow.push(...i.slow.map((s: any) => ({ ...s, host: i.host, pid: i.pid }))); }
    const names = new Map(((await q<any[]>(sql`select id, slug, name from tenants`, [])) as any[]).map((t) => [t.id, t]));
    const topTenants = [...tenants.values()].sort((a, b) => b.requests - a.requests).slice(0, 10).map((t) => ({ ...t, name: names.get(t.tenant)?.name ?? t.tenant, slug: names.get(t.tenant)?.slug, avgMs: Math.round(t.ms / Math.max(1, t.requests)) }));
    const win = instances[0]?.window.seconds ?? 60;
    // ---- database
    const one = async (s: any, k: string, fb: any = null) => ((await q<any[]>(s, []))[0]?.[k] ?? fb);
    const database = { sizeBytes: Number(await one(sql`select pg_database_size(current_database()) as s`, 's', 0)), connections: Number(await one(sql`select count(*)::int c from pg_stat_activity where datname = current_database()`, 'c', 0)),
      replicas: await one(sql`select count(*)::int c from pg_stat_replication`, 'c', null), replicationLagSeconds: await one(sql`select max(extract(epoch from replay_lag))::float l from pg_stat_replication`, 'l', null),
      maxConnections: Number(await one(sql`select setting::int s from pg_settings where name = 'max_connections'`, 's', 0)) };
    // ---- queues, tenants, mobile, security, backups. Each company has its own database, so every figure is gathered from every database; one that cannot be reached is skipped and counted.
    let unreachable = 0;
    // gathering from every company database is the expensive part, so each figure is remembered for 15 s (the dashboard refreshes every 10 s and the alert engine every 30 s)
    const each = async (build: (k: typeof db) => any): Promise<any[]> => {
      const key = build.toString(); const hit = fleet.get(key); if (hit && Date.now() - hit.at < (d.cfg.NODE_ENV === 'test' ? 0 : 15_000)) { unreachable = Math.max(unreachable, hit.unreachable); return hit.rows; }
      const r = await d.db.fanOut(async (k) => (await build(k).execute(k)).rows as any[]); unreachable = Math.max(unreachable, r.unreachable); fleet.set(key, { at: Date.now(), rows: r.rows, unreachable: r.unreachable }); return r.rows;
    };
    const ob = await each(() => sql`select count(*) filter (where sent_at is null)::int pending, count(*) filter (where sent_at is null and attempts >= 3)::int stuck, max(extract(epoch from now() - created_at)) filter (where sent_at is null)::int oldest_s from email_outbox`);
    const outbox = { pending: ob.reduce((a, r) => a + r.pending, 0), stuck: ob.reduce((a, r) => a + r.stuck, 0), oldest_s: ob.reduce((a: number | null, r) => (r.oldest_s !== null && (a === null || r.oldest_s > a) ? r.oldest_s : a), null as number | null) };
    const tenantCounts = Object.fromEntries(((await q<any[]>(sql`select status, count(*)::int c from tenants group by status`, [])) as any[]).map((r) => [r.status, r.c]));
    const mobile = { devices: (await each(() => sql`select count(*)::int c from refresh_tokens where user_agent like 'app:%' and revoked_at is null and used_at is null and expires_at > now()`)).reduce((a, r) => a + r.c, 0),
      logins24h: (await each(() => sql`select count(*)::int c from audit_log where action = 'auth.login_mobile' and created_at > now() - interval '24 hours'`)).reduce((a, r) => a + r.c, 0) };
    const security: Record<string, number> = {}; for (const r of await each(() => sql`select action, count(*)::int c from audit_log where created_at > now() - interval '24 hours' and action = any(${SECURITY_ACTIONS}) group by action`)) security[r.action] = (security[r.action] ?? 0) + r.c;
    const failedByTenant = (await each(() => sql`select tenant_id, count(*)::int c from audit_log where action = 'auth.login_failed' and created_at > now() - interval '1 hour' group by tenant_id having count(*) >= 10`)).sort((a, b) => b.c - a.c).slice(0, 5)
      .map((r) => ({ tenant: names.get(r.tenant_id)?.name ?? r.tenant_id, failedLastHour: r.c }));
    const nodes = (await each(() => sql`select n.id, n.name, t.name as company, n.status, n.last_seen_at, n.backup_days, n.backup_last_at, n.backup_count, n.backup_bytes from master_nodes n join tenants t on t.id = n.tenant_id where n.status <> 'REVOKED' order by n.last_seen_at desc nulls last limit 50`)).sort((a, b) => String(b.last_seen_at ?? '').localeCompare(String(a.last_seen_at ?? ''))).slice(0, 50);
    const incidents = await q<any[]>(sql`select id, title, severity, status, note, started_at, resolved_at, affected_services from incidents order by started_at desc limit 20`, []);
    const deployments = await q<any[]>(sql`select version, host, pid, started_at from deployments order by started_at desc limit 20`, []);
    let disk: { freeGb: number; totalGb: number } | null = null; try { const s = statfsSync(d.cfg.STORAGE_DIR); disk = { freeGb: Math.round(Number(s.bavail) * Number(s.bsize) / 1e8) / 10, totalGb: Math.round(Number(s.blocks) * Number(s.bsize) / 1e8) / 10 }; } catch { /* storage not mounted here */ }
    const jobKeys = await d.redis.keys('job:*'); const jobVals = jobKeys.length ? await d.redis.mget(...jobKeys) : []; const fails = jobKeys.length ? await d.redis.mget(...jobKeys.map((k) => k.replace('job:', 'jobfail:'))) : [];
    const jobs = jobKeys.map((k, i) => ({ name: k.slice(4), ...(jobVals[i] ? JSON.parse(jobVals[i] as string) : {}), failures24h: Number(fails[i] ?? 0) })).sort((a, b) => a.name.localeCompare(b.name));
    const failedLastHour = (await each(() => sql`select count(*)::int c from audit_log where action = 'auth.login_failed' and created_at > now() - interval '1 hour'`)).reduce((a, r) => a + r.c, 0);
    // one database per company: size and connections of each, so a single heavy company is visible and cannot hide in an average
    const dbRows = await q<any[]>(sql`select d.datname, pg_database_size(d.datname)::bigint bytes, (select count(*)::int from pg_stat_activity a where a.datname = d.datname) conns from pg_database d where d.datname ~ '^t_[0-9a-f]{32}$'`, []);
    const companyDatabases = { count: dbRows.length, totalBytes: dbRows.reduce((a, r) => a + Number(r.bytes), 0), unreachable, largest: dbRows.map((r) => ({ name: r.datname, bytes: Number(r.bytes), connections: r.conns })).sort((a, b) => b.bytes - a.bytes).slice(0, 5) };
    const services = { email: { configured: (await mailConfig(d)).source !== 'none', paused: (await d.redis.get('email:paused')) === '1', backlog: outbox.pending, failing: outbox.stuck }, push: { configured: !!(d.cfg.FCM_PROJECT_ID && d.cfg.FCM_CLIENT_EMAIL && d.cfg.FCM_PRIVATE_KEY), devices: mobile.devices }, cache: { ok: instances.every((i: any) => i.redisMs !== null), ms: Math.max(0, ...instances.map((i: any) => i.redisMs ?? 0)) } };
    return { generatedAt: new Date().toISOString(), instances, api: { windowSeconds: win, requests: reqs, requestsPerSecond: Math.round(reqs / win * 10) / 10, clientErrors: e4, serverErrors: e5, shed, errorRatePct: reqs ? Math.round(e5 / reqs * 1000) / 10 : 0, ...percentiles(hist), hist, buckets: [...BUCKETS_MS] },
      database, companyDatabases, disk, queues: { email: outbox }, tenants: tenantCounts, topTenants, slowTransactions: slow.sort((a, b) => b.ms - a.ms).slice(0, 10), mobile, security: { last24h: security, failedLastHour, failedLoginBursts: failedByTenant }, nodes, jobs, services, certificate: await certificate(d), incidents, deployments };
}

export function opsRoutes(f: FastifyInstance, d: Deps, g: { preHandler: (req: FastifyRequest, r: FastifyReply) => Promise<void> }) {
  const db = d.db.platform; const q = async <T = any>(s: any, fallback: T): Promise<T> => { try { return (await s.execute(db)).rows as T; } catch { return fallback; } };

  f.get('/platform/ops', g, async () => collectOps(d));
  f.get('/platform/ops/history', g, async (req) => ({ samples: await history(d, Math.min(1440, Math.max(10, Number((req.query as any)?.minutes) || 180))), everySeconds: 60 }));

}

// ---- history: one sample a minute for 24 hours (kept in Redis, so it survives restarts of the servers and is shared by all of them) ----
const HIST = 'ops:hist';
export async function recordHistory(d: Deps) {
  const o = await collectOps(d); const t = Date.now();
  const sample = { t, rps: o.api.requestsPerSecond, p95: o.api.p95, err: o.api.errorRatePct, cpu: Math.max(0, ...o.instances.map((i: any) => i.cpuPct)), mem: Math.max(0, ...o.instances.map((i: any) => i.rssMb)), db: o.database.connections, mail: o.queues.email.pending, inst: o.instances.length };
  await d.redis.zadd(HIST, t, JSON.stringify(sample)); await d.redis.zremrangebyscore(HIST, 0, t - 24 * 3_600_000);
  return sample;
}
export async function history(d: Deps, minutes: number) { return (await d.redis.zrangebyscore(HIST, Date.now() - minutes * 60_000, '+inf')).map((x) => JSON.parse(x)); }
