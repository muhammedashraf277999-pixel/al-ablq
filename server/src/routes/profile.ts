// Company profile + brand defaults, logo, personal profile + avatar, and manual member creation.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, notFound } from '../errors.js';
import { email as emailSchema, parse, uuid } from '../validators.js';
import { audit, queueMail } from '../audit.js';
import { jsonb } from '../db.js';
import { DecryptStream, EncryptStream } from '../filecrypt.js';
import { issueOneTime } from '../onetime.js';
import { assignableRole, ensureSeat } from './admin.js';

const MAX_LOGO = 2 * 1024 * 1024, MAX_AVATAR = 1024 * 1024;
/** Only raster images, identified by their magic bytes. SVG is refused on purpose: it can carry script. */
export function sniffImage(b: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (b.length > 12 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

export const brandSettings = z.object({
  accent: z.enum(['gold', 'emerald', 'copper', 'sapphire', 'teal', 'violet', 'crimson', 'navy']).optional(),
  currency: z.enum(['EGP', 'USD', 'EUR', 'SAR', 'AED']).optional(),
  sidebar: z.enum(['midnight', 'forest', 'wine', 'slate', 'ocean']).optional(),
  digits: z.enum(['latin', 'arabic']).optional(),
  font: z.enum(['plex', 'cairo', 'tajawal', 'almarai', 'kufi']).optional(),
  lang: z.enum(['ar', 'en']).optional(),
  weekStart: z.number().int().min(0).max(6).optional(),
  contractTemplate: z.string().max(8000).optional(), // text with {{placeholders}}, filled in by the contract page
}).strict();
const profilePatch = z.object({ displayName: z.string().trim().min(2).max(120).optional(), vision: z.string().trim().max(1000).optional(), goals: z.string().trim().max(2000).optional(),
  settings: brandSettings.optional() }).strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');
const meBody = z.object({ fullName: z.string().trim().min(2).max(120).optional(), jobTitle: z.string().trim().max(80).optional(), department: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(30).regex(/^[0-9+\-() ]*$/).optional() }).strict().refine((b) => Object.keys(b).length > 0, 'nothing to change');
const addMember = z.object({ email: emailSchema, fullName: z.string().trim().min(2).max(120), roleId: uuid, jobTitle: z.string().trim().max(80).optional(), department: z.string().trim().max(80).optional() }).strict();
const idParam = z.object({ id: uuid }).strict();

export async function profileRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  f.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_LOGO }, (_r, body, done) => done(null, body));
  const brandPath = (t: string) => join(d.cfg.STORAGE_DIR, t, 'brand', 'logo.enc');
  const avatarPath = (t: string, u: string) => join(d.cfg.STORAGE_DIR, t, 'avatars', u + '.enc');

  async function store(path: string, key: Buffer, nonce: Buffer, id: string, data: Buffer) {
    await mkdir(join(path, '..'), { recursive: true }); const tmp = path + '.part';
    try { await pipeline(Readable.from([data]), new EncryptStream(key, nonce, id), createWriteStream(tmp, { mode: 0o600 })); await rename(tmp, path); }
    catch (e) { await rm(tmp, { force: true }); throw e; }
  }
  const sendImage = (reply: any, path: string, key: Buffer, nonce: Buffer, id: string, mime: string, version: number) => {
    reply.header('content-type', mime).header('x-content-type-options', 'nosniff').header('content-security-policy', "sandbox; default-src 'none'").header('cache-control', 'private, max-age=300').header('etag', `"${version}"`);
    const dec = new DecryptStream(key, nonce, id); const src = createReadStream(path); src.on('error', (e) => dec.destroy(e));
    return reply.send(src.pipe(dec));
  };

  // ---------- company profile ----------
  f.get('/settings/profile', { preHandler: guard({ allowReadOnly: true }) }, async (req) =>
    d.db.withTenant(req.auth!.tenantId, async ({ trx }) => {
      const r = (await sql<any>`select display_name, vision, goals, settings, logo_mime is not null as has_logo, logo_version from tenant_profile`.execute(trx)).rows[0];
      return { displayName: r?.display_name ?? null, vision: r?.vision ?? null, goals: r?.goals ?? null, settings: r?.settings ?? {}, hasLogo: !!r?.has_logo, logoVersion: r?.logo_version ?? 0 };
    }));
  f.patch('/settings/profile', { preHandler: guard({ perm: ['settings', 'edit'] }) }, async (req) => {
    const a = req.auth!; const b = parse(profilePatch, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      await sql`insert into tenant_profile (tenant_id) values (${a.tenantId}) on conflict (tenant_id) do nothing`.execute(trx);
      const cur = (await sql<any>`select settings from tenant_profile for update`.execute(trx)).rows[0];
      const merged = b.settings ? { ...cur.settings, ...b.settings } : cur.settings;
      await sql`update tenant_profile set display_name = coalesce(${b.displayName ?? null}, display_name), vision = coalesce(${b.vision ?? null}, vision), goals = coalesce(${b.goals ?? null}, goals),
        settings = ${jsonb(merged)}, updated_at = now()`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'settings.profile_updated', after: { ...b, vision: b.vision ? '…' : undefined, goals: b.goals ? '…' : undefined }, ip: a.ip });
      return { ok: true };
    });
  });
  f.post('/settings/logo', { preHandler: guard({ perm: ['settings', 'edit'] }), config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
    const a = req.auth!; const data = req.body as Buffer;
    if (!Buffer.isBuffer(data)) throw new HttpError(415, 'OCTET_STREAM_REQUIRED');
    if (data.length > MAX_LOGO) throw new HttpError(413, 'IMAGE_TOO_LARGE');
    const mime = sniffImage(data); if (!mime) throw new HttpError(400, 'UNSUPPORTED_IMAGE');
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const nonce = randomBytes(8); await store(brandPath(a.tenantId), await ctx.fileKey('logo:' + a.tenantId), nonce, 'logo:' + a.tenantId, data);
      await sql`insert into tenant_profile (tenant_id, logo_mime, logo_nonce, logo_version) values (${a.tenantId}, ${mime}, ${nonce}, 1)
        on conflict (tenant_id) do update set logo_mime = excluded.logo_mime, logo_nonce = excluded.logo_nonce, logo_version = tenant_profile.logo_version + 1, updated_at = now()`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'settings.logo_changed', ip: a.ip });
      return { ok: true };
    });
  });
  f.delete('/settings/logo', { preHandler: guard({ perm: ['settings', 'edit'] }) }, async (req) => {
    const a = req.auth!;
    await d.db.withTenant(a.tenantId, async ({ trx }) => { await sql`update tenant_profile set logo_mime = null, logo_nonce = null, logo_version = logo_version + 1 where tenant_id = ${a.tenantId}`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'settings.logo_removed', ip: a.ip }); });
    await rm(brandPath(a.tenantId), { force: true }); return { ok: true };
  });
  f.get('/brand/logo', { preHandler: guard({ allowReadOnly: true, allowLocked: true }) }, async (req, reply) => {
    const a = req.auth!;
    const r = await d.db.withTenant(a.tenantId, async (ctx) => { const x = (await sql<any>`select logo_mime, logo_nonce, logo_version from tenant_profile where logo_mime is not null`.execute(ctx.trx)).rows[0];
      return x ? { x, key: await ctx.fileKey('logo:' + a.tenantId) } : null; });
    if (!r) throw notFound();
    return sendImage(reply, brandPath(a.tenantId), r.key, r.x.logo_nonce, 'logo:' + a.tenantId, r.x.logo_mime, r.x.logo_version);
  });

  // ---------- personal profile ----------
  f.patch('/me/profile', { preHandler: guard() }, async (req) => {
    const a = req.auth!; const b = parse(meBody, req.body);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const phone = b.phone === undefined ? undefined : b.phone ? await ctx.encrypt('phone', b.phone) : null;
      await sql`update users set full_name = coalesce(${b.fullName ?? null}, full_name), job_title = coalesce(${b.jobTitle ?? null}, job_title), department = coalesce(${b.department ?? null}, department),
        phone_enc = ${phone === undefined ? sql`phone_enc` : phone} where id = ${a.userId}`.execute(ctx.trx);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'user.profile_updated', entity: 'user', entityId: a.userId, ip: a.ip });
      return { ok: true };
    });
  });
  f.post('/me/avatar', { preHandler: guard(), config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
    const a = req.auth!; const data = req.body as Buffer;
    if (!Buffer.isBuffer(data)) throw new HttpError(415, 'OCTET_STREAM_REQUIRED');
    if (data.length > MAX_AVATAR) throw new HttpError(413, 'IMAGE_TOO_LARGE');
    const mime = sniffImage(data); if (!mime) throw new HttpError(400, 'UNSUPPORTED_IMAGE');
    return d.db.withTenant(a.tenantId, async (ctx) => {
      const nonce = randomBytes(8); await store(avatarPath(a.tenantId, a.userId), await ctx.fileKey('avatar:' + a.userId), nonce, 'avatar:' + a.userId, data);
      await sql`insert into user_avatars (tenant_id, user_id, mime, nonce) values (${a.tenantId}, ${a.userId}, ${mime}, ${nonce})
        on conflict (tenant_id, user_id) do update set mime = excluded.mime, nonce = excluded.nonce, version = user_avatars.version + 1`.execute(ctx.trx);
      return { ok: true };
    });
  });
  f.delete('/me/avatar', { preHandler: guard() }, async (req) => {
    const a = req.auth!; await d.db.withTenant(a.tenantId, ({ trx }) => sql`delete from user_avatars where user_id = ${a.userId}`.execute(trx));
    await rm(avatarPath(a.tenantId, a.userId), { force: true }); return { ok: true };
  });
  f.get('/users/:id/avatar', { preHandler: guard({ allowReadOnly: true }) }, async (req, reply) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    const r = await d.db.withTenant(a.tenantId, async (ctx) => { const x = (await sql<any>`select mime, nonce, version from user_avatars where user_id = ${id}`.execute(ctx.trx)).rows[0]; return x ? { x, key: await ctx.fileKey('avatar:' + id) } : null; });
    if (!r) throw notFound();
    return sendImage(reply, avatarPath(a.tenantId, id), r.key, r.x.nonce, 'avatar:' + id, r.x.mime, r.x.version);
  });

  // ---------- add a member by hand ----------
  // No password is chosen for them: they receive a 3-day link to set their own, which also proves their mailbox works.
  f.post('/admin/users', { preHandler: guard({ perm: ['users', 'create'] }), config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req, reply) => {
    const a = req.auth!; const b = parse(addMember, req.body);
    return d.db.withTenant(a.tenantId, async (ctx) => {
      await assignableRole(ctx, a, b.roleId); await ensureSeat(d, ctx);
      const hash = await d.passwords.hash(randomBytes(24).toString('base64url') + 'aA1!');
      let id: string;
      try {
        id = (await sql<{ id: string }>`insert into users (tenant_id, email, full_name, password_hash, status, role_id, job_title, department, decided_by, decided_at)
          values (${a.tenantId}, ${b.email}, ${b.fullName}, ${hash}, 'ACTIVE', ${b.roleId}, ${b.jobTitle ?? null}, ${b.department ?? null}, ${a.userId}, now()) returning id`.execute(ctx.trx)).rows[0].id;
      } catch (e: any) { if (e?.code === '23505') throw conflict('EMAIL_TAKEN'); throw e; }
      const token = await issueOneTime(ctx, id, 'reset_password', 3 * 24 * 60);
      await queueMail(ctx.trx, a.tenantId, b.email, 'You were added to your company on Muhandes Manager', `This link works once and expires in 3 days. Set your password to start:\n${d.cfg.APP_URL}/reset-password?token=${token}`);
      await audit(ctx.trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'user.created_manually', entity: 'user', entityId: id, after: { roleId: b.roleId }, ip: a.ip });
      return reply.code(201).send({ id });
    });
  });
}
