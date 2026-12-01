import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generate } from 'otplib';
import { Client, PW, activate, cfg, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, start } from './helpers.js';
import { buildApp } from '../src/app.js';
import { inflight } from '../src/admission.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const withApp = async (over: object, fn: (a: App) => Promise<void>) => { const a = await buildApp({ ...cfg, ...over } as any); try { await fn(a); } finally { await a.close(); } };

describe('speed and overload', () => {
  it('re-reads a user\'s sign-in state at most every GUARD_CACHE_MS, and only then', async () => {
    const { t } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    let queries = 0; const orig = (pg.Client.prototype as any).query; (pg.Client.prototype as any).query = function (...a: any[]) { queries++; return orig.apply(this, a); };
    try {
      await withApp({ GUARD_CACHE_MS: 400 }, async (a2) => {
        const c = new Client(a2, t.slug); await resetAuthState(a2, t.id, t.ownerEmail);
        expect((await c.post('/auth/login', { tenant: t.slug, email: t.ownerEmail, password: PW, totp: await generate({ secret: t.totp }) }, { csrf: false })).status).toBe(200);
        const count = async () => { queries = 0; expect((await c.get('/tasks')).status).toBe(200); return queries; };
        const first = await count(); const second = await count();
        expect(second).toBeLessThan(first - 3);                       // the guard's own transaction is skipped
        await new Promise((r) => setTimeout(r, 500)); expect(await count()).toBeGreaterThan(second + 3); // after the TTL it is read again
      });
    } finally { (pg.Client.prototype as any).query = orig; }
  });

  it('never serves stale access state after the user\'s own change or a platform change, even with a long cache', async () => {
    await withApp({ GUARD_CACHE_MS: 60_000 }, async (a2) => {
      const { t, c } = await newTenant(a2, own);                      // enrols 2FA with requests in between: each must see the new state at once
      expect((await c.get('/auth/me')).status).toBe(200);
      expect((await c.get('/tasks')).status).toBe(402);                 // no licence yet: locked
      await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);   // a platform change, made through another server instance
      expect((await c.get('/tasks')).status).toBe(200);                 // visible immediately, not after the cache expires
    });
  });

  it('answers 503 + Retry-After past MAX_INFLIGHT, keeps the health check up, and recovers', async () => {
    await withApp({ MAX_INFLIGHT: 1 }, async (a) => {
      const rs = await Promise.all(Array.from({ length: 30 }, () => a.fastify.inject({ method: 'GET', url: '/public/plans' })));
      const busy = rs.filter((r) => r.statusCode === 503); expect(busy.length).toBeGreaterThan(0); expect(rs.some((r) => r.statusCode === 200)).toBe(true);
      expect(busy[0].headers['retry-after']).toBe('1'); expect(JSON.parse(busy[0].body).error.code).toBe('SERVER_BUSY');
      expect((await a.fastify.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect(inflight()).toBe(0); expect((await a.fastify.inject({ method: 'GET', url: '/public/plans' })).statusCode).toBe(200);
    });
  });

  it('one company cannot take more than TENANT_MAX_INFLIGHT, and others are not affected', async () => {
    await withApp({ TENANT_MAX_INFLIGHT: 1 }, async (a) => {
      const mk = async () => { const x = await newTenant(a, own); await activate(P, x.t.id, (await makePlan(P, { maxUsers: 5 })).id); return x; };
      const A = await mk(), B = await mk();
      const rsA = await Promise.all(Array.from({ length: 30 }, () => A.c.get('/tasks'))); const codes = rsA.map((r) => r.status);
      expect(codes.filter((x) => x === 429).length).toBeGreaterThan(0); expect(codes.some((x) => x === 200)).toBe(true); expect(rsA.find((r) => r.status === 429)!.body.error.code).toBe('TENANT_BUSY');
      expect((await B.c.get('/tasks')).status).toBe(200);              // the other company still gets through while A is hammering
      expect((await A.c.get('/tasks')).status).toBe(200);              // and A recovers when the burst is over
    });
  });
});
