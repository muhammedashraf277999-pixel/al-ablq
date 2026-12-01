import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, activate, idem, makePlan, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('accounting period lock', () => {
  it('blocks posting into closed periods, only moves forward, and reopening is owner-only, reasoned and audited', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
    const acct = async (code: string, type: string) => (await c.post('/ledger/accounts', { code, name: 'Acct ' + code, type }, { headers: idem() })).body.id as string;
    const cash = await acct('1000', 'ASSET'), rev = await acct('4000', 'REVENUE');
    const entry = (postedOn: string) => ({ postedOn, memo: 'Fees ' + postedOn, currency: 'EGP', lines: [{ accountId: cash, debitMinor: 1000 }, { accountId: rev, creditMinor: 1000 }] });
    expect((await c.post('/ledger/entries', entry('2026-09-15'), { headers: idem() })).status).toBe(201);
    expect((await c.post('/ledger/period/close', { through: '2099-01-01' })).status).toBe(400); // not the future
    expect((await c.post('/ledger/period/close', { through: '2026-09-30' })).body.lockedThrough).toBe('2026-09-30');
    expect((await c.post('/ledger/entries', entry('2026-09-30'), { headers: idem() })).body.error.code).toBe('PERIOD_CLOSED');
    expect((await c.post('/ledger/entries', entry('2026-10-01'), { headers: idem() })).status).toBe(201);
    expect((await c.post('/ledger/period/close', { through: '2026-09-01' })).status).toBe(409); // never backwards via close
    expect((await c.post('/ledger/period/reopen', { through: null, reason: 'x' })).status).toBe(400); // a reason is mandatory
    expect((await c.post('/ledger/period/reopen', { through: null, reason: 'Auditor correction' })).body.lockedThrough).toBeNull();
    expect((await c.post('/ledger/entries', entry('2026-09-20'), { headers: idem() })).status).toBe(201);
    const log = (await c.get('/admin/audit')).body;
    expect(JSON.stringify(log)).toContain('ledger.period_reopened');
  });
  it('needs a signed-in owner', async () => {
    expect((await new Client(app, 'nobody').post('/ledger/period/close', { through: '2026-01-01' }, { csrf: false })).status).toBe(401);
  });
});
