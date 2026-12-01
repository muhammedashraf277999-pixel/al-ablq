import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generateKeyPairSync } from 'node:crypto';
import { sql } from 'kysely';
import { Client, activate, makePlan, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('Android push (FCM)', () => {
  it('is off without credentials; with them each notification reaches the user\'s phones, dead tokens are removed, tokens validate', async () => {
    const { t, c } = await newTenant(app, own); const sub = await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
    expect(app.push.enabled).toBe(false);
    const good = 'good-token-' + 'x'.repeat(30), dead = 'dead-token-' + 'y'.repeat(30);
    expect((await c.post('/me/push-token', { token: 'short' })).status).toBe(400);
    expect((await c.post('/me/push-token', { token: good })).status).toBe(200); expect((await c.post('/me/push-token', { token: good })).status).toBe(200); expect((await c.post('/me/push-token', { token: dead })).status).toBe(200);
    const calls: { url: string; body: any; auth?: string }[] = [];
    app.push.creds = { projectId: 'demo-proj', clientEmail: 'svc@demo-proj.iam.gserviceaccount.com', privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
    app.push.fetchFn = (async (url: any, init: any) => {
      if (String(url).includes('oauth2.googleapis.com')) return new Response(JSON.stringify({ access_token: 'ACCESS', expires_in: 3600 }), { status: 200 });
      const body = JSON.parse(init.body); calls.push({ url: String(url), body, auth: init.headers.authorization });
      return new Response('{}', { status: body.message.token === dead ? 404 : 200 });
    }) as typeof fetch;
    expect((await P.post(`/platform/subscriptions/${sub.id}/extend`, { reason: 'goodwill', days: 5 })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 600));
    expect(calls).toHaveLength(2); expect(calls[0].url).toBe('https://fcm.googleapis.com/v1/projects/demo-proj/messages:send'); expect(calls[0].auth).toBe('Bearer ACCESS');
    const sent = calls.find((x) => x.body.message.token === good)!.body.message; expect(sent.notification.title).toBe('Your subscription was extended'); expect(sent.data.link).toBe('/license'); expect(sent.android.priority).toBe('HIGH');
    const left = await app.deps.db.withTenant(t.id, async ({ trx }) => (await sql<any>`select token from push_tokens`.execute(trx)).rows.map((r: any) => r.token)); expect(left).toEqual([good]);
    expect((await c.del('/me/push-token', { body: { token: good } } as any)).status).toBeLessThan(500);
  });
});
