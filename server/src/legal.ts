// Terms of use, privacy policy and pricing notes: written in Studio, shown to everyone (public pages, every user's account, the apps) from the same newest version.
// Publishing can also tell every user: it creates an in-app announcement (optionally "must acknowledge"), tracked like any other announcement.
import { sql } from 'kysely';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import { audit } from './audit.js';
import { HttpError } from './errors.js';
import { parse } from './validators.js';

const KINDS = ['terms', 'privacy', 'pricing'] as const; const kindParam = z.object({ kind: z.enum(KINDS) }).strict();
const text = (n: number) => z.string().max(n).transform((s) => s.trim()).optional();
const publishBody = z.object({ titleAr: text(160), titleEn: text(160), bodyAr: text(40_000), bodyEn: text(40_000), notify: z.boolean().default(false), requireAck: z.boolean().default(false) }).strict()
  .refine((b) => (b.titleAr && b.bodyAr) || (b.titleEn && b.bodyEn), 'write at least one language completely (title and text)')
  .refine((b) => !b.requireAck || b.notify, 'acknowledgement needs the notification');
const NAMES: Record<(typeof KINDS)[number], { ar: string; en: string }> = { terms: { ar: 'شروط الاستخدام', en: 'Terms of use' }, privacy: { ar: 'سياسة الخصوصية', en: 'Privacy policy' }, pricing: { ar: 'الأسعار', en: 'Pricing' } };
const shape = (r: any) => (r ? { kind: r.kind, version: r.version, titleAr: r.title_ar, titleEn: r.title_en, bodyAr: r.body_ar, bodyEn: r.body_en, publishedAt: r.published_at } : null);

async function current(d: Deps) {
  const rows = (await sql<any>`select distinct on (kind) * from legal_documents order by kind, version desc`.execute(d.db.platform)).rows;
  return Object.fromEntries(KINDS.map((k) => [k, shape(rows.find((r: any) => r.kind === k))]));
}

/** No sign-in needed: these are the public pages, and the same text appears inside every user's account. */
export function legalPublicRoutes(f: FastifyInstance, d: Deps) {
  f.get('/public/legal', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (_req, reply) => reply.header('cache-control', 'no-cache').send(await current(d)));   // always the newest version
}

type PGuard = { preHandler: (req: FastifyRequest, r: FastifyReply) => Promise<void> };
export function platformLegalRoutes(f: FastifyInstance, d: Deps, g: PGuard) {
  const db = d.db.platform;
  f.get('/platform/legal', g, async () => ({ current: await current(d), history: (await sql<any>`select kind, version, title_en, title_ar, published_at, announcement_id from legal_documents order by published_at desc limit 60`.execute(db)).rows }));
  f.post('/platform/legal/:kind', g, async (req, reply) => {
    const { kind } = parse(kindParam, req.params); const b = parse(publishBody, req.body); const adminId = req.platformAuth!.adminId;
    let id: string, version: number;
    try {
      const r = (await sql<any>`insert into legal_documents (kind, version, title_ar, title_en, body_ar, body_en, published_by) values (${kind}, coalesce((select max(version) from legal_documents where kind = ${kind}), 0) + 1, ${b.titleAr ?? null}, ${b.titleEn ?? null}, ${b.bodyAr ?? null}, ${b.bodyEn ?? null}, ${adminId}) returning id, version`.execute(db)).rows[0];
      id = r.id; version = r.version;
    } catch (e: any) { if (e?.code === '23505') throw new HttpError(409, 'VERSION_CONFLICT'); throw e; }   // two admins publishing at the same instant: one of them retries
    let announcementId: string | null = null;
    if (b.notify) {   // tell every user: an in-app announcement the worker delivers to everyone; with requireAck it stays until they press "I understand"
      const n = NAMES[kind];
      announcementId = (await sql<{ id: string }>`insert into announcements (kind, title_ar, title_en, body_ar, body_en, audience, channels, priority, scheduled_at, tz, require_ack, status, created_by)
        values ('policy', ${`تم تحديث ${n.ar}`}, ${`${n.en} updated`}, ${'اطّلع على النسخة الجديدة من الإعدادات ← القانونية.'}, ${'Read the new version in Settings > Legal.'}, '{"type":"all"}'::jsonb, ${['in_app']}, 'normal', now(), 'UTC', ${b.requireAck}, 'SCHEDULED', ${adminId}) returning id`.execute(db)).rows[0].id;
      await sql`update legal_documents set announcement_id = ${announcementId} where id = ${id}`.execute(db);
    }
    await audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: adminId, action: 'legal.published', entity: 'legal_document', entityId: id, after: { kind, version, notified: b.notify, requireAck: b.requireAck }, ip: req.ip });
    return reply.code(201).send({ kind, version, announcementId });
  });
}
