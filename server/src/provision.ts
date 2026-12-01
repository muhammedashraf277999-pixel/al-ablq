// Creates a company's own database. Safe to run again: every step checks what already exists (a half-finished company stays PROVISIONING and cannot be routed to).
import pg from 'pg';
import { sql } from 'kysely';
import type { Deps } from './deps.js';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { migrate } from '../scripts/migrate.js';

/** Tables that live only in the control database. A company database keeps the ids it was given but cannot point a foreign key at a table that is empty there. */
const CONTROL_ONLY = ['subscription_plans', 'announcements', 'platform_admins', 'incidents'];
export async function detachControlFks(c: pg.Client) {
  for (const r of (await c.query(`select conrelid::regclass::text t, conname from pg_constraint where contype = 'f' and confrelid::regclass::text = any($1::text[])`, [CONTROL_ONLY])).rows) await c.query(`ALTER TABLE ${r.t} DROP CONSTRAINT "${r.conname}"`);
}
/** Isolation between companies at the database level: a connection cap per database (and the pools in db.ts cap what one server process opens). */
export async function limitDb(ownerUrl: string, name: string, limit: number) {
  const admin = new pg.Client({ connectionString: ownerUrl }); await admin.connect();
  try { await admin.query(`ALTER DATABASE "${name}" CONNECTION LIMIT ${Math.trunc(limit)}`); } finally { await admin.end(); }   // name is generated from a uuid and limit is a validated integer
}
export const tenantDbName = (id: string) => `t_${id.replace(/-/g, '')}`;
export const last = async (url: string) => { const c = new pg.Client({ connectionString: url }); await c.connect(); try { return (await c.query('select max(name) n from schema_migrations')).rows[0].n as string; } finally { await c.end(); } };
export const swap = (url: string, name: string) => { const u = new URL(url); u.pathname = '/' + name; return u.toString(); };

const TEMPLATE = 'folio_tenant_template';
const MIGRATIONS = join(import.meta.dirname, '..', 'migrations');
/** Identifies the exact schema the code expects: a hash of every migration file (name and content). */
export const schemaHash = () => { const h = createHash('sha256'); for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) { h.update(f); h.update(readFileSync(join(MIGRATIONS, f))); } return h.digest('hex'); };

/** A ready-made, fully migrated empty company database. A new company is then a file-level copy (about a tenth of a second) instead of running every migration (seconds), which keeps sign-up fast and makes
 *  creating hundreds of companies practical. It is rebuilt automatically whenever the migrations change; if anything goes wrong the normal migration path is used instead. */
async function ensureTemplate(d: Deps): Promise<boolean> {
  const owner = d.cfg.OWNER_DATABASE_URL!; const want = schemaHash(); const lock = d.db.platform;
  const admin = new pg.Client({ connectionString: owner }); await admin.connect();
  try {
    await admin.query('select pg_advisory_lock(hashtextextended($1, 0))', ['tenant-template']);
    try {
      const cur = (await admin.query('select shobj_description(oid, \'pg_database\') c from pg_database where datname = $1', [TEMPLATE])).rows[0];
      if (cur?.c === want) return true;
      if (cur) { await admin.query(`ALTER DATABASE "${TEMPLATE}" IS_TEMPLATE false`); await admin.query(`DROP DATABASE "${TEMPLATE}" WITH (FORCE)`); }
      await admin.query(`CREATE DATABASE "${TEMPLATE}"`);
      await migrate(swap(owner, TEMPLATE));
      const c = new pg.Client({ connectionString: swap(owner, TEMPLATE) }); await c.connect(); try { await detachControlFks(c); } finally { await c.end(); }
      await admin.query(`ALTER DATABASE "${TEMPLATE}" IS_TEMPLATE true`); await admin.query(`COMMENT ON DATABASE "${TEMPLATE}" IS '${want}'`);
      return true;
    } finally { await admin.query('select pg_advisory_unlock(hashtextextended($1, 0))', ['tenant-template']).catch(() => {}); }
  } catch { return false; } finally { void lock; await admin.end().catch(() => {}); }
}

/** Creates the database, limits it, migrates it and copies the company row into it. Does not touch the registry state; used by provisioning and by moving a company. */
export async function buildDatabase(d: Deps, tenantId: string, name: string) {
  const owner = d.cfg.OWNER_DATABASE_URL; if (!owner) throw new Error('OWNER_DATABASE_URL is required for per-company databases');
  const admin = new pg.Client({ connectionString: owner }); await admin.connect();
  try {
    if (!(await admin.query('select 1 from pg_database where datname = $1', [name])).rowCount) {
      let done = false;
      if (await ensureTemplate(d)) { try { await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${TEMPLATE}"`); done = true; } catch { /* fall back to running the migrations */ } }
      if (!done) await admin.query(`CREATE DATABASE "${name}"`);   // name is generated from a uuid: no user text reaches this statement
    }
  } finally { await admin.end(); }
  await limitDb(owner, name, d.cfg.TENANT_DB_CONN_LIMIT);
  await migrate(swap(owner, name));   // a no-op for a copy of the template; completes anything the template did not have
  const row = (await sql<any>`select * from tenants where id = ${tenantId}`.execute(d.db.platform)).rows[0];
  const c = new pg.Client({ connectionString: swap(owner, name) }); await c.connect();
  try {
    await detachControlFks(c);
    await c.query('insert into tenants select * from json_populate_record(null::tenants, $1) on conflict (id) do nothing', [JSON.stringify({ ...row, db_name: name, db_state: 'READY' }, (_k, v) => (v && v.type === 'Buffer' && Array.isArray(v.data) ? '\\x' + Buffer.from(v.data).toString('hex') : v))]);
  } finally { await c.end(); }
  return last(swap(owner, name));
}

export async function provisionTenantDb(d: Deps, tenantId: string) {
  const name = tenantDbName(tenantId); const db = d.db.platform;
  await sql`update tenants set db_name = ${name}, db_state = 'PROVISIONING' where id = ${tenantId}`.execute(db); d.db.forget(tenantId);
  try { const v = await buildDatabase(d, tenantId, name); await sql`update tenants set db_state = 'READY', db_schema = ${v} where id = ${tenantId}`.execute(db); }
  catch (e) { await sql`update tenants set db_state = 'PROVISION_FAILED' where id = ${tenantId}`.execute(db); throw e; }
  finally { d.db.forget(tenantId); }
  return name;
}

/** Brings every company database up to the code's schema, a few at a time. Returns what changed per database. */
export async function migrateAll(d: Deps, parallel = 4) {
  const owner = d.cfg.OWNER_DATABASE_URL; if (!owner) throw new Error('OWNER_DATABASE_URL is required');
  const names = await d.db.tenantDatabases(); const out: Record<string, string> = {};
  for (let i = 0; i < names.length; i += parallel) await Promise.all(names.slice(i, i + parallel).map(async (n) => {
    try { await limitDb(owner, n, d.cfg.TENANT_DB_CONN_LIMIT); await migrate(swap(owner, n)); const c = new pg.Client({ connectionString: swap(owner, n) }); await c.connect(); try { await detachControlFks(c); } finally { await c.end(); } out[n] = await last(swap(owner, n)); } catch (e: any) { out[n] = 'FAILED: ' + e.message; }
  }));
  const head = await last(owner);
  for (const [n, v] of Object.entries(out)) if (v === head) await sql`update tenants set db_schema = ${v} where db_name = ${n}`.execute(d.db.platform);
  return out;
}
