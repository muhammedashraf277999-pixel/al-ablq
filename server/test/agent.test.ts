import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { Client, activate, makePlatformAdmin, newTenant, owner, start, uniq } from './helpers.js';
import { uuidv7 } from '../src/uuid7.js';
import { Agent, enroll, lanAddress, restoreBackup } from '../../node/src/agent.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client; let url = '';
/** The LAN server speaks HTTPS with a self-signed certificate (phones pin it), so the test talks TLS and reports the certificate it was shown. */
const lanReq = (port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) => new Promise<{ status: number; json: any; fp: string }>((res, rej) => {
  const r = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: o.headers, rejectUnauthorized: false }, (m) => { const fp = (m.socket as any).getPeerCertificate().fingerprint256; let t = ''; m.on('data', (c) => (t += c)); m.on('end', () => res({ status: m.statusCode!, json: t ? JSON.parse(t) : null, fp })); });
  r.on('error', rej); if (o.body) r.write(o.body); r.end();
});
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; await app.fastify.listen({ port: 0, host: '127.0.0.1' }); url = `http://127.0.0.1:${(app.fastify.server.address() as any).port}`; });
afterAll(async () => { await app.close(); await own.end(); });

describe('Master Node agent end to end', () => {
  it('replicates encrypted, serves the LAN offline, forwards exactly once, and wipes when revoked', async () => {
    const { t, c } = await newTenant(app, own);
    const plan = await P.post('/platform/plans', { code: 'a-' + uniq('p'), name: 'Pro', currency: 'EGP', prices: { m3: 1, m6: 2, m12: 3 }, maxUsers: 5, features: { masterNode: true, masterNodes: 1 } });
    await activate(P, t.id, plan.body.id);
    const cloudClient = uuidv7();
    await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: cloudClient, data: { name: 'Zamalek Holdings' } }] });

    const dir = mkdtempSync(join(tmpdir(), 'node-'));
    const code = (await c.post('/admin/nodes/enrollment-codes')).body.code;
    const cfg = await enroll(dir, url, code, 'HQ server');
    expect((await c.post(`/admin/nodes/${cfg.nodeId}/approve`)).status).toBe(200);

    const agent = new Agent(dir); const port = await agent.listen(0, '127.0.0.1');
    await agent.syncOnce();
    // winding the PC clock back cannot extend access: the cloud's Date header and our own history set a floor
    expect(agent.clockOk()).toBe(true); expect(agent.clockOk(Date.now() - 3 * 60_000)).toBe(true); expect(agent.clockOk(Date.now() - 3_600_000)).toBe(false);
    expect((await agent.accept([{ op: { opId: uuidv7() }, grant: 'x' }]) as any)[0]).toBeTruthy();
    expect((agent.view() as any).clients.map((x: any) => x.name)).toContain('Zamalek Holdings');
    agent.db.pragma('wal_checkpoint(TRUNCATE)'); agent.db.close(); // flush, then inspect the file on disk
    const raw = readFileSync(join(dir, 'replica.db'));
    expect(raw.subarray(0, 15).toString()).not.toBe('SQLite format 3'); expect(raw.includes(Buffer.from('Zamalek'))).toBe(false);
    const agent2 = new Agent(dir); agent.server?.close(); const port2 = await agent2.listen(0, '127.0.0.1');

    // LAN user works while the cloud is unreachable from the agent's point of view (we simply do not sync yet)
    const grant = (await c.post('/auth/lan-grant', { nodeId: cfg.nodeId })).body.grant;
    const lanOp = { opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: 'LAN Client' } };
    const lan = (b: unknown) => lanReq(port2, '/lan/sync', { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json) as Promise<any>;
    expect((await lan({ ops: [{ op: lanOp, grant }] })).results[0].status).toBe('QUEUED');
    expect((await lan({ ops: [{ op: lanOp, grant: grant + 'x' }] })).results[0].error.code).toBe('GRANT_INVALID');
    const seenRes = await lanReq(port2, '/lan/changes', { headers: { authorization: 'Bearer ' + grant } }); const seen = seenRes.json;
    expect(seenRes.fp.replace(/:/g, '').toLowerCase()).toBe(agent2.certSha256);                       // the certificate shown is the one whose hash the node announces
    expect(seen.changes.clients.find((x: any) => x.name === 'LAN Client')?.pending).toBe(true);
    expect((await lanReq(port2, '/lan/changes')).status).toBe(401);
    // the node tells the cloud where it is (private addresses only) and signed-in users can read it
    const call = (agent2 as any).call.bind(agent2);
    expect((await call('POST', '/node/lan', { url: 'https://192.168.1.50:8443', certSha256: agent2.certSha256 })).status).toBe(200);
    expect((await call('POST', '/node/lan', { url: 'https://8.8.8.8:8443', certSha256: agent2.certSha256 })).status).toBe(400);
    expect((await c.get('/lan/nodes')).body.nodes).toEqual([{ id: cfg.nodeId, name: 'HQ server', url: 'https://192.168.1.50:8443', certSha256: agent2.certSha256 }]);
    expect((await new Client(app, t.slug).get('/lan/nodes')).status).toBe(401);
    expect(lanAddress({ eth0: [{ address: '192.168.1.7', family: 'IPv4', internal: false } as any], 'vEthernet (WSL)': [{ address: '172.20.0.1', family: 'IPv4', internal: false } as any] })).toBe('192.168.1.7');
    expect(lanAddress({ eth0: [{ address: '8.8.8.8', family: 'IPv4', internal: false } as any] })).toBeNull();

    await lan({ ops: [{ op: lanOp, grant }] }); // client retries: still one queued op
    await agent2.syncOnce(); await agent2.syncOnce();
    const cloud = (await c.get('/sync/changes')).body.changes.clients.filter((x: any) => x.id === lanOp.id);
    expect(cloud).toHaveLength(1);
    expect((agent2.view() as any).clients.find((x: any) => x.id === lanOp.id)?.pending).toBeUndefined();

    // what a LAN user may read follows the cloud's rules: nothing without the view permission, only own time entries, no budgets without the money permission
    expect((agent2.viewFor({ sub: 'someone', own: false, perms: {} }) as any).clients).toHaveLength(0);
    expect((agent2.viewFor({ sub: 'someone', own: false, perms: { clients: ['view'] } }) as any).clients.length).toBeGreaterThan(0);
    expect((agent2.viewFor({ sub: 'someone', own: true, perms: {} }) as any).clients.length).toBeGreaterThan(0);

    expect((await c.post(`/admin/nodes/${cfg.nodeId}/revoke`)).status).toBe(200);
    await agent2.syncOnce();
    expect(agent2.revoked).toBe(true); expect((agent2.view() as any).clients).toHaveLength(0);
    expect((await lanReq(port2, '/lan/health')).json.revoked).toBe(true);
    agent2.close();
  });
});

describe('local backups on the Master Node', () => {
  it('keeps the owner\'s retention (chosen at setup, changeable later), prunes by age, reports to the cloud, restores, and is destroyed on revoke', async () => {
    const { t, c } = await newTenant(app, own);
    const plan = await P.post('/platform/plans', { code: 'b-' + uniq('p'), name: 'Pro', currency: 'EGP', prices: { m3: 1, m6: 2, m12: 3 }, maxUsers: 5, features: { masterNode: true, masterNodes: 1 } });
    await activate(P, t.id, plan.body.id);
    await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: 'Backup Client' } }] });
    expect((await c.post('/admin/nodes/enrollment-codes', { backupDays: 5 })).status).toBe(400);                   // only the offered choices
    const code = (await c.post('/admin/nodes/enrollment-codes', { backupDays: 14 })).body.code;                       // chosen when the node is added
    const dir = mkdtempSync(join(tmpdir(), 'node-bk-')); const cfg = await enroll(dir, url, code, 'HQ backup');
    expect((await c.post(`/admin/nodes/${cfg.nodeId}/approve`)).status).toBe(200);
    const list = async () => (await c.get('/admin/nodes')).body.nodes.find((n: any) => n.id === cfg.nodeId);
    expect((await list()).backupDays).toBe(14);

    const agent = new Agent(dir); await agent.listen(0, '127.0.0.1'); await agent.syncOnce();               // learns the policy, takes the first backup, reports it
    expect(agent.backupDays).toBe(14); expect(agent.listBackups()).toHaveLength(1);
    const first = await list(); expect(first.backupCount).toBe(1); expect(first.backupLastAt).toBeTruthy(); expect(first.backupBytes).toBeGreaterThan(0);
    // the copy is encrypted like the live file
    const bk = join(dir, 'backups', agent.listBackups()[0].file); const raw = readFileSync(bk); expect(raw.subarray(0, 15).toString()).not.toBe('SQLite format 3'); expect(raw.includes(Buffer.from('Backup Client'))).toBe(false);

    // copies older than the retention go, the newest always stays
    const old = (daysAgo: number) => { const f = join(dir, 'backups', `replica-${new Date(Date.now() - daysAgo * 86_400_000).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')}.db`); copyFileSync(bk, f); return f; };
    const f20 = old(20), f10 = old(10); expect(agent.pruneBackups()).toBe(1); expect(existsSync(f20)).toBe(false); expect(existsSync(f10)).toBe(true);
    // the owner shortens it later: applied at once and visible in the cloud
    expect((await c.patch(`/admin/nodes/${cfg.nodeId}`, { backupDays: 7 })).status).toBe(200); expect((await c.patch(`/admin/nodes/${cfg.nodeId}`, { backupDays: 3 })).status).toBe(400);
    await agent.maintainBackups(Date.now(), true); expect(agent.backupDays).toBe(7); expect(existsSync(f10)).toBe(false); expect(agent.listBackups()).toHaveLength(1); expect((await list()).backupCount).toBe(1);
    // 0 switches backups off
    expect((await c.patch(`/admin/nodes/${cfg.nodeId}`, { backupDays: 0 })).status).toBe(200); await agent.maintainBackups(Date.now(), true); expect(agent.backup(Date.now() + 5000)).toBeNull();
    expect((await new Client(app, t.slug).patch(`/admin/nodes/${cfg.nodeId}`, { backupDays: 7 })).status).toBe(401);

    // restore: damage the live replica, put the backup back
    const keep = agent.listBackups()[0].file; agent.db.exec('delete from rows'); expect((agent.view() as any).clients).toHaveLength(0);
    agent.server?.close(); agent.db.close(); restoreBackup(dir, keep);
    const again = new Agent(dir); expect((again.view() as any).clients.map((x: any) => x.name)).toContain('Backup Client'); expect(existsSync(join(dir, 'replica.db.before-restore'))).toBe(true);
    expect(() => restoreBackup(dir, '../../etc/passwd')).toThrow(); expect(() => restoreBackup(dir, 'nope.db')).toThrow();

    // revoking the node destroys the backups with the replica
    await again.maintainBackups(Date.now(), true); expect(readdirSync(join(dir, 'backups')).length).toBeGreaterThan(0);
    expect((await c.post(`/admin/nodes/${cfg.nodeId}/revoke`)).status).toBe(200); await again.syncOnce();
    expect(again.revoked).toBe(true); expect(existsSync(join(dir, 'backups'))).toBe(false); again.close();
  });
});
