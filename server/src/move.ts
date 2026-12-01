// Moves ONE existing company from the shared database into its own database, with the company paused (state MOVING) so nothing is written during the copy.
// Safe by design: the shared database is only READ (the company's rows stay there untouched until you purge them), every table's row count is compared, the audit chain is
// verified in the new database, and any failure drops the new database and puts the company back exactly as it was.
import pg from 'pg';
import { sql } from 'kysely';
import type { Deps } from './deps.js';
import { buildDatabase, last, swap, tenantDbName } from './provision.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEEP_IN_CONTROL = new Set(['identity_members']);   // the link between a person's accounts in several companies stays in the control database

export interface MoveResult { database: string; tables: Record<string, number>; auditBroken: number }

export async function moveToOwnDatabase(d: Deps, tenantId: string, o: { settleMs?: number; log?: (m: string) => void } = {}): Promise<MoveResult> {
  if (!UUID.test(tenantId)) throw new Error('bad tenant id'); const log = o.log ?? (() => {}); const owner = d.cfg.OWNER_DATABASE_URL; if (!owner) throw new Error('OWNER_DATABASE_URL is required');
  const ctl = d.db.platform; const t = (await sql<any>`select id, slug, db_name, db_state from tenants where id = ${tenantId}`.execute(ctl)).rows[0];
  if (!t) throw new Error('no such company'); if (t.db_name) throw new Error('this company already has its own database'); if (t.db_state !== 'SHARED') throw new Error('company is busy: ' + t.db_state);
  const name = tenantDbName(tenantId);
  await sql`update tenants set db_state = 'MOVING' where id = ${tenantId} and db_state = 'SHARED'`.execute(ctl); d.db.forget(tenantId);
  log('company paused'); await new Promise((r) => setTimeout(r, o.settleMs ?? 11_000));   // other server processes cache the route for up to 10 s: wait until none of them can still write
  const src = (url: string) => new pg.Client({ connectionString: url });
  const app = src(d.cfg.APP_DATABASE_URL), plat = src(d.cfg.PLATFORM_DATABASE_URL), dst = src(swap(owner, name));
  const live = new Set<pg.Client>();   // only clients that really connected may be rolled back or closed (on one that never connected, query() and end() wait for ever)
  const closeAll = async () => { if (live.has(dst)) await dst.query('ROLLBACK').catch(() => {}); for (const c of live) await c.end().catch(() => {}); live.clear(); };
  const dropNew = async () => { const a = src(owner); await a.connect(); try { await a.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } finally { await a.end(); } };
  try {
    await buildDatabase(d, tenantId, name); log('database built');
    await app.connect(); live.add(app); await plat.connect(); live.add(plat); await dst.connect(); live.add(dst);
    const tables = (await plat.query(`select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.table_schema = 'public' and c.column_name = 'tenant_id' order by 1`)).rows.map((r) => r.table_name as string).filter((x) => !KEEP_IN_CONTROL.has(x));
    // the new database is not live yet: inside ONE transaction relax its constraints for the copy, then restore every one of them (a failure rolls all of it back)
    await dst.query('BEGIN');
    const fks = (await dst.query(`select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) def from pg_constraint where contype = 'f'`)).rows;
    for (const f of fks) await dst.query(`ALTER TABLE ${f.t} DROP CONSTRAINT "${f.conname}"`);
    const rls = (await dst.query(`select c.relname, c.relrowsecurity, c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity`)).rows;
    for (const r of rls) await dst.query(`ALTER TABLE "${r.relname}" NO FORCE ROW LEVEL SECURITY; ALTER TABLE "${r.relname}" DISABLE ROW LEVEL SECURITY`);
    for (const x of tables) await dst.query(`ALTER TABLE "${x}" DISABLE TRIGGER USER`);   // the audit chain is copied verbatim, so its hash and append-only triggers must not run
    const counts: Record<string, number> = {};
    for (const x of tables) {
      // read as the application role (it sees exactly this company's rows through RLS); a table that role cannot read is read by the platform role instead
      let reader = app; let usedApp = true;
      const open = async (c: pg.Client, byApp: boolean) => { await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); if (byApp) await c.query(`select set_config('app.tenant_id', '${tenantId}', true)`); await c.query(`DECLARE mv NO SCROLL CURSOR FOR select row_to_json(t) j from "${x}" t where t.tenant_id = '${tenantId}'`); };
      try { await open(app, true); } catch (e: any) { await app.query('ROLLBACK').catch(() => {}); if (e?.code !== '42501') throw e; reader = plat; usedApp = false; await open(plat, false); }
      let n = 0;
      for (;;) { const rows = (await reader.query('FETCH 2000 FROM mv')).rows; if (!rows.length) break; n += rows.length; await dst.query(`insert into "${x}" select * from json_populate_recordset(null::"${x}", $1::json)`, [JSON.stringify(rows.map((r) => r.j))]); }
      await reader.query('CLOSE mv'); await reader.query('COMMIT'); void usedApp; counts[x] = n;
    }
    const head = (await plat.query(`select tenant_key, encode(head_hash, 'hex') h from audit_chain_heads where tenant_key = $1`, [tenantId])).rows[0];
    if (head) await dst.query(`insert into audit_chain_heads (tenant_key, head_hash) values ($1, decode($2, 'hex')) on conflict (tenant_key) do update set head_hash = excluded.head_hash`, [head.tenant_key, head.h]);
    // verify while the constraints are relaxed: same number of rows in every table, and an intact audit chain, or everything is rolled back
    for (const x of tables) { const dc = Number((await dst.query(`select count(*)::int c from "${x}" where tenant_id = $1`, [tenantId])).rows[0].c); if (dc !== counts[x]) throw new Error(`row count mismatch in ${x}: copied ${counts[x]}, found ${dc}`); }
    const broken = Number((await dst.query(`select audit_verify($1::uuid) b`, [tenantId])).rows[0].b); if (broken > 0) throw new Error(`audit chain broken after copy (${broken} rows)`);
    for (const x of tables) await dst.query(`ALTER TABLE "${x}" ENABLE TRIGGER USER`);
    for (const r of rls) await dst.query(`ALTER TABLE "${r.relname}" ENABLE ROW LEVEL SECURITY${r.relforcerowsecurity ? `; ALTER TABLE "${r.relname}" FORCE ROW LEVEL SECURITY` : ''}`);
    for (const f of fks) await dst.query(`ALTER TABLE ${f.t} ADD CONSTRAINT "${f.conname}" ${f.def}`);   // re-checks every foreign key against the copied data
    await dst.query('COMMIT'); log('rows copied');
    // flip: from now on every request for this company goes to its own database
    const v = await last(swap(owner, name));
    await sql`update tenants set db_name = ${name}, db_state = 'READY', db_schema = ${v} where id = ${tenantId}`.execute(ctl); d.db.forget(tenantId); log('company is live in its own database');
    return { database: name, tables: counts, auditBroken: broken };
  } catch (e) {
    await closeAll();
    await dropNew().catch(() => {}); await sql`update tenants set db_state = 'SHARED', db_name = null where id = ${tenantId}`.execute(ctl); d.db.forget(tenantId);   // back exactly as it was
    throw e;
  } finally { await closeAll(); }
}
