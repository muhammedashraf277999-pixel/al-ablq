import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, activate, makePlan, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import { totals } from '../src/routes/quotes.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('quote arithmetic', () => { it('rounds each line and the tax to whole minor units', () => { expect(totals([{ qty: 2.5, unitMinor: 10_001 }, { qty: 1, unitMinor: 333 }], 1400)).toEqual({ subtotal: 25_336, tax: 3_547, total: 28_883 }); }); });

describe('quotes', () => {
  it('numbers quotes, computes totals on the server, locks sent quotes, and turns an accepted one into a started project', async () => {
    const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    const clientId = uuidv7(); await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: clientId, data: { name: 'Quote Client' } }] });
    const mk = (extra: object = {}) => c.post('/quotes', { clientId, currency: 'EGP', taxBp: 1400, lines: [{ description: 'Concept design', qty: 1, unitMinor: 1_000_000 }, { description: 'Site visits', qty: 4, unitMinor: 50_000 }], ...extra });
    const a = await mk(); expect(a.status).toBe(201); expect(a.body.number).toMatch(/^Q-\d{4}-0001$/); expect(a.body.totalMinor).toBe(1_368_000);
    expect((await mk()).body.number).toMatch(/-0002$/);
    expect((await mk({ clientId: uuidv7() })).body.error.code).toBe('CLIENT_NOT_FOUND'); expect((await mk({ lines: [] })).status).toBe(400); expect((await mk({ taxBp: 20000 })).status).toBe(400);
    expect((await c.patch(`/quotes/${a.body.id}`, { lines: [{ description: 'Only one', qty: 2, unitMinor: 100_000 }] })).body.totalMinor).toBe(228_000);
    expect((await c.post(`/quotes/${a.body.id}/status`, { status: 'ACCEPTED' })).body.error.code).toBe('BAD_TRANSITION'); // must be sent first
    expect((await c.post(`/quotes/${a.body.id}/status`, { status: 'SENT' })).status).toBe(200);
    expect((await c.patch(`/quotes/${a.body.id}`, { notes: 'x' })).body.error.code).toBe('QUOTE_LOCKED'); expect((await c.del(`/quotes/${a.body.id}`)).status).toBe(409);
    expect((await c.post(`/quotes/${a.body.id}/convert`, { code: 'Q-PRJ' })).body.error.code).toBe('NOT_ACCEPTED');
    await c.post(`/quotes/${a.body.id}/status`, { status: 'ACCEPTED' });
    const cv = await c.post(`/quotes/${a.body.id}/convert`, { code: 'QPRJ-1' }); expect(cv.status).toBe(200);
    const proj = (await c.get('/sync/changes')).body.changes.projects.find((p: any) => p.id === cv.body.projectId); expect(proj).toMatchObject({ code: 'QPRJ-1', contractMinor: 200_000, status: 'ACTIVE' });
    expect((await c.post(`/quotes/${a.body.id}/convert`, { code: 'QPRJ-2' })).body.error.code).toBe('ALREADY_CONVERTED');
    expect((await c.get('/quotes')).body.quotes).toHaveLength(2); expect((await c.get(`/quotes/${a.body.id}`)).body.projectId).toBe(cv.body.projectId);
    expect((await c.patch('/settings/profile', { settings: { contractTemplate: 'Agreement with {{client}} for {{total}}' } })).status).toBe(200); expect((await c.get('/settings/profile')).body.settings.contractTemplate).toContain('{{client}}');
    expect((await c.patch('/settings/profile', { settings: { contractTemplate: 'x'.repeat(8001) } })).status).toBe(400);
    expect((await new Client(app, t.slug).get('/quotes')).status).toBe(401);
  });
});
