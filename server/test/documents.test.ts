import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Client, activate, cfg, makePlatformAdmin, newTenant, owner, start, uniq } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

async function company(features: object = { dashboard: true }) {
  const { t, c } = await newTenant(app, own);
  const plan = await P.post('/platform/plans', { code: 'd-' + uniq('p'), name: 'Pro', currency: 'EGP', prices: { m3: 1, m6: 2, m12: 3 }, maxUsers: 5, features });
  await activate(P, t.id, plan.body.id);
  return { t, c };
}
const up = (c: Client, name: string, body: Buffer, extra = '') => c.req('POST', `/documents?name=${encodeURIComponent(name)}${extra}`, { body: body as any, headers: { 'content-type': 'application/octet-stream' } });
const filesOf = (tid: string) => { const out: string[] = []; const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(join(d, e.name)) : out.push(join(d, e.name)); }; if (existsSync(join(cfg.STORAGE_DIR, tid))) walk(join(cfg.STORAGE_DIR, tid)); return out; };

describe('documents', () => {
  it('stores big files encrypted (no 1 MiB body cap) and returns them byte for byte', async () => {
    const { t, c } = await company();
    const data = Buffer.concat([Buffer.from('TOP-SECRET-MARKER '), randomBytes(3_500_000)]);
    const r = await up(c, 'Contract: final?.pdf', data); expect(r.status).toBe(201); expect(r.body.sizeBytes).toBe(data.length);
    const file = filesOf(t.id)[0]; expect(readFileSync(file).includes(Buffer.from('TOP-SECRET-MARKER'))).toBe(false);
    const dl = await c.get(`/documents/${r.body.id}/download`);
    expect(dl.status).toBe(200); expect(Buffer.compare(dl.raw.rawPayload, data)).toBe(0);
    expect(dl.headers['content-type']).toBe('application/octet-stream'); expect(String(dl.headers['content-disposition'])).toContain('attachment');
    expect(String(dl.headers['content-disposition'])).not.toContain(':'); // name sanitised
    const empty = await up(c, 'empty.txt', Buffer.alloc(0)); expect(empty.status).toBe(201);
    expect((await c.get(`/documents/${empty.body.id}/download`)).raw.rawPayload.length).toBe(0);
  });
  it('a modified file is never delivered as if it were genuine', async () => {
    const { t, c } = await company();
    const r = await up(c, 'a.bin', randomBytes(2_200_000));
    const file = filesOf(t.id)[0]; const b = readFileSync(file); b[1_100_000] ^= 1; writeFileSync(file, b);
    const broken = async () => { try { const x = await c.get(`/documents/${r.body.id}/download`); return x.status !== 200 || x.raw.rawPayload.length < 2_200_000; } catch { return true; } }; // the response is torn down mid-stream
    expect(await broken()).toBe(true);
    writeFileSync(file, b.subarray(0, b.length - 20)); expect(await broken()).toBe(true); // truncation
  });
  it('a limit set by the platform owner for one company applies on top of the plan', async () => {
    const { t, c } = await company({ storageGb: 5 }); const { sql } = await import('kysely'); const { forgetStorageLimits } = await import('../src/routes/documents.js');
    expect((await up(c, 'ok', randomBytes(10))).status).toBe(201);
    await sql`insert into tenant_quotas (company_id, max_storage_mb) values (${t.id}, 1) on conflict (company_id) do update set max_storage_mb = 1`.execute(app.deps.db.platform); forgetStorageLimits();
    expect((await up(c, 'big', randomBytes(1_200_000))).body.error.code).toBe('QUOTA_EXCEEDED');
    expect((await c.get('/documents')).body.quotaBytes).toBe(1024 * 1024);
  });
  it('is limited by the plan quota only, per company', async () => {
    const { c } = await company({ storageGb: 0.000002 }); // ~2 KB
    expect((await up(c, 'small', randomBytes(1000))).status).toBe(201);
    expect((await up(c, 'big', randomBytes(50_000))).body.error.code).toBe('QUOTA_EXCEEDED');
    expect((await up(c, 'again', randomBytes(10))).status).toBe(201);
    expect((await c.get('/documents')).body.documents.map((x: any) => x.name)).not.toContain('big');
  });
  it('another company cannot read or delete it; people without the permission cannot upload', async () => {
    const a = await company(); const b = await company();
    const r = await up(a.c, 'x.bin', randomBytes(100));
    expect((await b.c.get(`/documents/${r.body.id}/download`)).status).toBe(404);
    expect((await b.c.del(`/documents/${r.body.id}`)).status).toBe(404);
    expect((await new Client(app, a.t.slug).req('POST', '/documents?name=x', { body: Buffer.from('x') as any, headers: { 'content-type': 'application/octet-stream' } })).status).toBe(401);
    expect((await a.c.post('/documents?name=x', { not: 'a stream' })).status).toBe(415);
    expect((await up(a.c, 'y.bin', Buffer.from('y'), '&projectId=00000000-0000-7000-8000-000000000009')).body.error.code).toBe('UNKNOWN_PROJECT_OR_CLIENT');
  });
  it('deleting destroys the stored bytes', async () => {
    const { t, c } = await company(); const r = await up(c, 'gone.bin', randomBytes(500));
    expect(filesOf(t.id)).toHaveLength(1); expect((await c.del(`/documents/${r.body.id}`)).status).toBe(200);
    expect(filesOf(t.id)).toHaveLength(0); expect((await c.get(`/documents/${r.body.id}/download`)).status).toBe(404);
  });
});
