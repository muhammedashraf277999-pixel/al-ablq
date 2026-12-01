import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import { Client, PW, URL, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const su = (sql: string) => { const r = spawnSync('su', ['postgres', '-c', `psql -q -d folio_test -c "${sql}"`], { encoding: 'utf8' }); return r.stdout + r.stderr; };
async function company() {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string;
  const roles = (await c.get('/admin/roles')).body.roles as any[];
  return { t, c, code, role: (n: string) => roles.find((r) => r.name === n).id as string };
}
const op = (entity: string, kind: string, id: string, extra: object = {}) => ({ opId: uuidv7(), entity, op: kind, id, ...extra });
const one = async (c: Client, o: any) => (await c.post('/sync', { ops: [o] })).body.results[0];

describe('delta pull is safe against late commits and large pages', () => {
  it('a write that started before a pull but committed after it is still delivered', async () => {
    const co = await company(); const id = uuidv7();
    await one(co.c, op('client', 'create', id, { data: { name: 'Before' } }));
    const raw = new pg.Pool({ connectionString: URL('folio_app', 'app_dev_pw'), max: 1 }); const x = await raw.connect();
    await x.query('BEGIN'); await x.query(`select set_config('app.tenant_id',$1,true)`, [co.t.id]);
    await x.query(`update clients set name='Late commit' where id=$1`, [id]); // transaction start time is now() == updated_at
    const during = (await co.c.get('/sync/changes')).body;                      // pull while the write is still in flight
    expect(during.changes.clients[0].name).toBe('Before');
    await new Promise((r) => setTimeout(r, 30));
    await x.query('COMMIT'); x.release(); await raw.end();
    const after = (await co.c.get('/sync/changes?since=' + encodeURIComponent(during.serverTime))).body;
    expect(after.changes.clients.map((c: any) => [c.id, c.name])).toEqual([[id, 'Late commit']]); // the naive cursor would have lost it
  });
  it('pages large result sets with a (updated_at, id) cursor, even when every row shares one timestamp', async () => {
    const co = await company();
    await app.deps.db.withTenant(co.t.id, async ({ trx }) => { const { sql } = await import('kysely'); // one statement: every row gets the same updated_at
      await sql`insert into clients (id, tenant_id, name) select uuid_generate_v7(), ${co.t.id}, 'Bulk ' || g from generate_series(1, 1100) g`.execute(trx); });
    const seen = new Set<string>(); let pages = 0; let q = '/sync/changes?entity=clients';
    for (;;) {
      const r = (await co.c.get(q)).body; pages++; for (const c of r.changes.clients) seen.add(c.id);
      if (!r.next.clients) break;
      q = `/sync/changes?entity=clients&since=${encodeURIComponent(r.next.clients.since)}&afterId=${r.next.clients.afterId}`;
      expect(pages).toBeLessThan(10);
    }
    const total = (await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('clients').select('id').execute())).length;
    expect(seen.size).toBe(total); expect(pages).toBeGreaterThanOrEqual(3);
  });
  it('rejects a malformed cursor', async () => {
    const co = await company();
    expect((await co.c.get('/sync/changes?since=yesterday')).status).toBe(400);
    expect((await co.c.get(`/sync/changes?afterId=${uuidv7()}`)).status).toBe(400); // afterId alone is meaningless
  });
});

describe('ledger entries need lines', () => {
  it('a header with no lines cannot be committed, even through raw SQL', async () => {
    const co = await company();
    await expect(app.deps.db.withTenant(co.t.id, ({ trx }) => trx.insertInto('journal_entries').values({ tenant_id: co.t.id, posted_on: '2026-11-25', memo: 'empty header', currency: 'EGP' }).execute()))
      .rejects.toThrow(/at least two/);
  });
});

describe('tenant-safe foreign keys', () => {
  it('EVERY foreign key between tenant tables includes tenant_id (introspective)', async () => {
    const r = await own.query(`select c.conrelid::regclass::text as child, c.conname,
        (select array_agg(a.attname) from pg_attribute a where a.attrelid = c.conrelid and a.attnum = any (c.conkey)) as cols
      from pg_constraint c where c.contype = 'f' and c.connamespace = 'public'::regnamespace
        and exists (select 1 from pg_attribute a where a.attrelid = c.conrelid and a.attname = 'tenant_id' and not a.attisdropped)
        and exists (select 1 from pg_attribute a where a.attrelid = c.confrelid and a.attname = 'tenant_id' and not a.attisdropped)`);
    expect(r.rows.length).toBeGreaterThan(15);
    for (const x of r.rows) expect(x.cols, `${x.child}.${x.conname}`).toContain('tenant_id');
  });
  it('the database refuses rows that point at another tenant, even for a superuser that bypasses RLS', async () => {
    const A = await company(); const B = await company();
    const clientB = uuidv7(); await one(B.c, op('client', 'create', clientB, { data: { name: 'B Client' } }));
    const roleB = B.role('Employee'); const userA = (await A.c.get('/auth/me')).body.user.id;
    expect(su(`insert into projects (id, tenant_id, client_id, code, name, currency) values (uuid_generate_v7(), '${A.t.id}', '${clientB}', 'XT-1', 'cross', 'EGP')`)).toMatch(/foreign key/);
    expect(su(`update users set role_id = '${roleB}' where id = '${userA}'`)).toMatch(/foreign key/);
    expect(su(`insert into time_entries (id, tenant_id, project_id, user_id, work_date, minutes) values (uuid_generate_v7(), '${A.t.id}', uuid_generate_v7(), '${userA}', current_date, 5)`)).toMatch(/foreign key/);
    // control: the same statement shape with the SAME tenant works
    const clientA = uuidv7(); await one(A.c, op('client', 'create', clientA, { data: { name: 'A Client' } }));
    expect(su(`insert into projects (id, tenant_id, client_id, code, name, currency) values (uuid_generate_v7(), '${A.t.id}', '${clientA}', 'XT-2', 'same tenant', 'EGP')`)).not.toMatch(/ERROR/);
  });
});

describe('sync idempotency is scoped to the user', () => {
  it("another user replaying someone's opId and payload gets a refusal, never their data", async () => {
    const co = await company();
    const mk = async (name: string, role: string) => {
      const email = `${name.toLowerCase()}.${uniq('u')}@${co.t.slug}.test`; const k = new Client(app, co.t.slug);
      await k.post('/join/' + co.t.slug, { code: co.code, fullName: name + ' Person', email, password: PW }, { csrf: false });
      await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
      const id = (await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id;
      await co.c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: co.role(role) }, { headers: idem() });
      await signIn(k, co.t, email, PW, { totp: '' }); return k;
    };
    const pm = await mk('Pam', 'Project Manager'); const staff = await mk('Stan', 'Employee');
    const cid = uuidv7(); const clientOp = op('client', 'create', cid, { data: { name: 'PM Client' } });
    expect((await one(pm, clientOp)).status).toBe('APPLIED');
    const replay = await one(staff, clientOp);
    expect(replay).toMatchObject({ status: 'REJECTED', error: { code: 'IDEMPOTENCY_KEY_REUSED' } }); expect(JSON.stringify(replay)).not.toContain('PM Client');
    expect((await one(pm, clientOp)).replayed).toBe(true); // the author's own retry still works
  });
});
