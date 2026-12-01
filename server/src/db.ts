import { metrics } from './metrics.js';
import { HttpError } from './errors.js';
import { fileKey } from './filecrypt.js';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import type { Config } from './config.js';
import type { Keyring } from './crypto.js';

// Keep Postgres `date` as 'YYYY-MM-DD' (the default parser shifts days by timezone). bigint columns are bounded below 1e15, safe as numbers.
pg.types.setTypeParser(1082, (v: string) => v);
pg.types.setTypeParser(20, (v: string) => Number(v));

export type Trx = Transaction<any>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const jsonb = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`;

export interface TenantCtx {
  fileKey: (fileId: string) => Promise<Buffer>;
  tenantId: string;
  trx: Trx;
  encrypt(field: string, plain: string): Promise<string>;
  decrypt(field: string, token: string): Promise<string>;
}
export interface PlatformSettings { trialDays: number; readonlyGraceDays: number; reminderDays: number[]; paymentInstructions: string; registrationOpen: boolean; supportContact: string;
  announcement: { text: string; level: 'info' | 'warn' | 'bad' } | null; maintenance: { on: boolean; message: string }; flags: Record<string, boolean> }

/**
 * Tenant tables are reachable only through withTenant(): it opens a transaction, sets the
 * transaction-local tenant id and runs the callback, so Postgres RLS filters every query.
 * The raw app pool is private. Platform tables (plans, settings) have narrow helpers.
 */
export class Database {
  private app: Kysely<any>;
  readonly platform: Kysely<any>; // folio_platform role: super-admin console and tenant creation only
  private settings?: { at: number; v: PlatformSettings };
  private pools: Partial<Record<'app' | 'platform', pg.Pool>> = {};
  /** Connections of this process: in use, idle, and requests waiting for one (waiting > 0 for long means the pool is too small or the database too slow). */
  poolStats() { const p = this.pools.app; return { total: p?.totalCount ?? 0, idle: p?.idleCount ?? 0, waiting: p?.waitingCount ?? 0 }; }

  // ---- one database per company: the registry (tenants.db_name in this control database) says where a company lives; null = the shared database.
  private route = new Map<string, { at: number; db: string | null }>();
  private tenantDbs = new Map<string, { app: Kysely<any>; plat: Kysely<any>; pools: pg.Pool[]; used: number }>();
  // connection budget for company databases (see config COMPANY_DB_*): counts open connections, and makes pools close a connection on release while over budget
  private openConns = 0; private budget = 128; private slots = 64; private inUse = 0; private waiters: Array<() => void> = [];
  private lease() { // company-database transactions in flight are limited: a burst touching hundreds of different databases queues instead of opening hundreds of connections
    if (this.inUse < this.slots) { this.inUse++; return Promise.resolve(); }
    return new Promise<void>((res, rej) => { const t = setTimeout(() => { const i = this.waiters.indexOf(go); if (i >= 0) this.waiters.splice(i, 1); rej(new HttpError(503, 'SERVER_BUSY')); }, 15_000); const go = () => { clearTimeout(t); res(); }; this.waiters.push(go); });
  }
  private unlease() { const next = this.waiters.shift(); if (next) next(); else this.inUse--; }
  private watch(pool: pg.Pool) {
    pool.on('connect', () => { this.openConns++; }); pool.on('remove', () => { this.openConns--; });
    pool.on('release', () => { (pool.options as any).maxUses = this.openConns > this.budget ? 1 : Infinity; });   // over budget: this connection is closed instead of kept idle
  }
  private everPools: pg.Pool[] = [];   // every pool ever opened for a company database, so close() can end them all
  private urls: { app: string; platform: string; poolMax: number };
  private dbUrl(base: string, name: string) { const u = new URL(base); u.pathname = '/' + name; return u.toString(); }
  /** Which database holds this company (cached 10 s; call forget() after a change). Fails closed: a company that is still being provisioned is not routable. */
  async dbOf(tenantId: string): Promise<string | null> {
    const c = this.route.get(tenantId); if (c && Date.now() - c.at < 10_000) return c.db;
    const r = (await sql<{ db_name: string | null; db_state: string }>`select db_name, db_state from tenants where id = ${tenantId}`.execute(this.platform)).rows[0];
    if (r && (r.db_state === 'PROVISIONING' || r.db_state === 'PROVISION_FAILED' || r.db_state === 'MOVING')) throw new HttpError(503, 'COMPANY_UNAVAILABLE');   // being created or moved: a clear, retryable answer instead of an error
    const db = r?.db_name ?? null; this.route.set(tenantId, { at: Date.now(), db }); return db;
  }
  forget(tenantId: string) { this.route.delete(tenantId); }
  private conn(name: string) {
    let c = this.tenantDbs.get(name);
    if (!c) {
      if (this.tenantDbs.size >= 200) { const old = [...this.tenantDbs.entries()].sort((a, b) => a[1].used - b[1].used)[0]; this.tenantDbs.delete(old[0]); }   // forget the least recently used handle. It is NOT ended: someone may still be using it, and an idle pool holds no connections (they close after 30 s)
      const mk = (url: string, max: number) => { const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000, options: '-c statement_timeout=20000 -c idle_in_transaction_session_timeout=20000' }); pool.on('error', () => {}); /* an idle connection killed from outside (restore, failover, admin) must never crash the server: the pool simply opens a new one */ this.watch(pool); return { k: new Kysely<any>({ dialect: new PostgresDialect({ pool }) }), pool }; };
      const a = mk(this.dbUrl(this.urls.app, name), this.urls.poolMax), p = mk(this.dbUrl(this.urls.platform, name), 2);
      c = { app: a.k, plat: p.k, pools: [a.pool, p.pool], used: 0 }; this.tenantDbs.set(name, c); this.everPools.push(...c.pools);
    }
    c.used = Date.now(); return c;
  }
  /** The platform-role connection of the database that holds this company's data (for platform code that writes tenant tables, e.g. its first subscription). */
  async platformFor(tenantId: string): Promise<Kysely<any>> { const n = await this.dbOf(tenantId); return n ? this.conn(n).plat : this.platform; }
  // ---- platform-wide sweeps (mail worker, retention, reminders, dashboards): they visit EVERY company database, so they must never keep a connection per company.
  // Each handle here has at most ONE connection and gives it back 2 s after use; fanOut() limits how many are open at once.
  private sweeps = new Map<string, Kysely<any>>();
  private sweep(name: string) {
    let k = this.sweeps.get(name);
    if (!k) { const pool = new pg.Pool({ connectionString: this.dbUrl(this.urls.platform, name), max: 1, idleTimeoutMillis: 2000, connectionTimeoutMillis: 5000, options: '-c statement_timeout=20000' }); pool.on('error', () => {}); this.everPools.push(pool); k = new Kysely<any>({ dialect: new PostgresDialect({ pool }) }); this.sweeps.set(name, k); }
    return k;
  }
  /** The platform-role connection of the shared database followed by one sweep handle per company database. */
  async everyPlatform(): Promise<Kysely<any>[]> { return [this.platform, ...(await this.tenantDatabases()).map((n) => this.sweep(n))]; }
  /** The sweep handle for ONE company's database (null when it is in the shared database). */
  async sweepFor(tenantId: string): Promise<Kysely<any> | null> { try { const n = await this.dbOf(tenantId); return n ? this.sweep(n) : null; } catch { return null; } }
  /** Runs `fn` against every database with at most `concurrency` at a time. An unreachable company database is skipped and counted, never fatal; the control database (index 0) is not skipped. */
  async fanOut<T>(fn: (k: Kysely<any>) => Promise<T[]>, concurrency = 6): Promise<{ rows: T[]; unreachable: number }> {
    const all = await this.everyPlatform(); const out: T[][] = new Array(all.length); let next = 0, unreachable = 0;
    const worker = async () => { for (;;) { const i = next++; if (i >= all.length) return; try { out[i] = await fn(all[i]); } catch (e) { if (i === 0) throw e; unreachable++; out[i] = []; } } };
    await Promise.all(Array.from({ length: Math.min(concurrency, all.length) }, worker)); return { rows: out.flat(), unreachable };
  }
  async tenantDatabases(): Promise<string[]> { return (await sql<{ db_name: string }>`select db_name from tenants where db_name is not null and db_state = 'READY' order by db_name`.execute(this.platform)).rows.map((r) => r.db_name); }

  constructor(cfg: Config, private keyring: Keyring) {
    this.budget = cfg.COMPANY_DB_CONN_BUDGET; this.slots = cfg.COMPANY_DB_CONCURRENCY;
    this.urls = { app: cfg.APP_DATABASE_URL, platform: cfg.PLATFORM_DATABASE_URL, poolMax: cfg.TENANT_DB_POOL_MAX };
    const mk = (url: string, max: number, key: 'app' | 'platform') =>
      new Kysely<any>({ dialect: new PostgresDialect({ pool: (this.pools[key] = new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: 10_000,   // a request that cannot get a connection in 10 s fails instead of hanging

        // Bounded transactions keep the /sync/changes lookback (60 s) sound: no write can commit later than that after it started.
        options: '-c statement_timeout=20000 -c idle_in_transaction_session_timeout=20000' })) }) });
    this.app = mk(cfg.APP_DATABASE_URL, cfg.DB_POOL_MAX, 'app');
    this.platform = mk(cfg.PLATFORM_DATABASE_URL, 5, 'platform');
    for (const p of Object.values(this.pools)) p?.on('error', () => {});   // a connection killed from outside (restore, failover, admin) must never crash the server
  }

  async withTenant<T>(tenantId: string, fn: (ctx: TenantCtx) => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) throw new Error('invalid tenant id');
    const t0 = performance.now();
    const name = await this.dbOf(tenantId); const kdb = name ? this.conn(name).app : this.app;
    if (name) await this.lease();
    try { return await kdb.transaction().execute(async (trx) => {
      // is_local = true: the setting dies with the transaction, so pooled connections never leak a tenant.
      await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
      let wrapped: Buffer | undefined;
      const w = async () => {
        if (this.keyring.hasDek(tenantId)) return Buffer.alloc(0);
        wrapped ??= (await sql<{ w: Buffer }>`select current_tenant_wrapped_dek() as w`.execute(trx)).rows[0]?.w;
        if (!wrapped) throw new Error('tenant key unavailable');
        return wrapped;
      };
      return fn({
        tenantId, trx,
        encrypt: async (f, p) => this.keyring.encrypt(tenantId, await w(), f, p),
        decrypt: async (f, t) => this.keyring.decrypt(tenantId, await w(), f, t),
        fileKey: async (id) => fileKey(this.keyring.dek(tenantId, await w()), id),
      });
    }); } finally { if (name) this.unlease(); const ms = performance.now() - t0; if (ms > 1000) metrics.recordSlow(ms, tenantId); }
  }

  async resolveTenant(slug: string) {
    const r = await sql<{ id: string; status: string }>`select * from resolve_tenant(${slug})`.execute(this.app);
    return r.rows[0] ?? null;
  }
  async resolveTenantByDomain(domain: string) {
    const r = await sql<{ id: string; status: string }>`select * from resolve_tenant_by_domain(${domain})`.execute(this.app);
    return r.rows[0] ?? null;
  }
  /** The app-role connection of the database that holds this company (the shared database, or its own). */
  private async appFor(tenantId: string) { const n = await this.dbOf(tenantId); return n ? this.conn(n).app : this.app; }
  async verifyJoinCode(slug: string, codeHash: string): Promise<string | null> {
    const t = await this.resolveTenant(slug); if (!t) return null;       // the company is found in the control database, its join link in its own database
    const r = await sql<{ v: string | null }>`select verify_join_code(${slug}, ${codeHash}) as v`.execute(await this.appFor(t.id));
    return r.rows[0]?.v ?? null;
  }
  /** Remembers, in the control database, which company a node enrolment code / a node belongs to (see migration 032). */
  async registerNodeCode(tenantId: string, codeHash: string, expiresAt: Date) { await sql`insert into node_code_directory (code_hash, company_id, expires_at) values (${codeHash}, ${tenantId}, ${expiresAt}) on conflict do nothing`.execute(this.platform); }
  async registerNode(nodeId: string, tenantId: string) { await sql`insert into node_directory (node_id, company_id) values (${nodeId}, ${tenantId}) on conflict do nothing`.execute(this.platform); }
  async consumeNodeCode(codeHash: string): Promise<string | null> {
    const d = (await sql<any>`select company_id from node_code_directory where code_hash = ${codeHash} and expires_at > now()`.execute(this.platform)).rows[0];
    if (d) { const r = await sql<{ t: string | null }>`select consume_node_code(${codeHash}) as t`.execute(await this.appFor(d.company_id)); await sql`delete from node_code_directory where code_hash = ${codeHash}`.execute(this.platform); return r.rows[0]?.t ?? null; }
    const r = await sql<{ t: string | null }>`select consume_node_code(${codeHash}) as t`.execute(this.app); return r.rows[0]?.t ?? null;   // codes made before the directory existed
  }
  async resolveNode(id: string) {
    const d = (await sql<any>`select company_id from node_directory where node_id = ${id}`.execute(this.platform)).rows[0];
    const r = await sql<{ tenant_id: string; status: string; public_key: string }>`select * from resolve_node(${id})`.execute(d ? await this.appFor(d.company_id) : this.app); return r.rows[0] ?? null;
  }
  async activePlans() {
    return this.app.selectFrom('subscription_plans').selectAll().where('active', '=', true).orderBy('sort_order').execute();
  }
  async platformSettings(): Promise<PlatformSettings> {
    if (this.settings && Date.now() - this.settings.at < 5000) return this.settings.v;
    const rows = await this.app.selectFrom('platform_settings').selectAll().execute();
    const m = Object.fromEntries(rows.map((r: any) => [r.key, r.value]));
    const v = { trialDays: Number(m.trial_days ?? 0), readonlyGraceDays: Number(m.readonly_grace_days ?? 7),
                reminderDays: (m.reminder_days as number[]) ?? [30, 15, 3], paymentInstructions: typeof m.payment_instructions === 'string' ? m.payment_instructions : '',
                registrationOpen: m.registration_open !== false, supportContact: typeof m.support_contact === 'string' ? m.support_contact : '',
                announcement: typeof m.announcement_text === 'string' && m.announcement_text ? { text: m.announcement_text, level: (['info', 'warn', 'bad'].includes(m.announcement_level) ? m.announcement_level : 'info') as 'info' } : null,
                maintenance: { on: m.maintenance_on === true, message: typeof m.maintenance_message === 'string' ? m.maintenance_message : '' },
                flags: m.feature_flags && typeof m.feature_flags === 'object' ? (m.feature_flags as Record<string, boolean>) : {} };
    this.settings = { at: Date.now(), v };
    return v;
  }
  invalidateSettings() { this.settings = undefined; }

  async close() { await this.app.destroy(); await this.platform.destroy(); this.tenantDbs.clear(); await Promise.all(this.everPools.map((p) => p.end().catch(() => {}))); this.everPools = []; }
}
