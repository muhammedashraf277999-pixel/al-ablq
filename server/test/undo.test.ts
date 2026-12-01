import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { execSync } from 'node:child_process';
import { Client, activate, makePlan, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const op = (entity: string, kind: string, id: string, extra: object = {}) => ({ opId: uuidv7(), entity, op: kind, id, ...extra });
const one = async (c: Client, o: any) => (await c.post('/sync', { ops: [o] })).body.results[0];

describe('undo', () => {
  it('restores a deleted record once, only with the current version, and withdraws submitted work', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
    const cid = uuidv7(), pid = uuidv7(), tid = uuidv7(); const today = new Date().toISOString().slice(0, 10);
    await one(c, op('client', 'create', cid, { data: { name: 'Delta Developments' } }));
    await one(c, op('project', 'create', pid, { data: { clientId: cid, code: 'UN-01', name: 'Tower', currency: 'EGP', budgetMinor: 1000 } }));
    await one(c, op('project', 'transition', pid, { baseVersion: 1, action: 'start' }));
    await one(c, op('time_entry', 'create', tid, { data: { projectId: pid, workDate: today, minutes: 90 } }));
    const del = await one(c, op('time_entry', 'delete', tid, { baseVersion: 1 })); expect(del.status).toBe('APPLIED');
    expect((await one(c, op('time_entry', 'restore', tid, { baseVersion: 1 }))).status).toBe('CONFLICT'); // stale version
    const back = await one(c, op('time_entry', 'restore', tid, { baseVersion: del.record.version })); expect(back.status).toBe('APPLIED'); expect(back.record.deletedAt ?? null).toBeNull();
    expect((await one(c, op('time_entry', 'restore', tid, { baseVersion: back.record.version }))).error.code).toBe('NOT_DELETED');
    const sub = await one(c, op('time_entry', 'transition', tid, { baseVersion: back.record.version, action: 'submit' })); expect(sub.record.status).toBe('SUBMITTED');
    const wd = await one(c, op('time_entry', 'transition', tid, { baseVersion: sub.record.version, action: 'withdraw' })); expect(wd.record.status).toBe('DRAFT');
    expect((await one(c, op('time_entry', 'transition', tid, { baseVersion: wd.record.version, action: 'withdraw' }))).error.code).toBe('INVALID_TRANSITION');
  });
  it('does not resurrect old tombstones', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P)).id);
    const cid = uuidv7(); await one(c, op('client', 'create', cid, { data: { name: 'Old Client' } }));
    await one(c, op('client', 'delete', cid, { baseVersion: 1 }));
    execSync(`su postgres -c "psql -q -d folio_test -c \\"update clients set deleted_at = now() - interval '2 hours' where id = '${cid}'\\""`);
    const cur = (await c.get('/sync/changes')).body.changes.clients.find((x: any) => x.id === cid);
    expect((await one(c, op('client', 'restore', cid, { baseVersion: cur.version }))).error.code).toBe('UNDO_WINDOW_PASSED');
  });
});
