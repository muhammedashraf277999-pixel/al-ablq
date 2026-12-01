import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generate } from 'otplib';
import { sql } from 'kysely';
import { uuidv7 } from '../src/uuid7.js';
import { buildApp, type App } from '../src/app.js';
import { moveToOwnDatabase } from '../src/move.js';
import { processAnnouncements } from '../src/announce.js';
import { tenantDbName } from '../src/provision.js';
import { Client, PW, URL, activate, cfg, lastMailAny, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, start } from './helpers.js';

let per: App; let shared: App; let own: pg.Pool; let P: Client; const made: string[] = [];
beforeAll(async () => {
  shared = await start(); per = await buildApp({ ...cfg, TENANT_DB_MODE: 'per_company', OWNER_DATABASE_URL: URL('folio_owner', 'owner_dev_pw') } as any); own = owner(); P = (await makePlatformAdmin(per, own)).c;
}, 60_000);
afterAll(async () => {
  await per.close(); await shared.close();
  for (const n of made) { const id = n.slice(2).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'); await own.query('delete from tenants where id = $1', [id]).catch(() => {}); await own.query(`DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`).catch(() => {}); }
  await own.end();
});
const inDb = async (db: string, q: string, p: unknown[] = []) => { const c = new pg.Client({ connectionString: URL('folio_platform', 'platform_dev_pw').replace(/\/folio_test$/, '/' + db) }); await c.connect(); try { return (await c.query(q, p)).rows; } finally { await c.end(); } };
const code = async (secret: string) => { await resetAuthState(per); return generate({ secret }); };
/** A company created in per-company mode: its own database, licence active, owner signed in. */
const company = async () => {
  const x = await newTenant(per, own); made.push(tenantDbName(x.t.id)); await activate(P, x.t.id, (await makePlan(P, { maxUsers: 8 })).id); return x;
};
const sharedCompany = async () => { const x = await newTenant(shared, own); await activate(P, x.t.id, (await makePlan(P, { maxUsers: 8 })).id); return x; };

describe('platform views gather from every company database', () => {
  it('lists companies, licence state, usage, announcements, security and operations across databases', async () => {
    const A = await company(); const B = await sharedCompany();
    const reg = (await own.query('select db_name from tenants where id = $1', [A.t.id])).rows[0]; expect(reg.db_name).toBe(tenantDbName(A.t.id));
    // companies + licence
    const list = (await P.get('/platform/tenants')).body.tenants; expect(list.find((x: any) => x.id === A.t.id).license.state).toBe('ACTIVE'); expect(list.find((x: any) => x.id === B.t.id).license.state).toBe('ACTIVE');
    const detail = (await P.get(`/platform/tenants/${A.t.id}`)).body; expect(detail.users.ACTIVE).toBe(1); expect(detail.subscriptions.length).toBe(1);
    // the platform's own action on a company is audited INSIDE that company's database, and the chain verifies there
    expect((await P.post(`/platform/tenants/${A.t.id}/status`, { status: 'ACTIVE' })).status).toBe(200);
    expect((await inDb(reg.db_name, "select count(*)::int c from audit_log where action = 'tenant.active'"))[0].c).toBe(1); expect((await P.get(`/platform/tenants/${A.t.id}/audit-verify`)).body.brokenRows).toBe(0);
    // usage shows the size of the company's own database
    const u = (await P.get('/platform/usage')).body.companies.find((x: any) => x.id === A.t.id); expect(u.users).toBe(1); expect(u.databaseBytes).toBeGreaterThan(1e5);
    // announcements: one for a company with its own database and one in the shared database, counted and acknowledged correctly
    const body = { kind: 'maintenance', titleEn: 'Fan-out', bodyEn: 'x', audience: { type: 'tenants', tenantIds: [A.t.id, B.t.id] }, channels: ['in_app', 'email'], requireAck: true };
    const r = await P.post('/platform/announcements', body); expect(r.status).toBe(201); expect(r.body.recipients).toEqual({ users: 2, companies: 2 });
    await processAnnouncements(per.deps, per.push); await processAnnouncements(per.deps, per.push);
    expect((await inDb(reg.db_name, 'select count(*)::int c from announcement_deliveries where announcement_id = $1', [r.body.id]))[0].c).toBe(2);   // in_app + email, in A's own database
    const det = (await P.get(`/platform/announcements/${r.body.id}`)).body; expect(det.byChannel.find((x: any) => x.channel === 'in_app' && x.status === 'SENT').c).toBe(2);
    expect((await A.c.get('/announcements/pending')).body.announcements.length).toBe(1); expect((await A.c.post(`/announcements/${r.body.announcements?.[0]?.id ?? r.body.id}/ack`)).status).toBe(200);
    expect((await P.get(`/platform/announcements/${r.body.id}`)).body.byChannel.some((x: any) => x.status === 'ACKNOWLEDGED')).toBe(true);
    // security + operations see a failed sign-in that happened in A's database
    await resetAuthState(per, A.t.id, A.t.ownerEmail); expect((await new Client(per, A.t.slug).post('/auth/login', { tenant: A.t.slug, email: A.t.ownerEmail, password: 'Wrong-pass-123!' }, { csrf: false })).status).toBe(401);
    const sec = (await P.get('/platform/security')).body; expect(sec.failed.some((f: any) => f.company === 'Acme ' + A.t.slug)).toBe(true);
    const ops = (await P.get('/platform/ops')).body; expect(ops.companyDatabases.count).toBeGreaterThanOrEqual(1); expect(ops.security.last24h['auth.login_failed']).toBeGreaterThanOrEqual(1);
  }, 60_000);
});

describe('people and lookups that start before a company is known', () => {
  it('the company switcher links a company with its own database to a shared one and switches both ways', async () => {
    const A = await company(); const B = await sharedCompany();
    expect((await A.c.post('/me/companies/link', { tenant: B.t.slug, email: B.t.ownerEmail, password: PW, totp: await code(B.t.totp) })).status).toBe(200);
    const list = (await A.c.get('/me/companies')).body.companies; expect(list.map((x: any) => x.slug).sort()).toEqual([A.t.slug, B.t.slug].sort()); expect(list.find((x: any) => x.slug === B.t.slug).role).toBe('OWNER');
    const sw = await A.c.post('/me/companies/switch', { tenantId: B.t.id, totp: await code(A.t.totp) }); expect(sw.status, JSON.stringify(sw.body)).toBe(200); expect(sw.body.company).toBe(B.t.slug);
    A.c.tenant = B.t.slug; const me = await A.c.get('/auth/me'); expect(me.status, JSON.stringify(me.body)).toBe(200); expect(me.body.user.email).toBe(B.t.ownerEmail);
  }, 60_000);
  it('"which company is my e-mail in" finds a company that has its own database', async () => {
    const A = await company(); const c = new Client(per); expect((await c.post('/auth/find-company', { email: A.t.ownerEmail }, { csrf: false })).status).toBe(202);
    const mail = await lastMailAny(per, A.t.ownerEmail, 'Your Muhandes Manager companies'); expect(mail).toContain(A.t.slug);
  }, 30_000);
  it('a Master Node introduces itself and is found without searching every company database', async () => {
    const A = await company(); const sub = (await P.get(`/platform/tenants/${A.t.id}`)).body.subscriptions[0].id; await P.post(`/platform/subscriptions/${sub}/features`, { masterNode: true, reason: 'test' }); await A.c.get('/auth/me');
    const code1 = (await A.c.post('/admin/nodes/enrollment-codes')).body; expect(code1.code).toBeTruthy();
    const dir = (await own.query('select company_id from node_code_directory where company_id = $1', [A.t.id])).rows; expect(dir.length).toBe(1);
    const { generateKeyPairSync, createHash } = await import('node:crypto'); const { publicKeyB64u } = await import('../src/nodes.js'); const pub = publicKeyB64u(generateKeyPairSync('ed25519').privateKey);
    const e = await new Client(per).post('/node/enroll', { code: code1.code, name: 'HQ', fingerprint: createHash('sha256').update(pub).digest('hex'), publicKey: pub }, { csrf: false });
    if (e.status === 503) return;   // no licence-grant signing key in this environment: enrolment itself is not available, nothing to check
    expect(e.status).toBe(201); expect((await own.query('select company_id from node_directory where node_id = $1', [e.body.nodeId])).rows[0].company_id).toBe(A.t.id);
    expect((await new Client(per).post('/node/enroll', { code: code1.code, name: 'again', fingerprint: 'f'.repeat(64), publicKey: pub }, { csrf: false })).status).toBe(400);   // a code works once
  }, 30_000);
});

describe('companies cannot affect each other', () => {
  it('a company that uses up ITS connection allowance does not slow or block any other company', async () => {
    const A = await company(); const B = await company(); const dbA = tenantDbName(A.t.id);
    await A.c.get('/auth/me'); const used = Number((await own.query('select count(*)::int c from pg_stat_activity where datname = $1', [dbA])).rows[0].c);   // what the server itself holds for A
    await own.query(`ALTER DATABASE "${dbA}" CONNECTION LIMIT ${used + 3}`);
    const held: pg.Client[] = []; const mk = () => new pg.Client({ connectionString: URL('folio_owner', 'owner_dev_pw').replace(/\/folio_test$/, '/' + dbA) });
    try {
      for (let i = 0; i < 3; i++) { const c = mk(); await c.connect(); held.push(c); }
      const extra = mk(); await expect(extra.connect()).rejects.toMatchObject({ code: '53300' });                  // A is at its limit: PostgreSQL itself refuses more
      const t0 = performance.now(); const r = await Promise.all(Array.from({ length: 20 }, () => B.c.get('/auth/me'))); const ms = performance.now() - t0;
      expect(r.every((x) => x.status === 200)).toBe(true); expect(ms).toBeLessThan(5000);                         // B is unaffected
      const s = await sharedCompany(); expect((await s.c.get('/auth/me')).status).toBe(200);                      // and so are companies in the shared database
    } finally { for (const c of held) await c.end().catch(() => {}); await own.query(`ALTER DATABASE "${dbA}" CONNECTION LIMIT ${per.deps.cfg.TENANT_DB_CONN_LIMIT}`); }
  }, 60_000);
  it('one company\'s data and sessions are useless in another company\'s database', async () => {
    const A = await company(); const B = await company();
    expect((await A.c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: 'Only A' } }] })).status).toBe(200);
    expect((await inDb(tenantDbName(B.t.id), "select count(*)::int c from clients where name = 'Only A'"))[0].c).toBe(0);
    const stolen = new Client(per, B.t.slug); stolen.jar = new Map(A.c.jar); expect([401, 403, 404]).toContain((await stolen.get('/auth/me')).status);
  }, 30_000);
});

describe('moving an existing company into its own database', () => {
  it('copies everything, keeps working with the same session, verifies the audit chain, and a failed move puts it back untouched', async () => {
    const X = await sharedCompany(); const id = X.t.id;
    expect((await X.c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: 'Moved Client' } }] })).status).toBe(200);
    const before = (await X.c.get('/dashboard')).body;
    // a move that fails half way (no usable owner connection) must leave the company exactly as it was
    const broken = { ...per.deps, cfg: { ...per.deps.cfg, OWNER_DATABASE_URL: 'postgres://nobody:x@127.0.0.1:1/none' } } as any;
    await expect(moveToOwnDatabase(broken, id, { settleMs: 0 })).rejects.toBeTruthy();
    const st = (await own.query('select db_name, db_state from tenants where id = $1', [id])).rows[0]; expect(st).toEqual({ db_name: null, db_state: 'SHARED' }); shared.deps.db.forget(id);
    expect((await X.c.get('/auth/me')).status).toBe(200);
    // the real move
    const r = await moveToOwnDatabase(per.deps, id, { settleMs: 0 }); made.push(r.database); shared.deps.db.forget(id); expect(r.auditBroken).toBe(0); expect(r.tables.users).toBe(1); expect(r.tables.clients).toBeGreaterThanOrEqual(1);
    expect((await inDb(r.database, "select count(*)::int c from clients where name = 'Moved Client'"))[0].c).toBe(1);
    expect((await X.c.get('/auth/me')).status).toBe(200);                                                             // the same session keeps working
    expect((await X.c.get('/dashboard')).body.clients ?? before.clients).toEqual(before.clients);
    expect((await P.get(`/platform/tenants/${id}/audit-verify`)).body.brokenRows).toBe(0);
    expect((await X.c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: 'After move' } }] })).status).toBe(200);
    expect((await inDb(r.database, "select count(*)::int c from clients where name = 'After move'"))[0].c).toBe(1);   // new writes land in the new database
    expect((await own.query("select count(*)::int c from clients where name = 'After move'")).rows[0].c).toBe(0);
    await expect(moveToOwnDatabase(per.deps, id, { settleMs: 0 })).rejects.toThrow(/already has its own database/);
  }, 90_000);
});
