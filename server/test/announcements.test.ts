import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { Client, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import { processAnnouncements } from '../src/announce.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });
const run = async () => { await processAnnouncements(app.deps, app.push); };
const counts = async (id: string) => Object.fromEntries((await sql<any>`select channel || ':' || status k, count(*)::int c from announcement_deliveries where announcement_id = ${id} group by 1`.execute(app.deps.db.platform)).rows.map((r: any) => [r.k, r.c]));

describe('announcements', () => {
  it('targets only the chosen company, never duplicates, tracks read/ack, and is platform-only', async () => {
    const A = await newTenant(app, own); const B = await newTenant(app, own);
    const body = { kind: 'maintenance', titleAr: 'صيانة مجدولة', titleEn: 'Planned maintenance', bodyAr: 'سيتوقف النظام قليلاً', bodyEn: 'Short downtime', audience: { type: 'tenants', tenantIds: [A.t.id] }, channels: ['in_app', 'email', 'push'], requireAck: true, tz: 'Africa/Cairo', eventAt: new Date(Date.now() + 86400000).toISOString() };
    expect((await A.c.post('/platform/announcements', body)).status).toBe(401);
    expect((await P.post('/platform/announcements', { ...body, tz: 'Mars/Base' })).status).toBe(400);
    expect((await P.post('/platform/announcements', { ...body, audience: { type: 'tenants', tenantIds: ['00000000-0000-4000-8000-000000000000'] } })).status).toBe(400);
    const r = await P.post('/platform/announcements', body); expect(r.status).toBe(201); const id = r.body.id; expect(r.body.recipients.companies).toBe(1);
    await run(); await run();                                                          // twice: still one delivery per person and channel
    const c = await counts(id); expect(c['in_app:SENT']).toBe(1); expect(c['push:FAILED']).toBe(1);   // no FCM configured in tests: said honestly, not "sent"
    expect(c['email:PENDING'] ?? 0).toBe(1);                                            // queued, not claimed as sent until the mail server accepts it
    const mine = await A.c.get('/announcements/pending'); expect(mine.body.announcements.length).toBe(1); expect(mine.body.announcements[0].title).toContain('Planned maintenance');
    expect((await B.c.get('/announcements/pending')).body.announcements.length).toBe(0);
    expect((await B.c.post(`/announcements/${id}/ack`)).status).toBe(404);
    const notes = (await A.c.get('/notifications')).body; const n = (notes.notifications ?? notes.items ?? []).find((x: any) => x.kind === 'announcement'); expect(n).toBeTruthy();
    await A.c.post('/notifications/read', {}); expect((await counts(id))['in_app:READ']).toBe(1);
    expect((await A.c.post(`/announcements/${id}/ack`)).status).toBe(200); expect((await counts(id))['in_app:ACKNOWLEDGED']).toBe(1);
    expect((await A.c.get('/announcements/pending')).body.announcements.length).toBe(0);
    const d = (await P.get(`/platform/announcements/${id}`)).body; expect(d.failures[0].last_error).toMatch(/^(PUSH_NOT_CONFIGURED|NO_DEVICE)$/);   // either is honest: no Firebase account, or no phone registered
    expect((await P.post(`/platform/announcements/${id}/cancel`)).status).toBe(200);
  });
  it('a scheduled announcement waits, and an expired one is never delivered', async () => {
    const A = await newTenant(app, own);
    const base = { kind: 'general', titleEn: 'Later', bodyEn: 'x', audience: { type: 'tenants', tenantIds: [A.t.id] }, channels: ['in_app'] };
    const later = (await P.post('/platform/announcements', { ...base, scheduledAt: new Date(Date.now() + 3600_000).toISOString() })).body.id; await run(); expect(await counts(later)).toEqual({});
    expect((await P.post(`/platform/announcements/${later}/send-now`)).status).toBe(200); await run(); expect((await counts(later))['in_app:SENT']).toBe(1);
    const exp = (await P.post('/platform/announcements', { ...base, scheduledAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 1000).toISOString() })).body.id;
    await sql`update announcements set expires_at = now() - interval '1 second' where id = ${exp}`.execute(app.deps.db.platform); await run();
    expect((await counts(exp))['in_app:FAILED']).toBe(1); expect((await A.c.get('/announcements/pending')).body.announcements.length).toBe(0);
  });
});
