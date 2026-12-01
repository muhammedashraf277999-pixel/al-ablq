import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { DecryptStream, EncryptStream } from '../filecrypt.js';
import { httpObjectStore, type ObjectStore } from '../objectstore.js';

const DEFAULT_QUOTA_GB = 5;
/** The company's storage allowance: a limit set for that company in Studio replaces the plan's (it may be higher or lower); otherwise the plan's. Likewise the single-file size limit.
 *  The control database holds the overrides; the cached answer is at most 10 s old. */
const limits = new Map<string, { at: number; mb: number | null; fileMb: number | null }>();
async function override(d: Deps, tenantId: string) {
  let c = limits.get(tenantId);
  if (!c || Date.now() - c.at > 10_000) { const r = (await sql<any>`select max_storage_mb, max_file_mb from tenant_quotas where company_id = ${tenantId}`.execute(d.db.platform).catch(() => ({ rows: [] as any[] }))).rows[0]; c = { at: Date.now(), mb: r?.max_storage_mb ?? null, fileMb: r?.max_file_mb ?? null }; limits.set(tenantId, c); }
  return c;
}
async function storageLimit(d: Deps, tenantId: string, planGb: number): Promise<number> { const c = await override(d, tenantId); return c.mb ? c.mb * 1024 * 1024 : planGb * 1024 ** 3; }
const DEFAULT_MAX_FILE_MB = 1024;
async function fileLimit(d: Deps, tenantId: string, planMb: unknown): Promise<number> { const c = await override(d, tenantId); return (c.fileMb ?? (Number(planMb) > 0 ? Number(planMb) : DEFAULT_MAX_FILE_MB)) * 1024 * 1024; }
/** Serialises quota decisions of one company: two people uploading at the same instant cannot both squeeze under the limit. Released when the transaction ends. */
const lockQuota = (trx: any, tenantId: string) => sql`select pg_advisory_xact_lock(hashtextextended(${'quota:' + tenantId}, 0))`.execute(trx);
export const forgetStorageLimits = () => limits.clear();
const q = z.object({ name: z.string().trim().min(1).max(400), projectId: uuid.optional(), clientId: uuid.optional(), mime: z.string().max(100).optional() }).strict();
const idParam = z.object({ id: uuid }).strict();
const list = z.object({ projectId: uuid.optional(), clientId: uuid.optional() }).strict();
/** Display name only: the stored path never contains it. */
const cleanName = (n: string) => n.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '_').replace(/^\.+/, '_').slice(0, 200) || 'file';

export async function documentRoutes(f: FastifyInstance, d: Deps, guard: Guard, store: ObjectStore | null = httpObjectStore(d.cfg)) {
  const path = (tenantId: string, id: string) => join(d.cfg.STORAGE_DIR, tenantId, id.slice(-2), id + '.enc');
  // Raw bytes are handed to the handler as a stream: Fastify's body limit never applies, so there is no per-file size cap (the tenant quota is the only limit).
  f.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  // ---- S3/R2 mode: bytes go browser <-> bucket through presigned URLs; this server only authorises, accounts and signs ----
  const presign = z.object({ name: z.string().trim().min(1).max(400), size: z.number().int().positive(), projectId: uuid.optional(), clientId: uuid.optional(), mime: z.string().max(100).optional() }).strict();
  f.get('/documents/usage', { preHandler: guard({ perm: ['documents', 'view'], allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    const used = await d.db.withTenant(a.tenantId, async ({ trx }) => Number((await sql<any>`select coalesce(sum(size_bytes), 0) s from documents where status = 'READY'`.execute(trx)).rows[0].s));
    if (!(a.isOwner || (a.permissions.license ?? []).includes('view'))) return { usedBytes: used };   // the allowance belongs to the subscription: shown to the owner and to those who may see it
    const limit = await storageLimit(d, a.tenantId, Number(a.license.features?.storageGb ?? DEFAULT_QUOTA_GB));
    return { usedBytes: used, limitBytes: limit, percent: Math.min(100, Math.round((used / limit) * 1000) / 10), maxFileBytes: await fileLimit(d, a.tenantId, a.license.features?.maxFileMb) };
  });
  f.get('/documents/config', { preHandler: guard({ perm: ['documents', 'view'], allowReadOnly: true }) }, async () => ({ direct: !!store }));

  f.post('/documents/presign', { preHandler: guard({ perm: ['documents', 'create'] }), config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!store) throw new HttpError(404, 'EXTERNAL_STORAGE_OFF');
    const a = req.auth!; const m = parse(presign, req.body);
    const quota = await storageLimit(d, a.tenantId, Number(a.license.features?.storageGb ?? DEFAULT_QUOTA_GB));
    if (m.size > (await fileLimit(d, a.tenantId, a.license.features?.maxFileMb))) throw new HttpError(413, 'FILE_TOO_LARGE');
    const id = await d.db.withTenant(a.tenantId, async ({ trx }) => {
      await lockQuota(trx, a.tenantId);
      // reserved (still-uploading) rows count too, so many parallel presigns cannot overshoot the quota
      const used = Number((await sql<any>`select coalesce(sum(size_bytes), 0) s from documents where status = 'READY'`.execute(trx)).rows[0].s);
      const pending = Number((await sql<any>`select coalesce(sum(size_bytes), 0) s from documents where status = 'UPLOADING' and storage = 'S3' and created_at > now() - interval '1 hour'`.execute(trx)).rows[0].s);
      if (used + pending + m.size > quota) throw new HttpError(413, 'QUOTA_EXCEEDED');
      try {
        return (await sql<any>`insert into documents (tenant_id, project_id, client_id, name, mime, size_bytes, storage, nonce_base, created_by) values (${a.tenantId}, ${m.projectId ?? null}, ${m.clientId ?? null},
          ${cleanName(m.name)}, ${m.mime ?? 'application/octet-stream'}, ${m.size}, 'S3', ${randomBytes(8)}, ${a.userId}) returning id`.execute(trx)).rows[0].id as string;
      } catch (e: any) { if (e?.code === '23503') throw new HttpError(400, 'UNKNOWN_PROJECT_OR_CLIENT'); throw e; }
    });
    const link = await store.uploadUrl({ companyId: a.tenantId, fileId: id, contentType: m.mime ?? 'application/octet-stream', size: m.size });
    return reply.code(201).send({ id, ...link });
  });

  f.post('/documents/:id/complete', { preHandler: guard({ perm: ['documents', 'create'] }) }, async (req) => {
    if (!store) throw new HttpError(404, 'EXTERNAL_STORAGE_OFF');
    const a = req.auth!; const { id } = parse(idParam, req.params);
    const row = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select name, size_bytes, created_by from documents where id = ${id} and status = 'UPLOADING' and storage = 'S3'`.execute(trx)).rows[0]);
    if (!row || row.created_by !== a.userId) throw notFound();
    const h = await store.head({ companyId: a.tenantId, fileId: id });
    // the signed Content-Length already forces the declared size; this checks the object really arrived
    if (!h.exists || h.size !== Number(row.size_bytes)) throw new HttpError(409, 'UPLOAD_INCOMPLETE');
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`update documents set status = 'READY' where id = ${id} and status = 'UPLOADING'`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'document.uploaded', entity: 'document', entityId: id, after: { name: row.name, bytes: Number(row.size_bytes), storage: 'S3' }, ip: a.ip });
    });
    return { id, name: row.name as string, sizeBytes: Number(row.size_bytes) };
  });

  f.post('/documents', { preHandler: guard({ perm: ['documents', 'create'] }), config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const a = req.auth!; const m = parse(q, req.query); const input = req.body as NodeJS.ReadableStream;
    if (!input || typeof (input as any).pipe !== 'function') throw new HttpError(415, 'OCTET_STREAM_REQUIRED');
    const quota = await storageLimit(d, a.tenantId, Number(a.license.features?.storageGb ?? DEFAULT_QUOTA_GB));
    // short transaction: reserve the row, check quota, derive the key. The upload itself runs outside any transaction.
    const maxFile = await fileLimit(d, a.tenantId, a.license.features?.maxFileMb);
    const r = await d.db.withTenant(a.tenantId, async (ctx) => {
      await lockQuota(ctx.trx, a.tenantId);
      const used = Number((await sql<any>`select coalesce(sum(size_bytes), 0) s from documents where status = 'READY'`.execute(ctx.trx)).rows[0].s);
      if (used >= quota) throw new HttpError(413, 'QUOTA_EXCEEDED');
      const nonce = randomBytes(8);
      let row: any;
      try {
        row = (await sql<any>`insert into documents (tenant_id, project_id, client_id, name, mime, nonce_base, created_by) values (${a.tenantId}, ${m.projectId ?? null}, ${m.clientId ?? null},
          ${cleanName(m.name)}, ${m.mime ?? 'application/octet-stream'}, ${nonce}, ${a.userId}) returning id`.execute(ctx.trx)).rows[0];
      } catch (e: any) { if (e?.code === '23503') throw new HttpError(400, 'UNKNOWN_PROJECT_OR_CLIENT'); throw e; } // also stops attaching to another company's project
      return { id: row.id as string, nonce, key: await ctx.fileKey(row.id), room: Math.min(quota - used, maxFile) };
    });
    const dest = path(a.tenantId, r.id); const tmp = dest + '.part'; await mkdir(join(dest, '..'), { recursive: true });
    const hash = createHash('sha256'); let seen = 0;
    const meter = new Transform({ transform(chunk, _e, cb) { seen += chunk.length; if (seen > r.room) return cb(new HttpError(413, 'QUOTA_EXCEEDED')); hash.update(chunk); cb(null, chunk); } });
    const enc = new EncryptStream(r.key, r.nonce, r.id);
    // manual wiring instead of stream.pipeline: pipeline waits for the request stream to emit 'close', which a half-sent or rejected upload never does
    const store = (): Promise<void> => new Promise((res, rej) => {
      const out = createWriteStream(tmp, { mode: 0o600 }); const src = input as any;
      const fail = (e: Error) => { src.unpipe?.(); src.destroy?.(); out.destroy(); rej(e); };
      src.on('error', fail); meter.on('error', fail); enc.on('error', fail); out.on('error', fail); out.on('finish', () => res());
      src.on('close', () => { if (!src.readableEnded) fail(new Error('aborted')); });
      src.pipe(meter).pipe(enc).pipe(out);
    });
    try { await store(); await rename(tmp, dest); }
    catch (e) { reply.header('connection', 'close'); req.raw.resume(); await rm(tmp, { force: true }); await d.db.withTenant(a.tenantId, ({ trx }) => sql`update documents set status = 'DELETED' where id = ${r.id}`.execute(trx)); throw e instanceof HttpError ? e : new HttpError(400, 'UPLOAD_FAILED'); }
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`update documents set status = 'READY', size_bytes = ${seen}, sha256 = ${hash.digest('hex')} where id = ${r.id}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'document.uploaded', entity: 'document', entityId: r.id, after: { name: cleanName(m.name), bytes: seen }, ip: a.ip });
      return reply.code(201).send({ id: r.id, name: cleanName(m.name), sizeBytes: seen });
    });
  });

  f.get('/documents', { preHandler: guard({ perm: ['documents', 'view'], allowReadOnly: true }) }, async (req) => {
    const a = req.auth!; const m = parse(list, req.query);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const rows = (await sql<any>`select id, name, mime, size_bytes, sha256, project_id, client_id, created_by, created_at from documents where status = 'READY'
        and (${m.projectId ?? null}::uuid is null or project_id = ${m.projectId ?? null}) and (${m.clientId ?? null}::uuid is null or client_id = ${m.clientId ?? null}) order by created_at desc limit 500`.execute(trx)).rows;
      const used = Number((await sql<any>`select coalesce(sum(size_bytes), 0) s from documents where status = 'READY'`.execute(trx)).rows[0].s);
      const priv = a.isOwner || (a.permissions.license ?? []).includes('view');   // the storage allowance comes from the plan: shown to those who may see the subscription
      return { usedBytes: used, quotaBytes: !priv ? null : await storageLimit(d, a.tenantId, Number(a.license.features?.storageGb ?? DEFAULT_QUOTA_GB)),
        documents: rows.map((r: any) => ({ id: r.id, name: r.name, sizeBytes: Number(r.size_bytes), sha256: r.sha256, projectId: r.project_id, clientId: r.client_id, createdAt: r.created_at })) };
    });
  });

  f.get('/documents/:id/download', { preHandler: guard({ perm: ['documents', 'view'], allowReadOnly: true }) }, async (req, reply) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    const k = await d.db.withTenant(a.tenantId, async (ctx) => {
      const r = (await sql<any>`select name, nonce_base, size_bytes, storage from documents where id = ${id} and status = 'READY'`.execute(ctx.trx)).rows[0];
      if (!r) throw notFound();
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'document.downloaded', entity: 'document', entityId: id, ip: a.ip });
      if (r.storage === 'S3') return { name: r.name as string, s3: true as const };
      return { name: r.name as string, s3: false as const, nonce: r.nonce_base as Buffer, size: Number(r.size_bytes), key: await ctx.fileKey(id) };
    });
    if (k.s3) { // ownership was just checked under RLS; the link is short-lived and the bucket stays private
      if (!store) throw new HttpError(503, 'STORAGE_UNAVAILABLE');
      const l = await store.downloadUrl({ companyId: a.tenantId, fileId: id, filename: k.name });
      return reply.header('cache-control', 'private, no-store').redirect(l.url, 302);
    }
    await stat(path(a.tenantId, id)).catch(() => { throw notFound(); });
    // always a download, never rendered by the browser: an uploaded .html can never run in our origin
    reply.header('content-type', 'application/octet-stream').header('content-length', String(k.size)).header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'").header('cache-control', 'private, no-store')
      .header('content-disposition', `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(k.name)}`);
    const dec = new DecryptStream(k.key, k.nonce, id);
    const src = createReadStream(path(a.tenantId, id)); src.on('error', (e) => dec.destroy(e)); // a tampered file aborts the response instead of delivering bad bytes
    return reply.send(src.pipe(dec));
  });

  f.delete('/documents/:id', { preHandler: guard({ perm: ['documents', 'delete'] }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); let s3 = false;
    await d.db.withTenant(a.tenantId, async ({ trx }) => {
      const gone = (await sql<any>`update documents set status = 'DELETED' where id = ${id} and status = 'READY' returning storage`.execute(trx)).rows[0];
      if (!gone) throw notFound();
      s3 = gone.storage === 'S3';
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'document.deleted', entity: 'document', entityId: id, ip: a.ip });
    });
    if (s3) await store?.remove({ companyId: a.tenantId, fileId: id }).catch((e) => req.log.error({ err: e, id }, 'object delete failed')); // the row is already hidden; a failed delete is retried by hand
    else await rm(path(a.tenantId, id), { force: true }); // the bytes are destroyed, not just hidden
    return { id };
  });
}
