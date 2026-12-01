// Muhandes Manager Master Node agent. One per company office. Holds an encrypted (SQLCipher) replica of the company's data,
// answers LAN clients while the internet is down, and forwards their operations to the cloud, which re-validates everything.
import Database from 'better-sqlite3-multiple-ciphers';
import { X509Certificate, createHash, createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { hostname, networkInterfaces, platform, arch } from 'node:os';
import { join } from 'node:path';
import { decodeJwt, type JWK } from 'jose';
import selfsigned from 'selfsigned';
import { GrantKeys, publicKeyB64u, signRequest } from '../../server/src/nodes.js';
import { SCREEN, canDo, opSchema, ownRows } from '../../server/src/ops-shared.js';

const KEYS = ['clients', 'projects', 'timeEntries', 'expenses'] as const;
const ENTITY_OF: Record<string, 'client' | 'project' | 'time_entry' | 'expense'> = { clients: 'client', projects: 'project', timeEntries: 'time_entry', expenses: 'expense' };

interface Config { cloudUrl: string; nodeId: string; name: string; privateKeyPem: string; grantPublicKey: JWK; fingerprint: string }

/** Disclosed to the owner at enrolment and visible on the approval screen: a one-way hash of host identity. Never hidden, never reversible. */
export function machineFingerprint(extra = ''): string {
  let id = ''; for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) { try { id = readFileSync(p, 'utf8').trim(); break; } catch { /* next */ } }
  return createHash('sha256').update(['folio-node-v1', id, hostname(), platform(), arch(), extra].join('|')).digest('hex');
}

const paths = (dir: string) => ({ backups: join(dir, 'backups'), cfg: join(dir, 'node.json'), key: join(dir, 'replica.key'), db: join(dir, 'replica.db'), lanKey: join(dir, 'lan-key.pem'), lanCert: join(dir, 'lan-cert.pem') });

const BACKUP_RE = /^replica-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.db$/;
const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const stampMs = (name: string) => { const m = BACKUP_RE.exec(name); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null; };
export interface BackupInfo { file: string; at: number; bytes: number }

/** Puts a backup copy back as the live replica. The agent must not be running. The replaced file is kept next to it once, so a wrong choice can be undone. */
export function restoreBackup(dir: string, name: string): string {
  const p = paths(dir); const src = /[\\/]/.test(name) ? name : join(p.backups, name);
  if (!existsSync(src) || !(/[\\/]/.test(name) || BACKUP_RE.test(name))) throw new Error('backup file not found');
  if (existsSync(p.db)) renameSync(p.db, p.db + '.before-restore');
  for (const x of ['-wal', '-shm']) rmSync(p.db + x, { force: true });
  copyFileSync(src, p.db); return src;
}

/** The address other computers and phones in the office use to reach this PC: the first private IPv4 of a real (non-virtual) adapter. */
export function lanAddress(ifs: ReturnType<typeof networkInterfaces> = networkInterfaces()): string | null {
  const isPrivate = (a: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a); const virtual = /vEthernet|VMware|VirtualBox|Docker|WSL|Hyper-V|Loopback|Bluetooth|TAP|VPN/i;
  for (const [name, list] of Object.entries(ifs)) { if (virtual.test(name)) continue; for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal && isPrivate(i.address)) return i.address; }
  return null;
}

export async function enroll(dir: string, cloudUrl: string, code: string, name: string, fetchFn: typeof fetch = fetch): Promise<Config> {
  mkdirSync(dir, { recursive: true }); const p = paths(dir);
  if (existsSync(p.cfg)) throw new Error('already enrolled: remove the data folder to enrol again');
  const { privateKey } = generateKeyPairSync('ed25519'); const fingerprint = machineFingerprint();
  const r = await fetchFn(cloudUrl.replace(/\/$/, '') + '/node/enroll', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name, fingerprint, publicKey: publicKeyB64u(privateKey), agentVersion: '0.1.0' }) });
  const b: any = await r.json().catch(() => ({}));
  if (r.status !== 201) throw new Error(`enrolment refused (${r.status} ${b?.error?.code ?? ''})`);
  const cfg: Config = { cloudUrl: cloudUrl.replace(/\/$/, ''), nodeId: b.nodeId, name, fingerprint, grantPublicKey: b.grantPublicKey,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string };
  // shortcut: key files are protected by file mode only; seal with DPAPI/TPM in the Windows service wrapper before shipping to regulated clients.
  writeFileSync(p.cfg, JSON.stringify(cfg), { mode: 0o600 }); writeFileSync(p.key, randomBytes(32).toString('hex'), { mode: 0o600 });
  try { chmodSync(p.cfg, 0o600); chmodSync(p.key, 0o600); } catch { /* windows */ }
  return cfg;
}

export class Agent {
  cfg: Config; priv: KeyObject; db: Database.Database; server?: Server; revoked = false; port = 0; certSha256 = ''; private announced = '';
  constructor(public dir: string, private fetchFn: typeof fetch = fetch) {
    const p = paths(dir); this.cfg = JSON.parse(readFileSync(p.cfg, 'utf8')); this.priv = createPrivateKey(this.cfg.privateKeyPem);
    this.db = new Database(p.db);
    this.db.pragma(`cipher='sqlcipher'`); this.db.pragma(`key="x'${readFileSync(p.key, 'utf8').trim()}'"`); // the whole file is encrypted, including journals
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`create table if not exists rows (entity text not null, id text primary key, json text not null);
      create table if not exists cursors (k text primary key, v text not null);
      create table if not exists outbox (seq integer primary key autoincrement, op_id text unique not null, op text not null, grant_jwt text not null);
      create table if not exists done (op_id text primary key, result text not null, at text not null)`);
  }

  /** The PC's clock decides when a grant has expired, so winding it back must not extend access: remember the latest time ever seen (own clock, and the cloud's Date header) and refuse to work if now is clearly earlier. */
  clockOk(now = Date.now()): boolean {
    const get = this.db.prepare('select v from cursors where k = ?'); const max = Number((get.get('clock.max') as any)?.v ?? 0);
    if (now < max - 5 * 60_000) return false; // 5 minutes of drift is normal; more means the clock was moved back
    this.db.prepare('insert into cursors (k, v) values (?, ?) on conflict(k) do update set v = excluded.v').run('clock.max', String(Math.max(max, now))); return true;
  }
  private seeCloudTime(h: Headers) { const t = Date.parse(h.get('date') ?? ''); if (Number.isFinite(t)) this.db.prepare('insert into cursors (k, v) values (?, ?) on conflict(k) do update set v = max(v + 0, excluded.v + 0)').run('clock.max', String(t)); }

  private async call(method: 'GET' | 'POST', url: string, body?: unknown) {
    const h = signRequest(this.priv, this.cfg.nodeId, { method, url, body });
    const r = await this.fetchFn(this.cfg.cloudUrl + url, { method, headers: { ...h, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    this.seeCloudTime(r.headers);
    const json: any = await r.json().catch(() => ({}));
    if (r.status === 403 && json?.error?.code === 'NODE_REVOKED') this.wipe();
    return { status: r.status, body: json };
  }

  /** A revoked node destroys its replica and every backup copy immediately; nothing is left to read if the machine is stolen afterwards. */
  wipe() { this.revoked = true; this.db.exec('delete from rows; delete from outbox; delete from done; delete from cursors'); this.db.pragma('wal_checkpoint(TRUNCATE)'); rmSync(paths(this.dir).backups, { recursive: true, force: true }); }

  // ---------------- local backups ----------------
  private cur(k: string) { return (this.db.prepare('select v from cursors where k = ?').get(k) as any)?.v as string | undefined; }
  private setCur(k: string, v: string) { this.db.prepare('insert into cursors (k, v) values (?, ?) on conflict(k) do update set v = excluded.v').run(k, v); }
  /** How many days backup copies are kept: the owner's choice, learned from the cloud (0 = none). Until it is known, 30. */
  get backupDays(): number { const v = Number(this.cur('policy.backupDays')); return Number.isFinite(v) && this.cur('policy.backupDays') !== undefined ? v : 30; }

  listBackups(): BackupInfo[] {
    const d = paths(this.dir).backups; if (!existsSync(d)) return [];
    return readdirSync(d).map((f) => ({ file: f, at: stampMs(f), bytes: 0 })).filter((x): x is BackupInfo => x.at !== null).map((x) => ({ ...x, bytes: statSync(join(d, x.file)).size })).sort((a, b) => b.at - a.at);
  }
  /** Removes copies older than the retention, always keeping the newest one. */
  pruneBackups(now = Date.now()): number {
    const days = this.backupDays; if (days <= 0) return 0; const all = this.listBackups(); let n = 0;
    for (const b of all.slice(1)) if (now - b.at > days * 86_400_000) { unlinkSync(join(paths(this.dir).backups, b.file)); n++; }
    return n;
  }
  /** One consistent copy of the encrypted replica (same key, so it is as unreadable as the live file) including operations not yet sent to the cloud. */
  backup(now = Date.now()): BackupInfo | null {
    if (this.revoked || this.backupDays <= 0) return null;
    const p = paths(this.dir); mkdirSync(p.backups, { recursive: true }); this.db.pragma('wal_checkpoint(TRUNCATE)');
    const file = join(p.backups, `replica-${stamp(now)}.db`); copyFileSync(p.db, file); try { chmodSync(file, 0o600); } catch { /* windows */ }
    this.setCur('backup.last', String(now)); this.pruneBackups(now);
    return this.listBackups().find((b) => join(p.backups, b.file) === file) ?? null;
  }
  async reportBackups() {
    const l = this.listBackups(); if (!l.length) return;
    await this.call('POST', '/node/backup-report', { at: new Date(l[0].at).toISOString().replace(/\.\d+Z$/, '.000Z'), count: l.length, bytes: l.reduce((a, b) => a + b.bytes, 0) });
  }
  /** Learn the retention from the cloud (at most every 5 minutes) and apply it at once; take a backup when the last one is a day old. */
  async maintainBackups(now = Date.now(), force = false) {
    if (force || now - Number(this.cur('policy.at') ?? 0) > 300_000) {
      const r = await this.call('GET', '/node/status');
      if (r.status === 200 && Number.isInteger(r.body.backupDays)) { this.setCur('policy.backupDays', String(r.body.backupDays)); this.setCur('policy.at', String(now)); if (this.pruneBackups(now)) await this.reportBackups(); }
    }
    if (this.backupDays > 0 && now - Number(this.cur('backup.last') ?? 0) >= 86_400_000 && this.backup(now)) await this.reportBackups();
  }

  async pull(): Promise<number> {
    let n = 0; const get = this.db.prepare('select v from cursors where k = ?'); const set = this.db.prepare('insert into cursors (k, v) values (?, ?) on conflict(k) do update set v = excluded.v');
    const up = this.db.prepare('insert into rows (entity, id, json) values (?, ?, ?) on conflict(id) do update set json = excluded.json');
    for (const key of KEYS) {
      let since = (get.get(key) as any)?.v as string | undefined, afterId: string | undefined;
      for (let guard = 0; guard < 10_000; guard++) {
        const qs = new URLSearchParams({ entity: key, ...(since ? { since } : {}), ...(afterId ? { afterId } : {}) });
        const r = await this.call('GET', '/node/changes?' + qs);
        if (r.status !== 200) return n;
        this.db.transaction(() => { for (const row of r.body.changes[key] ?? []) { up.run(ENTITY_OF[key], row.id, JSON.stringify(row)); n++; } })();
        const nx = r.body.next?.[key];
        if (nx) { since = nx.since; afterId = nx.afterId; } else { set.run(key, r.body.serverTime); break; }
      }
    }
    return n;
  }

  async push(): Promise<number> {
    const rows = this.db.prepare('select op_id, op, grant_jwt from outbox order by seq limit 50').all() as any[];
    if (!rows.length) return 0;
    const r = await this.call('POST', '/node/sync', { ops: rows.map((x) => ({ op: JSON.parse(x.op), grant: x.grant_jwt })) });
    if (r.status !== 200) return 0; // network/licence/auth problem: keep everything, retry later
    const del = this.db.prepare('delete from outbox where op_id = ?'), ins = this.db.prepare('insert or replace into done (op_id, result, at) values (?, ?, ?)');
    let n = 0; this.db.transaction(() => { for (const res of r.body.results) { if (!res.opId) continue; ins.run(res.opId, JSON.stringify(res), new Date().toISOString()); del.run(res.opId); n++; } })();
    return n;
  }

  async syncOnce() { await this.pull(); await this.push(); await this.pull(); await this.announce().catch(() => {}); await this.maintainBackups().catch(() => {}); }

  /** Replica rows with this node's not-yet-delivered operations laid over them, so LAN users see their own work at once. */
  view() {
    const out: Record<string, Map<string, any>> = Object.fromEntries(KEYS.map((k) => [k, new Map()]));
    for (const r of this.db.prepare('select entity, json from rows').all() as any[]) { const k = KEYS.find((x) => ENTITY_OF[x] === r.entity)!; const o = JSON.parse(r.json); out[k].set(o.id, o); }
    for (const x of this.db.prepare('select op, grant_jwt from outbox order by seq').all() as any[]) {
      const op = JSON.parse(x.op); const k = KEYS.find((q) => ENTITY_OF[q] === op.entity)!; const cur = out[k].get(op.id);
      const by = (() => { try { return decodeJwt(x.grant_jwt).sub; } catch { return undefined; } })(); // who made it (the grant was verified when the op was accepted)
      if (op.op === 'create' && !cur) out[k].set(op.id, { id: op.id, ...op.data, ...(op.entity === 'time_entry' || op.entity === 'expense' ? { userId: by } : {}), pending: true });
      else if (op.op === 'update' && cur) out[k].set(op.id, { ...cur, ...op.data, pending: true });
      else if (op.op === 'delete') out[k].delete(op.id);
    }
    return Object.fromEntries(KEYS.map((k) => [k, [...out[k].values()]]));
  }

  /** What one LAN user may read: the same rules the cloud applies (screen view permission, or only your own time and expenses, and no budgets without the money permission). */
  viewFor(c: { sub: string; own: boolean; perms: Record<string, string[]> }) {
    const a = { isOwner: c.own, permissions: c.perms as any }; const all = this.view(); const money = canDo(a, 'projects', 'edit') || canDo(a, 'ledger', 'view'); const out: Record<string, any[]> = {};
    for (const k of KEYS) {
      const e = ENTITY_OF[k]; const seeAll = canDo(a, SCREEN[e], 'view');
      out[k] = (all[k] as any[]).filter((r) => seeAll || (ownRows(e) && r.userId === c.sub)).map((r) => (e === 'project' && !money ? { ...r, budgetMinor: null, contractMinor: null } : r));
    }
    return out;
  }

  /** Accepts operations from LAN clients. The grant is the user's cloud-signed proof; the cloud still re-checks it when we forward. */
  async accept(ops: { op: unknown; grant: string }[]) {
    const jwk = this.cfg.grantPublicKey; const ins = this.db.prepare('insert or ignore into outbox (op_id, op, grant_jwt) values (?, ?, ?)'); const results: any[] = [];
    if (!this.clockOk()) return ops.map((e) => ({ opId: (e.op as any)?.opId ?? null, status: 'REJECTED', error: { code: 'CLOCK_ROLLBACK' } }));
    for (const e of ops) {
      const parsed = opSchema.safeParse(e.op); const opId = (e.op as any)?.opId ?? null;
      if (!parsed.success) { results.push({ opId, status: 'REJECTED', error: { code: 'INVALID_OP' } }); continue; }
      let c; try { c = await GrantKeys.verify(jwk, e.grant); } catch { results.push({ opId, status: 'REJECTED', error: { code: 'GRANT_INVALID' } }); continue; }
      if (c.nid !== this.cfg.nodeId) { results.push({ opId, status: 'REJECTED', error: { code: 'GRANT_INVALID' } }); continue; }
      const o = parsed.data; const act = o.op === 'create' ? 'create' : o.op === 'delete' ? 'delete' : 'edit'; // UX gate only
      if (!canDo({ isOwner: c.own, permissions: c.perms as any }, SCREEN[o.entity], act)) { results.push({ opId, status: 'REJECTED', error: { code: 'PERMISSION_DENIED' } }); continue; }
      ins.run(o.opId, JSON.stringify(o), e.grant); results.push({ opId, status: 'QUEUED' });
    }
    return results;
  }

  /** A self-signed certificate made once per PC. Phones do not trust a certificate authority for it: they pin this exact certificate, whose hash they got from the cloud. */
  private async lanCert(): Promise<{ key: string; cert: string }> {
    const p = paths(this.dir);
    if (!existsSync(p.lanCert) || !existsSync(p.lanKey)) {
      const g = await selfsigned.generate([{ name: 'commonName', value: 'muhandes-node' }], { keyType: 'ec', curve: 'P-256', algorithm: 'sha256', notAfterDate: new Date(Date.now() + 3650 * 86_400_000),
        extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }] });
      writeFileSync(p.lanKey, g.private, { mode: 0o600 }); writeFileSync(p.lanCert, g.cert);
    }
    const key = readFileSync(p.lanKey, 'utf8'), cert = readFileSync(p.lanCert, 'utf8');
    this.certSha256 = createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');
    return { key, cert };
  }

  /** Tell the cloud where phones can find this node (only when it changed, or every 5 minutes). */
  async announce(force = false) {
    const ip = lanAddress(); if (!ip || !this.port || !this.certSha256) return;
    const body = { url: `https://${ip}:${this.port}`, certSha256: this.certSha256 }; const sig = JSON.stringify(body); const last = Number((this.db.prepare('select v from cursors where k = ?').get('lan.at') as any)?.v ?? 0);
    if (!force && sig === this.announced && Date.now() - last < 300_000) return;
    const r = await this.call('POST', '/node/lan', body);
    if (r.status === 200) { this.announced = sig; this.db.prepare('insert into cursors (k, v) values (?, ?) on conflict(k) do update set v = excluded.v').run('lan.at', String(Date.now())); }
  }

  async listen(port: number, host = '0.0.0.0'): Promise<number> {
    const tls = await this.lanCert();
    this.server = createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' }, async (req, res) => {
      const send = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(b)); };
      try {
        if (req.method === 'GET' && req.url === '/lan/health') return send(200, { ok: true, node: this.cfg.name, revoked: this.revoked });
        if (this.revoked) return send(403, { error: { code: 'NODE_REVOKED' } });
        if (req.method === 'GET' && req.url?.startsWith('/lan/changes')) {
          const g = String(req.headers.authorization ?? '').replace(/^Bearer /, ''); const claims = await GrantKeys.verify(this.cfg.grantPublicKey, g); if (claims.nid !== this.cfg.nodeId) throw new Error('GRANT_INVALID'); if (!this.clockOk()) throw new Error('CLOCK_ROLLBACK'); // reading needs a live grant too, and a PC clock that was not wound back
          return send(200, { changes: this.viewFor(claims) });
        }
        if (req.method === 'POST' && req.url === '/lan/sync') {
          const chunks: Buffer[] = []; let size = 0; for await (const c of req) { size += c.length; if (size > 1_000_000) return send(413, { error: { code: 'TOO_LARGE' } }); chunks.push(c); }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!Array.isArray(body?.ops) || body.ops.length < 1 || body.ops.length > 100) return send(400, { error: { code: 'BAD_REQUEST' } });
          return send(200, { results: await this.accept(body.ops) });
        }
        send(404, { error: { code: 'NOT_FOUND' } });
      } catch { send(401, { error: { code: 'UNAUTHORIZED' } }); } // never leak internals to the LAN
    });
    return new Promise((r) => this.server!.listen(port, host, () => { this.port = (this.server!.address() as any).port; r(this.port); }));
  }

  /** Sync forever; exponential backoff (max 5 min) while the cloud is unreachable. */
  async run(intervalMs = 15_000) {
    let wait = intervalMs;
    while (!this.revoked) {
      try { await this.syncOnce(); wait = intervalMs; } catch { wait = Math.min(wait * 2, 300_000); }
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  close() { this.server?.close(); this.db.close(); }
}
