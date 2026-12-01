import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { uuidv7 } from '../src/uuid7.js';
import { buildApp, type App } from '../src/app.js';
import { migrateAll, tenantDbName } from '../src/provision.js';
import { Client, PW, URL, cfg, activate, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';

let per: App; let shared: App; let own: pg.Pool;
beforeAll(async () => { shared = await start(); per = await buildApp({ ...cfg, TENANT_DB_MODE: 'per_company', OWNER_DATABASE_URL: URL('folio_owner', 'owner_dev_pw') } as any); own = owner(); }, 60_000);
const made: string[] = [];
afterAll(async () => { await per.close(); for (const n of made) { const id = n.slice(2).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'); await own.query('delete from tenants where id = $1', [id]).catch(() => {}); await own.query(`DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`).catch(() => {}); } await shared.close(); await own.end(); });
const inDb = async (db: string, q: string, p: unknown[] = []) => { const c = new pg.Client({ connectionString: URL('folio_platform', 'platform_dev_pw').replace(/\/folio_test$/, '/' + db) }); await c.connect(); try { return (await c.query(q, p)).rows; } finally { await c.end(); } };   // platform role bypasses RLS: for inspection only

describe('one database per company', () => {
  it('provisions the company its own database, keeps its data only there, and other companies cannot reach it', async () => {
    const slug = uniq('pc'); const email = `owner@${slug}.test`; const c = new Client(per, slug);
    const r = await c.post('/public/tenants', { companyName: 'Own DB ' + slug, slug, ownerName: 'Olivia', ownerEmail: email, password: PW }); expect(r.status).toBe(201);
    const reg = (await own.query('select id, db_name, db_state, db_schema from tenants where slug = $1', [slug])).rows[0];
    made.push(reg.db_name); expect(reg.db_name).toBe(tenantDbName(reg.id)); expect(reg.db_state).toBe('READY'); expect(reg.db_schema).toMatch(/^\d{3}_/);
    // the company's rows are in its own database and NOT in the shared one
    expect((await inDb(reg.db_name, 'select count(*)::int c from users where tenant_id = $1', [reg.id]))[0].c).toBe(1);
    expect((await own.query('select count(*)::int c from users where tenant_id = $1', [reg.id])).rows[0].c).toBe(0);
    // the whole sign-in flow works against it
    const mail = (await inDb(reg.db_name, "select body from email_outbox where to_email = $1 and subject = 'Verify your email'", [email]))[0].body;
    expect((await c.post('/auth/verify-email', { token: tokenIn(mail) })).status).toBe(200);
    const t = { slug, id: reg.id, ownerEmail: email, totp: '' }; expect((await signIn(c, t, email, PW, t)).status).toBe(200);
    // the platform owner activates the licence: the subscription lands in the company's own database
    const P = (await makePlatformAdmin(per, own)).c; const plan = await makePlan(P); await activate(P, reg.id, plan.id);
    expect((await inDb(reg.db_name, 'select count(*)::int c from subscriptions where tenant_id = $1', [reg.id]))[0].c).toBe(1); expect((await own.query('select count(*)::int c from subscriptions where tenant_id = $1', [reg.id])).rows[0].c).toBe(0);
    expect((await P.get('/platform/tenants')).body.tenants.find((x: any) => x.id === reg.id).license.state).toBe('ACTIVE');
    await signIn(c, t, email, PW, t);
    const id = uuidv7(); expect((await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id, data: { name: 'Isolated Client' } }] })).status).toBe(200);
    expect((await inDb(reg.db_name, 'select count(*)::int c from clients where id = $1', [id]))[0].c).toBe(1);
    expect((await own.query('select count(*)::int c from clients where id = $1', [id])).rows[0].c).toBe(0);
    // a shared-database company cannot see it, and this company's session is useless for another company
    const B = await newTenant(shared, own); expect((await B.c.get('/clients')).body?.clients?.some?.((x: any) => x.id === id) ?? false).toBe(false);
    const swapped = new Client(per, B.t.slug); swapped.jar = new Map(c.jar); expect([401, 403, 404]).toContain((await swapped.get('/auth/me')).status);
    // the mail worker finds mail that sits in a company database
    expect(await per.deps.db.everyPlatform().then((a) => a.length)).toBeGreaterThanOrEqual(2);
    // the migration runner brings every company database to the current version
    const done = await migrateAll(per.deps); expect(done[reg.db_name]).toBe(reg.db_schema);
  }, 60_000);

  it('a company whose database is not ready cannot be served (fails closed)', async () => {
    const { t } = await newTenant(shared, own); await own.query("update tenants set db_name = $2, db_state = 'PROVISIONING' where id = $1", [t.id, tenantDbName(t.id)]); shared.deps.db.forget(t.id);
    await expect(shared.deps.db.withTenant(t.id, async () => 1)).rejects.toThrow(/COMPANY_UNAVAILABLE/);
    await own.query("update tenants set db_name = null, db_state = 'SHARED' where id = $1", [t.id]); shared.deps.db.forget(t.id);
    expect(await shared.deps.db.withTenant(t.id, async () => 1)).toBe(1);
  });
});
