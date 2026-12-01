import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, forbidden, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';
import { haversineM } from '../geo.js';
import { can } from '../sync.js';

const MAX_ACCURACY_M = 150;      // a fix worse than this proves nothing about being on site
const MAX_SPEED_KMH = 900;       // faster than an airliner between two punches = not a real movement
const geo = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), accuracyM: z.number().min(0).max(100000) }).strict();
const punch = z.object({ location: geo.optional() }).strict();
const siteBody = z.object({ name: z.string().trim().min(2).max(120), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), radiusM: z.number().int().min(20).max(5000) }).strict();
const profileBody = z.object({ mode: z.enum(['OFFICE', 'SITE', 'REMOTE']), siteIds: z.array(uuid).max(20) }).strict();
const range = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), userId: uuid.optional() }).strict();
const idParam = z.object({ id: uuid }).strict();

const dto = (r: any) => ({ id: r.id, userId: r.user_id, name: r.full_name ?? undefined, mode: r.mode, siteId: r.site_id, clockInAt: r.clock_in_at, clockOutAt: r.clock_out_at,
  minutes: r.clock_out_at ? Math.round((new Date(r.clock_out_at).getTime() - new Date(r.clock_in_at).getTime()) / 60000) : null, flags: r.flags });

export async function attendanceRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  // ---------------- administration ----------------
  f.get('/admin/attendance/config', { preHandler: guard({ perm: ['attendance', 'view'], allowReadOnly: true }) }, async (req) =>
    d.db.withTenant(req.auth!.tenantId, async ({ trx }) => ({
      sites: (await sql<any>`select id, name, lat, lng, radius_m, active from work_sites order by name`.execute(trx)).rows.map((s: any) => ({ id: s.id, name: s.name, lat: s.lat, lng: s.lng, radiusM: s.radius_m, active: s.active })),
      profiles: (await sql<any>`select p.user_id, p.mode, coalesce(array_agg(s.site_id) filter (where s.site_id is not null), '{}') as site_ids
        from attendance_profiles p left join attendance_profile_sites s on s.tenant_id = p.tenant_id and s.user_id = p.user_id group by p.user_id, p.mode`.execute(trx)).rows
        .map((p: any) => ({ userId: p.user_id, mode: p.mode, siteIds: p.site_ids })) })));

  f.post('/admin/attendance/sites', { preHandler: guard({ perm: ['attendance', 'edit'] }) }, async (req, reply) => {
    const a = req.auth!; const b = parse(siteBody, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      let id: string;
      try { id = (await sql<any>`insert into work_sites (tenant_id, name, lat, lng, radius_m) values (${a.tenantId}, ${b.name}, ${b.lat}, ${b.lng}, ${b.radiusM}) returning id`.execute(trx)).rows[0].id; }
      catch (e: any) { if (e?.code === '23505') throw conflict('SITE_NAME_TAKEN'); throw e; }
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'attendance.site_created', entity: 'work_site', entityId: id, after: b, ip: a.ip });
      return reply.code(201).send({ id });
    });
  });
  f.post('/admin/attendance/sites/:id/deactivate', { preHandler: guard({ perm: ['attendance', 'edit'] }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      if (!(await sql`update work_sites set active = false where id = ${id} returning id`.execute(trx)).rows.length) throw notFound();
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'attendance.site_deactivated', entity: 'work_site', entityId: id, ip: a.ip });
      return { id, active: false };
    });
  });
  f.put('/admin/attendance/profiles/:id', { preHandler: guard({ perm: ['attendance', 'edit'] }) }, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params); const b = parse(profileBody, req.body);
    if (b.mode !== 'REMOTE' && !b.siteIds.length) throw new HttpError(400, 'SITE_REQUIRED', 'office and site staff need at least one work site');
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      if (!(await sql`select 1 from users where id = ${id}`.execute(trx)).rows.length) throw notFound();
      if (b.siteIds.length) { const ok = (await sql<any>`select count(*) c from work_sites where id = any(${b.siteIds}::uuid[]) and active`.execute(trx)).rows[0].c; if (Number(ok) !== new Set(b.siteIds).size) throw new HttpError(400, 'UNKNOWN_SITE'); }
      await sql`insert into attendance_profiles (tenant_id, user_id, mode) values (${a.tenantId}, ${id}, ${b.mode}) on conflict (tenant_id, user_id) do update set mode = excluded.mode, updated_at = now()`.execute(trx);
      await sql`delete from attendance_profile_sites where user_id = ${id}`.execute(trx);
      for (const s of new Set(b.siteIds)) await sql`insert into attendance_profile_sites (tenant_id, user_id, site_id) values (${a.tenantId}, ${id}, ${s})`.execute(trx);
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'attendance.profile_set', entity: 'user', entityId: id, after: b, ip: a.ip });
      return { userId: id, ...b };
    });
  });

  // ---------------- punching ----------------
  // Time is always the database clock. The browser's clock is never read, so changing the phone's date does nothing.
  async function context(trx: any, a: { tenantId: string; userId: string }) {
    const p = (await sql<any>`select mode from attendance_profiles where user_id = ${a.userId}`.execute(trx)).rows[0];
    if (!p) throw new HttpError(409, 'NO_ATTENDANCE_PROFILE', 'ask your administrator to set your work mode');
    const sites = (await sql<any>`select s.id, s.name, s.lat, s.lng, s.radius_m from attendance_profile_sites ps join work_sites s on s.id = ps.site_id and s.tenant_id = ps.tenant_id
      where ps.user_id = ${a.userId} and s.active`.execute(trx)).rows as { id: string; name: string; lat: number; lng: number; radius_m: number }[];
    return { mode: p.mode as 'OFFICE' | 'SITE' | 'REMOTE', sites };
  }
  function nearest(ctx: { sites: any[] }, g: { lat: number; lng: number }) {
    let best: { site: any; dist: number } | null = null;
    for (const s of ctx.sites) { const dist = haversineM(g, s); if (!best || dist < best.dist) best = { site: s, dist }; }
    return best;
  }

  f.post('/attendance/clock-in', { preHandler: guard(), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const a = req.auth!; const { location } = parse(punch, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const c = await context(trx, a); const flags: string[] = []; let siteId: string | null = null;
      if (c.mode !== 'REMOTE') {
        if (!location) throw new HttpError(400, 'LOCATION_REQUIRED');
        if (location.accuracyM > MAX_ACCURACY_M) throw new HttpError(400, 'LOW_ACCURACY');
        if (!c.sites.length) throw new HttpError(409, 'NO_SITE_ASSIGNED');
        const n = nearest(c, location)!;
        if (n.dist > n.site.radius_m) throw new HttpError(403, 'OUTSIDE_WORK_AREA', `about ${Math.round(n.dist / 10) * 10} m from ${n.site.name}`);
        siteId = n.site.id;
      } else if (location && location.accuracyM > MAX_ACCURACY_M) flags.push('LOW_ACCURACY');
      const last = (await sql<any>`select clock_out_at, out_lat, out_lng from attendance_records where user_id = ${a.userId} and clock_out_at is not null and out_lat is not null order by clock_in_at desc limit 1`.execute(trx)).rows[0];
      if (last && location) {
        const hours = Math.max((Date.now() - new Date(last.clock_out_at).getTime()) / 3_600_000, 1 / 60);
        if (haversineM(location, { lat: last.out_lat, lng: last.out_lng }) / 1000 / hours > MAX_SPEED_KMH) flags.push('IMPOSSIBLE_TRAVEL');
      }
      let r: any;
      try {
        r = (await sql<any>`insert into attendance_records (tenant_id, user_id, mode, site_id, in_lat, in_lng, in_accuracy_m, in_ip, flags)
          values (${a.tenantId}, ${a.userId}, ${c.mode}, ${siteId}, ${location?.lat ?? null}, ${location?.lng ?? null}, ${location ? Math.round(location.accuracyM) : null}, ${a.ip}, ${flags}::text[]) returning *`.execute(trx)).rows[0];
      } catch (e: any) { if (e?.code === '23505') throw conflict('ALREADY_CLOCKED_IN'); throw e; }
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'attendance.clock_in', entity: 'attendance', entityId: r.id, after: { mode: c.mode, flags }, ip: a.ip });
      return reply.code(201).send(dto(r));
    });
  });

  f.post('/attendance/clock-out', { preHandler: guard(), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const a = req.auth!; const { location } = parse(punch, req.body);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const open = (await sql<any>`select * from attendance_records where user_id = ${a.userId} and clock_out_at is null for update`.execute(trx)).rows[0];
      if (!open) throw conflict('NOT_CLOCKED_IN');
      const c = await context(trx, a); const flags: string[] = [...open.flags];
      if (c.mode !== 'REMOTE') {
        if (!location) throw new HttpError(400, 'LOCATION_REQUIRED');
        const n = c.sites.length ? nearest(c, location) : null;
        // leaving first and tapping later is common, so an away-from-site clock-out is allowed but visible to the manager
        if (location.accuracyM > MAX_ACCURACY_M || !n || n.dist > n.site.radius_m) flags.push('OUT_OF_AREA');
      }
      const r = (await sql<any>`update attendance_records set clock_out_at = now(), out_lat = ${location?.lat ?? null}, out_lng = ${location?.lng ?? null},
        out_accuracy_m = ${location ? Math.round(location.accuracyM) : null}, out_ip = ${a.ip}, flags = ${[...new Set(flags)]}::text[] where id = ${open.id} returning *`.execute(trx)).rows[0];
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'attendance.clock_out', entity: 'attendance', entityId: r.id, after: { flags: r.flags }, ip: a.ip });
      return dto(r);
    });
  });

  f.get('/attendance/me', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!;
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      const rows = (await sql<any>`select * from attendance_records where user_id = ${a.userId} order by clock_in_at desc limit 31`.execute(trx)).rows;
      const prof = (await sql<any>`select mode from attendance_profiles where user_id = ${a.userId}`.execute(trx)).rows[0];
      return { mode: prof?.mode ?? null, open: rows.find((r: any) => !r.clock_out_at) ? dto(rows.find((r: any) => !r.clock_out_at)) : null, records: rows.map(dto), serverTime: new Date().toISOString() };
    });
  });

  // Managers see everyone; everybody else sees only themselves.
  f.get('/attendance', { preHandler: guard({ allowReadOnly: true }) }, async (req) => {
    const a = req.auth!; const q = parse(range, req.query); const all = can(a, 'attendance', 'view');
    if (q.userId && q.userId !== a.userId && !all) throw forbidden('PERMISSION_DENIED');
    const who = all ? (q.userId ?? null) : a.userId;
    return d.db.withTenant(a.tenantId, async ({ trx }) => ({ records: (await sql<any>`select r.*, u.full_name from attendance_records r join users u on u.id = r.user_id and u.tenant_id = r.tenant_id
      where (${who}::uuid is null or r.user_id = ${who}) and r.clock_in_at >= coalesce(${q.from ?? null}::date, now() - interval '31 days')
        and r.clock_in_at < coalesce(${q.to ?? null}::date + 1, now() + interval '1 day') order by r.clock_in_at desc limit 1000`.execute(trx)).rows.map(dto) }));
  });
}
