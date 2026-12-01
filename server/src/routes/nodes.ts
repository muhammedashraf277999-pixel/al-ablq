import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AuthCtx, Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, forbidden, notFound, unauthorized } from '../errors.js';
import { parse, uuid, type Perms } from '../validators.js';
import { randomToken, sha256 } from '../crypto.js';
import { audit, queueMail } from '../audit.js';
import { loadLicense, type LicenseInfo } from '../license.js';
import { GrantKeys, verifyRequest } from '../nodes.js';
import { pullChanges, runOps } from './business.js';

const enrollBody = z.object({ code: z.string().min(20).max(100), name: z.string().trim().min(2).max(80), fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), agentVersion: z.string().max(40).optional() }).strict();
const idParam = z.object({ id: uuid }).strict();
const BACKUP_DAYS = [0, 7, 14, 30, 60, 90, 180, 365] as const;
const backupDays = z.number().int().refine((n) => (BACKUP_DAYS as readonly number[]).includes(n), 'unsupported retention');
const codeBody = z.object({ backupDays: backupDays.optional() }).strict();
const policyBody = z.object({ backupDays }).strict();
const reportBody = z.object({ at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/), count: z.number().int().min(0).max(100_000), bytes: z.number().int().min(0).max(1e13) }).strict();
const grantReq = z.object({ nodeId: uuid }).strict();
const privateIp = (u: string) => { const m = /^https:\/\/(\d+)\.(\d+)\.(\d+)\.(\d+):\d+$/.exec(u); if (!m) return false; const [a, b, c, e] = m.slice(1).map(Number); return [a, b, c, e].every((x) => x <= 255) && (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)); };
const lanBody = z.object({ url: z.string().max(40).refine(privateIp, 'must be an https address on a private network'), certSha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const pushBody = z.object({ ops: z.array(z.object({ op: z.unknown(), grant: z.string().max(4000) }).strict()).min(1).max(100) }).strict();
const sinceQuery = z.object({ since: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/).optional(), afterId: uuid.optional(),
  entity: z.enum(['clients', 'projects', 'timeEntries', 'expenses']).optional() }).strict().refine((q) => !q.afterId || (q.since && q.entity), 'afterId needs since and entity');
const WINDOW_MS = 120_000;
const feature = (l: LicenseInfo, k: string) => !!l.features?.[k];

export async function nodeRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  const lic = (tid: string) => d.db.withTenant(tid, async ({ trx }) => loadLicense(trx, new Date(), await d.db.platformSettings()));

  // ---------------- owner console ----------------
  f.get('/admin/nodes', { preHandler: guard({ ownerOnly: true, allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ nodes: (await sql<any>`select id, name, status, fingerprint_hash, agent_version, enrolled_at, approved_at, last_seen_at, backup_days, backup_last_at, backup_count, backup_bytes
      from master_nodes order by enrolled_at desc`.execute(trx)).rows.map((n: any) => ({ id: n.id, name: n.name, status: n.status, fingerprint: String(n.fingerprint_hash).slice(0, 12),
      agentVersion: n.agent_version, enrolledAt: n.enrolled_at, approvedAt: n.approved_at, lastSeenAt: n.last_seen_at, backupDays: n.backup_days, backupLastAt: n.backup_last_at, backupCount: n.backup_count, backupBytes: Number(n.backup_bytes) })), enabled: feature(a.license, 'masterNode') }));
  });
  f.post('/admin/nodes/enrollment-codes', { preHandler: guard({ ownerOnly: true }) }, async (req, reply) => {
    const a = req.auth!;
    if (!feature(a.license, 'masterNode')) throw new HttpError(402, 'FEATURE_NOT_IN_PLAN');
    const { backupDays: days } = parse(codeBody, req.body ?? {}); const code = randomToken(32);
    const exp = await d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = (await sql<any>`insert into node_enrollment_codes (tenant_id, code_hash, expires_at, created_by, backup_days) values (${a.tenantId}, ${sha256(code)}, now() + interval '1 hour', ${a.userId}, ${days ?? 30}) returning expires_at`.execute(trx)).rows[0];
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'node.code_created', ip: a.ip }); return r.expires_at;
    });
    await d.db.registerNodeCode(a.tenantId, sha256(code), new Date(exp));
    return reply.code(201).send({ code, expiresAt: exp }); // shown once; stored hashed
  });
  // How long the node keeps its local backup copies (the node reads this and enforces it on its own disk).
  f.patch('/admin/nodes/:id', { preHandler: guard({ ownerOnly: true }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(policyBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const r = await sql`update master_nodes set backup_days = ${b.backupDays} where id = ${id} and status <> 'REVOKED' returning id`.execute(trx); if (!r.rows.length) throw notFound();
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'node.backup_policy', entity: 'master_node', entityId: id, after: { backupDays: b.backupDays }, ip: a.ip }); return { id, backupDays: b.backupDays };
    });
  });
  const decide = (status: 'APPROVED' | 'REVOKED') => async (req: FastifyRequest) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const n = (await sql<any>`select id, status, name from master_nodes where id = ${id} for update`.execute(trx)).rows[0];
      if (!n) throw notFound();
      if (status === 'APPROVED') {
        if (n.status !== 'PENDING') throw conflict('NOT_PENDING');
        if (!feature(a.license, 'masterNode')) throw new HttpError(402, 'FEATURE_NOT_IN_PLAN');
        const limit = Number(a.license.features?.masterNodes ?? 1);
        const live = Number((await sql<any>`select count(*) c from master_nodes where status = 'APPROVED'`.execute(trx)).rows[0].c);
        if (live >= limit) throw conflict('NODE_LIMIT_REACHED');
        await sql`update master_nodes set status = 'APPROVED', approved_by = ${a.userId}, approved_at = now() where id = ${id}`.execute(trx);
      } else {
        if (n.status === 'REVOKED') throw conflict('ALREADY_REVOKED');
        await sql`update master_nodes set status = 'REVOKED', revoked_at = now() where id = ${id}`.execute(trx);
      }
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: status === 'APPROVED' ? 'node.approved' : 'node.revoked', entity: 'master_node', entityId: id, after: { name: n.name }, ip: a.ip });
      return { id, status };
    });
  };
  f.post('/admin/nodes/:id/approve', { preHandler: guard({ ownerOnly: true }) }, decide('APPROVED'));
  f.post('/admin/nodes/:id/revoke', { preHandler: guard({ ownerOnly: true, allowReadOnly: true }) }, decide('REVOKED'));

  // ---------------- enrolment (code instead of a session) ----------------
  f.post('/node/enroll', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    if (!d.grantKeys.configured) throw new HttpError(503, 'NODE_FEATURE_NOT_CONFIGURED');
    const b = parse(enrollBody, req.body);
    const tid = await d.db.consumeNodeCode(sha256(b.code));
    if (!tid) throw new HttpError(400, 'INVALID_CODE'); // unknown, expired or already used: one answer
    const out = await d.db.withTenant(tid, async ({ trx }) => {
      let id: string;
      try {
        id = (await sql<{ id: string }>`insert into master_nodes (tenant_id, name, fingerprint_hash, public_key, agent_version, backup_days) values (${tid}, ${b.name}, ${b.fingerprint}, ${b.publicKey}, ${b.agentVersion ?? null}, coalesce((select backup_days from node_enrollment_codes where code_hash = ${sha256(b.code)}), 30)) returning id`.execute(trx)).rows[0].id;
      } catch (e: any) { if (e?.code === '23505') throw conflict('ALREADY_ENROLLED'); throw e; }
      const owner = (await sql<any>`select email from users where is_owner limit 1`.execute(trx)).rows[0];
      if (owner) await queueMail(trx, tid, owner.email, 'A computer is waiting to become your Master Node', `"${b.name}" asked to be your company's Master Node. Review its fingerprint (${b.fingerprint.slice(0, 12)}) and approve or ignore it in Settings. Nothing syncs until you approve.`);
      await audit(trx, tid, { actorType: 'SYSTEM', action: 'node.enrolled', entity: 'master_node', entityId: id, after: { name: b.name, fingerprint: b.fingerprint.slice(0, 12) }, ip: req.ip });
      return id;
    });
    await d.db.registerNode(out, tid);
    return reply.code(201).send({ nodeId: out, status: 'PENDING', grantPublicKey: d.grantKeys.publicJwk });
  });

  // ---------------- signed node requests ----------------
  const nodeAuth = (o: { allowPending?: boolean; write?: boolean } = {}) => async (req: FastifyRequest, _r: FastifyReply) => {
    const h = req.headers; const id = String(h['x-node-id'] ?? ''), ts = String(h['x-node-ts'] ?? ''), nonce = String(h['x-node-nonce'] ?? ''), sig = String(h['x-node-sig'] ?? '');
    if (!uuid.safeParse(id).success || !/^\d{13}$/.test(ts) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{80,100}$/.test(sig)) throw unauthorized('BAD_SIGNATURE');
    if (Math.abs(Date.now() - Number(ts)) > WINDOW_MS) throw unauthorized('STALE_REQUEST');
    const node = await d.db.resolveNode(id);
    if (!node || !verifyRequest(node.public_key, { method: req.method, url: req.url, ts, nonce, body: req.body }, sig)) throw unauthorized('BAD_SIGNATURE'); // unknown node and bad signature look the same
    if ((await d.redis.set(`nn:${id}:${nonce}`, '1', 'EX', 300, 'NX')) !== 'OK') throw unauthorized('REPLAY'); // a signed request works once
    if (node.status === 'REVOKED') throw forbidden('NODE_REVOKED');
    if (node.status !== 'APPROVED' && !o.allowPending) throw forbidden('NODE_NOT_APPROVED');
    const info = await d.db.withTenant(node.tenant_id, async ({ trx }) => {
      const ts2 = (await sql<{ s: string }>`select current_tenant_status() as s`.execute(trx)).rows[0]?.s;
      await sql`update master_nodes set last_seen_at = now() where id = ${id} and (last_seen_at is null or last_seen_at < now() - interval '60 seconds')`.execute(trx);
      return { tenant: ts2, license: await loadLicense(trx, new Date(), await d.db.platformSettings()) };
    });
    if (info.tenant !== 'ACTIVE') throw forbidden('TENANT_SUSPENDED');
    if (node.status === 'APPROVED') {
      if (info.license.state === 'LOCKED') throw new HttpError(402, 'LICENSE_LOCKED');
      if (!feature(info.license, 'masterNode')) throw new HttpError(402, 'FEATURE_NOT_IN_PLAN');
      if (o.write && info.license.state === 'READ_ONLY') throw new HttpError(402, 'LICENSE_READ_ONLY');
    }
    req.node = { id, tenantId: node.tenant_id, license: info.license };
    (req as any).nodeStatus = node.status;
  };

  f.get('/node/status', { preHandler: nodeAuth({ allowPending: true }) }, async (req) => {
    const days = (await d.db.withTenant(req.node!.tenantId, async ({ trx }) => (await sql<any>`select backup_days from master_nodes where id = ${req.node!.id}`.execute(trx)).rows[0]))?.backup_days ?? 30;
    return { status: (req as any).nodeStatus, serverTime: new Date().toISOString(), license: { state: req.node!.license.state, expiresAt: req.node!.license.expiresAt }, backupDays: days };
  });
  // What the node's local backups look like right now, shown to the owner next to the retention choice.
  f.post('/node/backup-report', { preHandler: nodeAuth() }, async (req) => {
    const n = req.node!; const b = parse(reportBody, req.body);
    await d.db.withTenant(n.tenantId, ({ trx }) => sql`update master_nodes set backup_last_at = ${b.at}::timestamptz, backup_count = ${b.count}, backup_bytes = ${b.bytes} where id = ${n.id}`.execute(trx));
    return { ok: true };
  });

  // The node says where it can be reached on the office network and which certificate it uses (private addresses only).
  f.post('/node/lan', { preHandler: nodeAuth() }, async (req) => {
    const n = req.node!; const b = parse(lanBody, req.body);
    await d.db.withTenant(n.tenantId, ({ trx }) => sql`update master_nodes set lan_url = ${b.url}, lan_cert_sha256 = ${b.certSha256}, lan_seen_at = now() where id = ${n.id}`.execute(trx));
    return { ok: true };
  });

  // Signed-in users (the Android app) learn where the office node is, so it can switch to it when the cloud is unreachable. Read over the cloud's TLS, so the certificate hash can be trusted.
  f.get('/lan/nodes', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    const rows = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select id, name, lan_url, lan_cert_sha256 from master_nodes where status = 'APPROVED' and lan_url is not null and lan_cert_sha256 is not null and lan_seen_at > now() - interval '30 days' order by lan_seen_at desc`.execute(trx)).rows);
    return { nodes: rows.map((r: any) => ({ id: r.id, name: r.name, url: r.lan_url, certSha256: r.lan_cert_sha256 })) };
  });

  // A node is a trusted full replica of its own company's synced data (never another company's).
  f.get('/node/changes', { preHandler: nodeAuth() }, async (req) => {
    const n = req.node!; const q = parse(sinceQuery, req.query);
    const asOwner: AuthCtx = { userId: n.id, tenantId: n.tenantId, sid: 'node', scope: 'full', isOwner: true, permissions: {}, license: n.license, ip: req.ip };
    return pullChanges(d, asOwner, q, true);
  });

  // Operations made on the LAN. The node proves nothing about WHO acted: every op carries that user's cloud-signed LAN grant, and
  // the cloud applies it with the user's CURRENT role and status. A stolen node can therefore only replay what valid grants allow.
  f.post('/node/sync', { preHandler: nodeAuth({ write: true }) }, async (req) => {
    const n = req.node!; const { ops } = parse(pushBody, req.body); const settings = await d.db.platformSettings();
    const jwk = d.grantKeys.publicJwk; if (!jwk) throw new HttpError(503, 'NODE_FEATURE_NOT_CONFIGURED');
    const actors = new Map<string, AuthCtx | null>(); const results: any[] = [];
    for (const e of ops) {
      const opId = typeof (e.op as any)?.opId === 'string' ? (e.op as any).opId : null; const reject = (code: string) => results.push({ opId, status: 'REJECTED', error: { code } });
      let claims; try { claims = await GrantKeys.verify(jwk, e.grant); } catch { reject('GRANT_INVALID'); continue; }
      if (claims.tid !== n.tenantId || claims.nid !== n.id) { reject('GRANT_INVALID'); continue; } // a grant is bound to one company and one node
      if (!actors.has(claims.sub)) {
        actors.set(claims.sub, await d.db.withTenant(n.tenantId, async ({ trx }) => {
          const u = (await sql<any>`select u.id, u.status, u.is_owner, u.tokens_valid_after, r.permissions from users u left join roles r on r.id = u.role_id where u.id = ${claims.sub}`.execute(trx)).rows[0];
          if (!u || u.status !== 'ACTIVE' || (u.tokens_valid_after && claims.ims < new Date(u.tokens_valid_after).getTime())) return null; // suspended or signed out everywhere since the grant
          return { userId: u.id, tenantId: n.tenantId, sid: 'lan', scope: 'full', isOwner: !!u.is_owner, permissions: (u.permissions as Perms) ?? {}, license: await loadLicense(trx, new Date(), settings), ip: req.ip } as AuthCtx;
        }));
      }
      const actor = actors.get(claims.sub);
      if (!actor) { reject('GRANT_REVOKED'); continue; }
      results.push(...(await runOps(d, actor, [e.op], req.log)));
    }
    return { results, serverTime: new Date().toISOString() };
  });

  // ---------------- LAN grants for signed-in users ----------------
  f.post('/auth/lan-grant', { preHandler: guard(), config: { rateLimit: { max: d.cfg.AUTH_RATE_MAX, timeWindow: '1 minute' } } }, async (req) => {
    const a = req.auth!; const { nodeId } = parse(grantReq, req.body);
    if (!d.grantKeys.configured) throw new HttpError(503, 'NODE_FEATURE_NOT_CONFIGURED');
    const ok = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select 1 from master_nodes where id = ${nodeId} and status = 'APPROVED'`.execute(trx)).rows.length > 0);
    if (!ok) throw notFound();
    const g = await d.grantKeys.sign({ sub: a.userId, tid: a.tenantId, nid: nodeId, own: a.isOwner, perms: a.permissions as Record<string, string[]> });
    return { grant: g.grant, expiresAt: g.expiresAt.toISOString(), publicKey: d.grantKeys.publicJwk };
  });
}
