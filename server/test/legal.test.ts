import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import { processAnnouncements } from '../src/announce.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('terms, privacy and pricing written by the platform owner', () => {
  it('are versioned, public, the same for everyone, and publishing can notify every user', async () => {
    const anon = new Client(app); const t1 = { titleAr: 'الشروط', bodyAr: 'نص\nسطر ثان', titleEn: 'Terms', bodyEn: 'Body <b>not html</b>' };
    expect((await anon.post('/platform/legal/terms', t1)).status).toBe(401);                                                  // only the platform owner writes them
    expect((await P.post('/platform/legal/terms', { titleEn: 'Only a title' })).status).toBe(400);                            // a language needs title AND text
    expect((await P.post('/platform/legal/terms', { ...t1, requireAck: true })).status).toBe(400);                            // acknowledgement needs the notification
    expect((await P.post('/platform/legal/other', t1)).status).toBe(400);
    const v1 = await P.post('/platform/legal/terms', t1); expect(v1.body).toMatchObject({ kind: 'terms', version: expect.any(Number) });
    const v2 = await P.post('/platform/legal/terms', { ...t1, titleEn: 'Terms v2' }); expect(v2.body.version).toBe(v1.body.version + 1);
    const pub = (await anon.get('/public/legal')).body; expect(pub.terms.version).toBe(v2.body.version); expect(pub.terms.titleEn).toBe('Terms v2'); expect(pub.terms.bodyEn).toBe('Body <b>not html</b>');   // plain text: the page shows it as text
    const A = (await newTenant(app, own)).c; expect((await A.get('/public/legal')).body.terms.version).toBe(v2.body.version);   // every user sees the same newest version
    const hist = (await P.get('/platform/legal')).body; expect(hist.history.filter((h: any) => h.kind === 'terms').length).toBeGreaterThanOrEqual(2);
    // publishing with notification reaches users as an announcement they must acknowledge
    const n = await P.post('/platform/legal/privacy', { titleEn: 'Privacy', bodyEn: 'We keep data isolated.', notify: true, requireAck: true }); expect(n.status).toBe(201); expect(n.body.announcementId).toBeTruthy();
    await processAnnouncements(app.deps, app.push); await processAnnouncements(app.deps, app.push);
    const mine = (await A.get('/announcements/pending')).body.announcements; expect(mine.some((x: any) => /Privacy policy updated/.test(x.title))).toBe(true);
  }, 60_000);
});
