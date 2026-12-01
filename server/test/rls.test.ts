import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { execSync, spawnSync } from 'node:child_process';
import { URL, owner, start, newTenant, makePlatformAdmin, makePlan, activate } from './helpers.js';
import type { App } from '../src/app.js';

/** Runs SQL as the postgres superuser (bypasses RLS) and returns stdout+stderr, whether it succeeds or fails. */
function suOut(sql: string): string {
  const r = spawnSync('su', ['postgres', '-c', `psql -q -d folio_test -c "${sql}"`], { encoding: 'utf8' });
  return (r.stdout ?? '') + (r.stderr ?? '');
}
let app: App; let own: pg.Pool; let appPool: pg.Pool; let A: any; let B: any;

async function asTenant<T>(tid: string | null, fn: (c: pg.PoolClient) => Promise<T>) {
  const c = await appPool.connect();
  try {
    await c.query('BEGIN');
    if (tid) await c.query(`select set_config('app.tenant_id', $1, true)`, [tid]);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

beforeAll(async () => {
  app = await start(); own = owner(); appPool = new pg.Pool({ connectionString: URL('folio_app', 'app_dev_pw'), max: 2 });
  A = await newTenant(app, own); B = await newTenant(app, own);
});
afterAll(async () => { await app.close(); await own.end(); await appPool.end(); });

describe('role hardening', () => {
  it('app role cannot bypass RLS and is not a superuser', async () => {
    const r = await own.query(`select rolname, rolsuper, rolbypassrls from pg_roles where rolname in ('folio_app','folio_platform','folio_owner')`);
    const m = Object.fromEntries(r.rows.map((x) => [x.rolname, x]));
    expect(m.folio_app).toMatchObject({ rolsuper: false, rolbypassrls: false });
    expect(m.folio_owner).toMatchObject({ rolsuper: false, rolbypassrls: false }); // owner is subject to FORCE RLS too
    expect(m.folio_platform.rolsuper).toBe(false);
  });
  // Introspective: a table added in a later migration cannot skip RLS silently.
  const NOT_TENANT_SCOPED = ['alert_rules', 'alerts', 'announcements', 'audit_chain_heads', 'deployments', 'error_events', 'error_groups', 'identities', 'inbound_messages', 'incident_events', 'incidents', 'integrations', 'legal_documents', 'mail_domains', 'mail_suppressions', 'maintenance_windows', 'node_code_directory', 'node_directory', 'platform_admins', 'platform_settings', 'releases', 'schema_migrations', 'subscription_plans', 'tenant_quotas', 'tenants', 'trial_claims'];
  it('EVERY public table with a tenant_id has RLS enabled+forced and an index that leads with tenant_id', async () => {
    const r = await own.query(`select c.relname, c.relrowsecurity, c.relforcerowsecurity,
      exists (select 1 from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
              where i.indrelid = c.oid and a.attname = 'tenant_id') as indexed
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)`);
    const names = r.rows.map((x) => x.relname).sort();
    expect(names).toEqual(expect.arrayContaining(['audit_log', 'email_outbox', 'idempotency_keys', 'join_links', 'one_time_tokens', 'refresh_tokens', 'roles', 'subscriptions', 'users']));
    for (const x of r.rows) expect(x, x.relname).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true, indexed: true });
  });
  it('every public table WITHOUT a tenant_id is on an explicit allow-list (new tables must be classified on purpose)', async () => {
    const r = await own.query(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not exists
        (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)`);
    expect(r.rows.map((x) => x.relname).sort()).toEqual(NOT_TENANT_SCOPED);
  });
});

describe('row level security fails closed', () => {
  it('no tenant context: zero rows and no writes', async () => {
    expect((await asTenant(null, (c) => c.query('select * from users'))).rowCount).toBe(0);
    expect((await asTenant(null, (c) => c.query('select * from audit_log'))).rowCount).toBe(0);
    await expect(asTenant(null, (c) => c.query(`insert into roles (tenant_id, name) values ('${A.t.id}', 'x')`))).rejects.toThrow(/row-level security/);
  });
  it('an empty / garbage context also yields nothing', async () => {
    expect((await asTenant('', (c) => c.query('select * from users'))).rowCount).toBe(0);
  });
  it('tenant A sees only A; tenant B only B', async () => {
    const a = await asTenant(A.t.id, (c) => c.query('select distinct tenant_id from users'));
    const b = await asTenant(B.t.id, (c) => c.query('select distinct tenant_id from users'));
    expect(a.rows.map((r) => r.tenant_id)).toEqual([A.t.id]);
    expect(b.rows.map((r) => r.tenant_id)).toEqual([B.t.id]);
  });
  it('A cannot read, update or delete B rows by id (IDOR at the database)', async () => {
    const bUser = (await asTenant(B.t.id, (c) => c.query('select id from users limit 1'))).rows[0].id;
    expect((await asTenant(A.t.id, (c) => c.query('select * from users where id=$1', [bUser]))).rowCount).toBe(0);
    expect((await asTenant(A.t.id, (c) => c.query(`update users set full_name='pwned' where id=$1`, [bUser]))).rowCount).toBe(0);
    expect((await asTenant(A.t.id, (c) => c.query('delete from users where id=$1', [bUser]))).rowCount).toBe(0);
    expect((await asTenant(B.t.id, (c) => c.query('select full_name from users where id=$1', [bUser]))).rows[0].full_name).toBe('Olivia Owner');
  });
  it('A cannot insert rows that belong to B, nor move its own row to B', async () => {
    await expect(asTenant(A.t.id, (c) => c.query(`insert into roles (tenant_id, name) values ('${B.t.id}', 'sneaky')`))).rejects.toThrow(/row-level security/);
    await expect(asTenant(A.t.id, (c) => c.query(`update roles set tenant_id='${B.t.id}'`))).rejects.toThrow(/row-level security/);
  });
  it('the tenant setting never leaks across pooled connections', async () => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN'); await c.query(`select set_config('app.tenant_id', $1, true)`, [A.t.id]);
      expect(Number((await c.query('select count(*) from users')).rows[0].count)).toBeGreaterThan(0); await c.query('COMMIT');
      expect(Number((await c.query('select count(*) from users')).rows[0].count)).toBe(0); // same connection, new transaction
    } finally { c.release(); }
  });
  it('app role cannot read the tenants table or the platform admins', async () => {
    await expect(asTenant(A.t.id, (c) => c.query('select * from tenants'))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A.t.id, (c) => c.query('select * from platform_admins'))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A.t.id, (c) => c.query('select wrapped_dek from tenants'))).rejects.toThrow(/permission denied/);
  });
  it('pre-auth lookup functions expose only what they must', async () => {
    const r = await appPool.query(`select * from resolve_tenant($1)`, [A.t.slug]);
    expect(Object.keys(r.rows[0]).sort()).toEqual(['id', 'status']);
    expect((await appPool.query(`select current_tenant_wrapped_dek() as w`)).rows[0].w).toBeNull(); // no context, no key
  });
  it('tenants cannot write their own subscription or plans', async () => {
    await expect(asTenant(A.t.id, (c) => c.query(`insert into subscriptions (tenant_id, kind, plan_name, price_minor, currency, max_users, months, starts_at, expires_at)
      values ('${A.t.id}','PAID','free',0,'EGP',9999,12, now(), now() + interval '10 years')`))).rejects.toThrow(/row-level security|permission denied/);
    await expect(asTenant(A.t.id, (c) => c.query(`update subscription_plans set max_users = 99999`))).rejects.toThrow(/permission denied/);
  });
});

describe('UUIDv7 primary keys', () => {
  it('are version 7, variant 10, and increase over time', async () => {
    const r = await own.query(`select uuid_generate_v7()::text as u from generate_series(1,50)`);
    const ids: string[] = r.rows.map((x) => x.u);
    for (const u of ids) expect(u).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const ms = ids.map((u) => parseInt(u.replace(/-/g, '').slice(0, 12), 16));
    expect([...ms].sort((a, b) => a - b)).toEqual(ms);
  });
});

describe('audit log is immutable and tamper-evident', () => {
  it('app role: no update, delete or truncate', async () => {
    await expect(asTenant(A.t.id, (c) => c.query(`update audit_log set action='x'`))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A.t.id, (c) => c.query(`delete from audit_log`))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A.t.id, (c) => c.query(`truncate audit_log`))).rejects.toThrow(/permission denied/);
  });
  it('the table owner is locked out by FORCE RLS; a superuser is still stopped by the trigger', async () => {
    expect((await own.query(`update audit_log set action='x'`)).rowCount).toBe(0);
    expect((await own.query(`delete from audit_log`)).rowCount).toBe(0);
    for (const q of [`update audit_log set action='x'`, `delete from audit_log`, `truncate audit_log`]) {
      expect(suOut(q), q).toMatch(/append-only/);
    }
  });
  it('the hash chain verifies, and a tampered row is detected', async () => {
    const p = await makePlatformAdmin(app, own);
    expect((await p.c.get(`/platform/tenants/${A.t.id}/audit-verify`)).body).toEqual({ brokenRows: 0 });
    // worst case: someone with superuser rights disables the trigger and rewrites history. The chain must expose it.
    suOut('alter table audit_log disable trigger audit_no_update');
    try {
      suOut(`update audit_log set action='forged' where id = (select id from audit_log where tenant_id='${A.t.id}' order by created_at limit 1)`);
      expect((await p.c.get(`/platform/tenants/${A.t.id}/audit-verify`)).body.brokenRows).toBeGreaterThan(0);
    } finally { suOut('alter table audit_log enable trigger audit_no_update'); }
  });
  it('each tenant has its own chain, so B is unaffected by tampering with A', async () => {
    const p = await makePlatformAdmin(app, own);
    expect((await p.c.get(`/platform/tenants/${B.t.id}/audit-verify`)).body).toEqual({ brokenRows: 0 });
  });
});

it('subscription/activation helpers wire up (smoke)', async () => {
  const p = await makePlatformAdmin(app, own);
  const plan = await makePlan(p.c);
  expect((await activate(p.c, A.t.id, plan.id)).priceMinor).toBe(300000);
});
