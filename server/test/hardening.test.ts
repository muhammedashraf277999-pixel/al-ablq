import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App;
beforeAll(async () => { app = await start(); });
afterAll(async () => { await app.close(); });

describe('http hardening', () => {
  it('sends security headers and never caches API responses', async () => {
    const r = await new Client(app).get('/public/config');
    expect(r.headers['strict-transport-security']).toMatch(/max-age=63072000.*includeSubDomains.*preload/);
    expect(r.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(r.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-powered-by']).toBeUndefined();
  });
  it('CORS answers only allowed origins', async () => {
    const ok = await app.fastify.inject({ method: 'OPTIONS', url: '/auth/login', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' } });
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const no = await app.fastify.inject({ method: 'OPTIONS', url: '/auth/login', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(no.headers['access-control-allow-origin']).toBeUndefined();
  });
  it('errors never leak stack traces, SQL or internals', async () => {
    const c = new Client(app);
    for (const [m, u, b] of [['GET', '/nope', undefined], ['POST', '/auth/login', '{bad json'], ['POST', '/auth/login', { email: 1 }], ['GET', '/admin/users', undefined]] as const) {
      const r = await c.req(m, u, { body: b as any, headers: typeof b === 'string' ? { 'content-type': 'application/json' } : {}, csrf: false });
      const text = JSON.stringify(r.body);
      expect(text, u).not.toMatch(/at .*\.(ts|js):\d+|node_modules|select |insert |SQLSTATE|postgres/i);
      expect(r.status).toBeGreaterThanOrEqual(400); expect(r.status).toBeLessThan(500);
    }
  });
  it('oversized bodies are refused', async () => {
    const r = await app.fastify.inject({ method: 'POST', url: '/auth/login', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ email: 'a'.repeat(2_000_000) }) });
    expect(r.statusCode).toBe(413);
  });
  it('login attempts are rate limited per IP', async () => {
    const small = await (await import('../src/app.js')).buildApp({ ...(await import('./helpers.js')).cfg, AUTH_RATE_MAX: 3, LOGIN_RATE_MAX: 3 });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await small.fastify.inject({ method: 'POST', url: '/auth/login', remoteAddress: '203.0.113.9',
        payload: { tenant: 'nope', email: 'a@b.test', password: 'x' } })).statusCode);
      expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(3);
    } finally { await small.close(); }
  });
  it('public plans never expose internals', async () => {
    const r = await new Client(app).get('/public/plans');
    expect(JSON.stringify(r.body)).not.toMatch(/created_by|wrapped_dek|"id":/);
  });
});
