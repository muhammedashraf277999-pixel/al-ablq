import type pg from 'pg';
import { Client, PW, activate, idem, lastMail, makePlan, newTenant, signIn, tokenIn, uniq } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

export const op = (entity: string, kind: string, id: string, extra: object = {}) => ({ opId: uuidv7(), entity, op: kind, id, ...extra });
export const one = async (c: Client, o: any) => { const r = await c.post('/sync', { ops: [o] }); return r.status === 200 ? r.body.results[0] : r; };

export async function company(app: App, own: pg.Pool, P: Client, maxUsers = 20) {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string;
  const roles = (await c.get('/admin/roles')).body.roles as any[];
  return { t, c, code, role: (n: string) => roles.find((r) => r.name === n).id as string };
}
export type Co = Awaited<ReturnType<typeof company>>;

/** An approved, signed-in member with the named default role (2FA roles enrol automatically). */
export async function member(app: App, own: pg.Pool, co: Co, name: string, role = 'Employee') {
  const email = `${name.toLowerCase().replace(/\W/g, '')}.${uniq('m')}@${co.t.slug}.test`; const k = new Client(app, co.t.slug);
  await k.post('/join/' + co.t.slug, { code: co.code, fullName: name, email, password: PW }, { csrf: false });
  await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
  const id = (await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
  const r = await co.c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: co.role(role) }, { headers: idem() });
  if (r.status !== 200) throw new Error('approve ' + JSON.stringify(r.body));
  await signIn(k, co.t, email, PW, { totp: '' });
  return { k, id, email };
}

/** Client + started project (EGP) created through /sync. */
export async function seedProject(co: Co, currency = 'EGP') {
  const clientId = uuidv7(), projectId = uuidv7();
  const a = await one(co.c, op('client', 'create', clientId, { data: { name: 'Delta Developments' } })); if (a.status !== 'APPLIED') throw new Error(JSON.stringify(a));
  const b = await one(co.c, op('project', 'create', projectId, { data: { clientId, code: 'P-' + uniq('c').slice(-6), name: 'Tower', currency, budgetMinor: 5_000_000 } })); if (b.status !== 'APPLIED') throw new Error(JSON.stringify(b));
  const c = await one(co.c, op('project', 'transition', projectId, { baseVersion: 1, action: 'start' })); if (c.status !== 'APPLIED') throw new Error(JSON.stringify(c));
  return { clientId, projectId };
}

/** Chart of accounts + billing settings (with a tax account at 14%). */
export async function books(co: Co, tax = true) {
  const acct = async (code: string, name: string, type: string) => (await co.c.post('/ledger/accounts', { code, name, type }, { headers: idem() })).body.id as string;
  const ids = { cash: await acct('1000', 'Cash', 'ASSET'), ar: await acct('1100', 'Receivables', 'ASSET'), revenue: await acct('4000', 'Fees', 'REVENUE'), tax: await acct('2200', 'VAT payable', 'LIABILITY') };
  const r = await co.c.put('/billing/settings', { receivableAccountId: ids.ar, revenueAccountId: ids.revenue, cashAccountId: ids.cash, ...(tax ? { taxAccountId: ids.tax } : {}), defaultTaxBp: tax ? 1400 : 0 });
  if (r.status !== 200) throw new Error('settings ' + JSON.stringify(r.body));
  return ids;
}
