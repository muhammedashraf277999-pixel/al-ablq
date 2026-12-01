import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generateKeyPairSync, createHash, type KeyObject } from 'node:crypto';
import { Client, PW, activate, idem, newTenant, owner, start, uniq, makePlatformAdmin } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import { publicKeyB64u, signRequest } from '../src/nodes.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

async function company(features: object = { masterNode: true, masterNodes: 1 }) {
  const { t, c } = await newTenant(app, own);
  const plan = await P.post('/platform/plans', { code: 'n-' + uniq('p'), name: 'Pro', currency: 'EGP', prices: { m3: 1, m6: 2, m12: 3 }, maxUsers: 20, features });
  await activate(P, t.id, plan.body.id);
  return { t, c };
}
type Co = Awaited<ReturnType<typeof company>>;
const fp = () => createHash('sha256').update(uniq('fp')).digest('hex');

class Node {
  priv: KeyObject; pub: string; id = ''; grantKey: any;
  constructor(public co: Co, public fingerprint = fp()) { const k = generateKeyPairSync('ed25519'); this.priv = k.privateKey; this.pub = publicKeyB64u(k.privateKey); }
  async enroll(code?: string) {
    code ??= (await this.co.c.post('/admin/nodes/enrollment-codes')).body.code;
    const r = await new Client(app).post('/node/enroll', { code, name: 'HQ server', fingerprint: this.fingerprint, publicKey: this.pub }, { csrf: false });
    if (r.status === 201) { this.id = r.body.nodeId; this.grantKey = r.body.grantPublicKey; }
    return r;
  }
  async approve() { return this.co.c.post(`/admin/nodes/${this.id}/approve`); }
  call(method: string, url: string, body?: unknown, h: Record<string, string> = {}) {
    const hdr = { ...signRequest(this.priv, this.id, { method, url, body }), ...h };
    return new Client(app).req(method, url, { body, headers: hdr, csrf: false, tenant: null });
  }
}
const ready = async (co?: Co) => { co ??= await company(); const n = new Node(co); await n.enroll(); expect((await n.approve()).status).toBe(200); return { co, n }; };

describe('enrolment and approval', () => {
  it('needs the plan feature, an owner, and a code that works once', async () => {
    const off = await company({});
    expect((await off.c.post('/admin/nodes/enrollment-codes')).status).toBe(402);
    const co = await company(); const n = new Node(co);
    const code = (await co.c.post('/admin/nodes/enrollment-codes')).body.code;
    expect((await n.enroll(code)).status).toBe(201);
    expect((await new Node(co).enroll(code)).status).toBe(400); // single use
    expect((await new Node(co).enroll('x'.repeat(43))).status).toBe(400);
    expect((await new Client(app, co.t.slug).post('/admin/nodes/enrollment-codes', {}, { csrf: false })).status).toBe(401);
  });
  it('a pending node syncs nothing until the owner approves, and a revoked one is cut off', async () => {
    const co = await company(); const n = new Node(co); await n.enroll();
    expect((await n.call('GET', '/node/status')).body.status).toBe('PENDING');
    expect((await n.call('GET', '/node/changes')).status).toBe(403);
    expect((await n.approve()).status).toBe(200);
    expect((await n.call('GET', '/node/changes')).status).toBe(200);
    expect((await co.c.post(`/admin/nodes/${n.id}/revoke`)).status).toBe(200);
    expect((await n.call('GET', '/node/changes')).status).toBe(403);
  });
  it('respects the plan\'s node limit', async () => {
    const co = await company(); const a = new Node(co), b = new Node(co); await a.enroll(); await b.enroll();
    expect((await a.approve()).status).toBe(200);
    expect((await b.approve()).status).toBe(409);
  });
  it('the same machine cannot be enrolled twice', async () => {
    const co = await company(); const a = new Node(co); await a.enroll();
    expect((await new Node(co, a.fingerprint).enroll()).status).toBe(409);
  });
});

describe('signed requests', () => {
  it('rejects replays, tampered bodies, stale timestamps, wrong keys and unknown nodes', async () => {
    const { n } = await ready();
    const hdr = signRequest(n.priv, n.id, { method: 'GET', url: '/node/status' });
    const send = (h: any) => new Client(app).req('GET', '/node/status', { headers: h, csrf: false, tenant: null });
    expect((await send(hdr)).status).toBe(200);
    expect((await send(hdr)).status).toBe(401); // replay
    const body = { ops: [] };
    const h2 = signRequest(n.priv, n.id, { method: 'POST', url: '/node/sync', body });
    expect((await new Client(app).req('POST', '/node/sync', { body: { ops: [{ op: {}, grant: 'x' }] }, headers: h2, csrf: false, tenant: null })).status).toBe(401); // tampered
    const h3 = { ...signRequest(n.priv, n.id, { method: 'GET', url: '/node/status' }), 'x-node-ts': String(Date.now() - 600_000) };
    expect((await send(h3)).status).toBe(401);
    const other = generateKeyPairSync('ed25519').privateKey;
    expect((await send(signRequest(other, n.id, { method: 'GET', url: '/node/status' }))).status).toBe(401);
    expect((await send(signRequest(n.priv, uuidv7(), { method: 'GET', url: '/node/status' }))).status).toBe(401);
  });
  it('a node of one company cannot read another company\'s data', async () => {
    const a = await ready(); const b = await ready();
    const mk = (co: Co) => co.c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: 'Secret ' + co.t.slug } }] });
    await mk(a.co); await mk(b.co);
    const names = (await a.n.call('GET', '/node/changes')).body.changes.clients.map((x: any) => x.name).join();
    expect(names).toContain(a.co.t.slug); expect(names).not.toContain(b.co.t.slug);
  });
});

describe('LAN grants and push', () => {
  const clientOp = (name = 'Lan Client') => ({ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name } });
  it('applies grant-carrying ops exactly once, with the user\'s permissions', async () => {
    const { co, n } = await ready();
    const g = await co.c.post('/auth/lan-grant', { nodeId: n.id }); expect(g.status).toBe(200);
    const o = clientOp();
    const body = { ops: [{ op: o, grant: g.body.grant }] };
    const r1 = await n.call('POST', '/node/sync', body); expect(r1.body.results[0].status).toBe('APPLIED');
    const r2 = await n.call('POST', '/node/sync', body); expect(r2.body.results[0].status).not.toBe('REJECTED');
    const list = (await co.c.get('/sync/changes')).body.changes.clients.filter((x: any) => x.id === o.id);
    expect(list).toHaveLength(1);
  });
  it('rejects forged, foreign-node and wrong-company grants', async () => {
    const { co, n } = await ready(); const other = await ready();
    const push = async (grant: string) => (await n.call('POST', '/node/sync', { ops: [{ op: clientOp(), grant }] })).body.results[0];
    expect((await push('not.a.jwt')).error.code).toBe('GRANT_INVALID');
    const foreign = (await other.co.c.post('/auth/lan-grant', { nodeId: other.n.id })).body.grant;
    expect((await push(foreign)).error.code).toBe('GRANT_INVALID');
    expect((await co.c.post('/auth/lan-grant', { nodeId: other.n.id })).status).toBe(404);
  });
  it('a grant dies when the user is signed out everywhere', async () => {
    const { co, n } = await ready();
    const g = (await co.c.post('/auth/lan-grant', { nodeId: n.id })).body.grant;
    await new Promise((r) => setTimeout(r, 20));
    await app.deps.db.withTenant(co.t.id, ({ trx }) => trx.updateTable('users').set({ tokens_valid_after: new Date() } as any).where('is_owner', '=', true).execute());
    const r = (await n.call('POST', '/node/sync', { ops: [{ op: clientOp(), grant: g }] })).body.results[0];
    expect(r.error.code).toBe('GRANT_REVOKED');
  });
  it('is not available without a signed-in user', async () => {
    const { n } = await ready();
    expect((await new Client(app).post('/auth/lan-grant', { nodeId: n.id }, { csrf: false })).status).toBe(401);
  });
});
