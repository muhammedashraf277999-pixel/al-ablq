import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { cfg, Client, PW, uniq } from './helpers.js';
import { buildApp, type App } from '../src/app.js';

let app: App;
beforeAll(async () => { app = await buildApp({ ...cfg, BOT_PROTECTION: true, BOT_POW_BITS: 10, BOT_RISK_FAILURES: 3 }); await app.deps.redis.flushdb(); });
afterAll(async () => { await app.close(); });

const lz = (h: Buffer) => { let n = 0; for (const b of h) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; };
async function proof(c: Client) {
  const ch = (await c.get('/public/challenge')).body; let n = 0;
  while (lz(createHash('sha256').update(`${ch.token}:${n}`).digest()) < ch.bits) n++;
  return { 'x-challenge': `${ch.token}:${n}`, token: ch.token, n };
}
const reg = (c: Client, h?: Record<string, string>) => { const slug = uniq('bt'); return c.post('/public/tenants', { companyName: 'Bot Co ' + slug, slug, ownerName: 'Olivia Owner', ownerEmail: `o@${slug}.test`, password: PW }, { headers: h }); };

describe('bot protection', () => {
  it('sign-up needs a solved, unused, untampered puzzle', async () => {
    const c = new Client(app);
    expect((await reg(new Client(app))).status).toBe(428);
    expect((await reg(new Client(app), { 'x-challenge': 'a.b.10.c:1' })).status).toBe(428);
    const p = await proof(c);
    expect((await reg(new Client(app), { 'x-challenge': p['x-challenge'] })).status).toBe(201);
    expect((await reg(new Client(app), { 'x-challenge': p['x-challenge'] })).status).toBe(428);                         // replay
    const q = await proof(c); const parts = q.token.split('.'); parts[2] = '8';                              // lower the difficulty -> signature no longer matches
    expect((await reg(new Client(app), { 'x-challenge': `${parts.join('.')}:${q.n}` })).status).toBe(428);
    let wrong = 0; const r = (await c.get('/public/challenge')).body; while (lz(createHash('sha256').update(`${r.token}:${wrong}`).digest()) >= r.bits) wrong++;
    expect((await reg(new Client(app), { 'x-challenge': `${r.token}:${wrong}` })).status).toBe(428);                      // not a solution
  });
  it('recovery e-mails need a puzzle and are limited per person, not only per address', async () => {
    const c = new Client(app); const email = `v@${uniq('x')}.test`;
    expect((await c.post('/auth/forgot-password', { email })).status).toBe(428);
    for (let i = 0; i < 5; i++) expect((await c.post('/auth/forgot-password', { email }, { headers: { 'x-challenge': (await proof(c))['x-challenge'] } })).status).toBe(202);
    const other = new Client(app);                                                                           // a different address, the same person
    expect((await other.post('/auth/forgot-password', { email }, { headers: { 'x-challenge': (await proof(other))['x-challenge'] } })).status).toBe(429);
  });
  it('sign-in is limited per person and asks for the puzzle after repeated failures from one address', async () => {
    const c = new Client(app); const email = `s@${uniq('y')}.test`; const body = { tenant: 'nobody', email, password: 'wrong-Passw0rd!' };
    for (let i = 0; i < 3; i++) expect((await c.post('/auth/login', body)).status).toBe(401);
    // the counter that triggers the puzzle is the address-level failure counter; unknown company answers 401 without counting, so count one directly
    await app.deps.redis.set(`lf:i:${c.ip}`, '3', 'EX', 60);
    expect((await c.post('/auth/login', body)).status).toBe(428);
    expect((await c.post('/auth/login', body, { headers: { 'x-challenge': (await proof(c))['x-challenge'] } })).status).toBe(401);
    await app.deps.redis.del(`lf:i:${c.ip}`);
    const spray = new Client(app); let last = 0; for (let i = 0; i < 25; i++) last = (await new Client(app).post('/auth/login', { ...body, email: 'one@victim.test' })).status;
    expect(last).toBe(429); expect(spray).toBeTruthy();
  });
});
