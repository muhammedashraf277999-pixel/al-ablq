import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { cfg, Client, activate, makePlatformAdmin, newTenant, owner, uniq } from './helpers.js';
import { buildApp, type App } from '../src/app.js';
import { forgetStorageLimits } from '../src/routes/documents.js';

const SECRET = 's'.repeat(40);
// Stand-in for storage-service: verifies the HMAC exactly like the Python side and remembers what it was asked.
const calls: { path: string; body: any }[] = []; const present = new Map<string, number>(); let badSig = 0;
const stub = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
    const want = createHmac('sha256', SECRET).update(String(req.headers['x-timestamp']) + '.' + raw).digest();
    const got = Buffer.from(String(req.headers['x-signature']), 'hex');
    if (got.length !== want.length || !timingSafeEqual(got, want)) { badSig++; res.writeHead(401).end(); return; }
    const b = JSON.parse(raw); calls.push({ path: req.url!, body: b }); const key = `${b.companyId}/${b.fileId}`;
    const out = req.url === '/v1/upload-url' ? { url: `https://bucket.test/companies/${key}?sig=u`, method: 'PUT', headers: { 'Content-Type': b.contentType, 'Content-Length': String(b.size) }, expiresIn: 300 }
      : req.url === '/v1/download-url' ? { url: `https://bucket.test/companies/${key}?sig=d`, method: 'GET', headers: {}, expiresIn: 120 }
      : req.url === '/v1/head' ? (present.has(key) ? { exists: true, size: present.get(key) } : { exists: false })
      : req.url === '/v1/delete' ? (present.delete(key), { ok: true }) : null;
    res.writeHead(out ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(out ?? {}));
  });
});

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => {
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(stub.address() as any).port}`;
  app = await buildApp({ ...cfg, STORAGE_SERVICE_URL: url, STORAGE_SERVICE_SECRET: SECRET, STORAGE_PUBLIC_ORIGIN: 'https://bucket.test' });
  await app.deps.redis.flushdb(); own = owner(); P = (await makePlatformAdmin(app, own)).c;
});
afterAll(async () => { await app.close(); await own.end(); stub.close(); });

async function company(features: object = { dashboard: true }, maxStorage?: number) {
  const { t, c } = await newTenant(app, own);
  const plan = await P.post('/platform/plans', { code: 'd-' + uniq('p'), name: 'Pro', currency: 'EGP', prices: { m3: 1, m6: 2, m12: 3 }, maxUsers: 5, features });
  await activate(P, t.id, plan.body.id);
  return { t, c };
}

describe('documents in S3/R2 (presigned, private, per-company)', () => {
  it('uploads straight to the bucket: link is for this company only, row becomes READY only after the object is there', async () => {
    const { t, c } = await company();
    expect((await c.get('/documents/config')).body.direct).toBe(true);
    const p = await c.post('/documents/presign', { name: 'plan.pdf', size: 1234, mime: 'application/pdf' });
    expect(p.status).toBe(201); expect(p.body.method).toBe('PUT'); expect(p.body.url).toContain(`/companies/${t.id}/${p.body.id}`);
    expect(calls.at(-1)!.body.companyId).toBe(t.id);                        // company comes from the session
    expect((await c.get('/documents')).body.documents.length).toBe(0);      // not visible while uploading
    expect((await c.post(`/documents/${p.body.id}/complete`)).status).toBe(409);   // nothing in the bucket yet
    present.set(`${t.id}/${p.body.id}`, 999);
    expect((await c.post(`/documents/${p.body.id}/complete`)).status).toBe(409);   // wrong size
    present.set(`${t.id}/${p.body.id}`, 1234);
    expect((await c.post(`/documents/${p.body.id}/complete`)).status).toBe(200);
    const l = await c.get('/documents'); expect(l.body.documents.map((x: any) => x.name)).toEqual(['plan.pdf']);
    expect(badSig).toBe(0);
  });
  it('download is a short redirect for the owner company; another company gets 404 and never reaches the signer', async () => {
    const a = await company(), b = await company();
    const p = await a.c.post('/documents/presign', { name: 'x.bin', size: 10 }); present.set(`${a.t.id}/${p.body.id}`, 10); await a.c.post(`/documents/${p.body.id}/complete`);
    const dl = await a.c.get(`/documents/${p.body.id}/download`);
    expect(dl.status).toBe(302); expect(dl.headers.location).toBe(`https://bucket.test/companies/${a.t.id}/${p.body.id}?sig=d`); expect(String(dl.headers['cache-control'])).toContain('no-store');
    const n = calls.length;
    expect((await b.c.get(`/documents/${p.body.id}/download`)).status).toBe(404);
    expect((await b.c.post(`/documents/${p.body.id}/complete`)).status).toBe(404);
    expect((await b.c.del(`/documents/${p.body.id}`)).status).toBe(404);
    expect(calls.length).toBe(n);
  });
  it('client cannot choose the company or the key; bad input is rejected', async () => {
    const { t, c } = await company();
    expect((await c.post('/documents/presign', { name: 'a', size: 5, companyId: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
    expect((await c.post('/documents/presign', { name: 'a', size: 5, key: '../x' })).status).toBe(400);
    expect((await c.post('/documents/presign', { name: 'a', size: 0 })).status).toBe(400);
    expect((await c.post('/documents/presign', { name: 'a', size: 5, projectId: '00000000-0000-4000-8000-000000000001' })).status).toBe(400);
    expect(t.id).toBeTruthy();
  });
  it('quota counts files still uploading, and delete removes the object', async () => {
    const { t, c } = await company({ dashboard: true, storageGb: 0.000001 });   // ≈ 1 KiB
    const a = await c.post('/documents/presign', { name: 'a', size: 700 }); expect(a.status).toBe(201);
    expect((await c.post('/documents/presign', { name: 'b', size: 700 })).status).toBe(413);
    present.set(`${t.id}/${a.body.id}`, 700); await c.post(`/documents/${a.body.id}/complete`);
    expect((await c.del(`/documents/${a.body.id}`)).status).toBe(200);
    expect(present.has(`${t.id}/${a.body.id}`)).toBe(false); expect(calls.at(-1)!.path).toBe('/v1/delete');
  });
  it('single-file limit, Studio override that can exceed the plan, and no race between simultaneous uploads', async () => {
    const { t, c } = await company({ dashboard: true, storageGb: 0.000001, maxFileMb: 1 });          // plan: ≈1 KiB total, 1 MB per file
    expect((await c.post('/documents/presign', { name: 'big', size: 2 * 1024 * 1024 })).status).toBe(413);
    const parallel = await Promise.all(Array.from({ length: 6 }, (_, i) => c.post('/documents/presign', { name: 'p' + i, size: 700 })));
    expect(parallel.filter((r) => r.status === 201).length).toBe(1);                                  // exactly one fits
    expect((await P.put(`/platform/tenants/${t.id}/quotas`, { maxStorageMb: 50, maxEmailsMonth: null, maxFileMb: 20 })).status).toBe(200); forgetStorageLimits();
    expect((await c.post('/documents/presign', { name: 'big', size: 5 * 1024 * 1024 })).status).toBe(201);   // the company's own limit is higher than the plan's
    expect((await c.post('/documents/presign', { name: 'huge', size: 30 * 1024 * 1024 })).status).toBe(413);
  });
  it('usage endpoint: percent and limits for the owner', async () => {
    const { t, c } = await company({ dashboard: true, storageGb: 0.000001 });
    const p = await c.post('/documents/presign', { name: 'a', size: 500 }); present.set(`${t.id}/${p.body.id}`, 500); await c.post(`/documents/${p.body.id}/complete`);
    const u = (await c.get('/documents/usage')).body; expect(u.usedBytes).toBe(500); expect(u.percent).toBeGreaterThan(40); expect(u.limitBytes).toBeGreaterThan(1000); expect(u.maxFileBytes).toBeGreaterThan(0);
  });
  it('the page may talk to the bucket origin and nothing else new', async () => {
    const web = await buildApp({ ...cfg, API_PREFIX: '/api', WEB_DIST: new URL('../../web/dist', import.meta.url).pathname, STORAGE_SERVICE_URL: 'http://127.0.0.1:9', STORAGE_SERVICE_SECRET: SECRET, STORAGE_PUBLIC_ORIGIN: 'https://bucket.test/some/path' });
    try { expect(String((await web.fastify.inject({ method: 'GET', url: '/' })).headers['content-security-policy'])).toContain("connect-src 'self' https://bucket.test;"); } finally { await web.close(); }
  });
});
