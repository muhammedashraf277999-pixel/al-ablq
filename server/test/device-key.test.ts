import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { Client, activate, makePlatformAdmin, newTenant, owner, start, uniq } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });
const sign = (priv: any, challenge: string, id: string) => createSign('SHA256').update(`muhandes-device-login:${challenge}:${id}`).sign(priv).toString('base64');

describe('phone fingerprint key', () => {
  it('registers a public key, signs in with a signed one-time challenge, rejects everything else', async () => {
    const { t, c } = await newTenant(app, own); const plan = await P.post('/platform/plans', { code: 'dk-' + uniq('p'), name: 'Pro', currency: 'EGP', prices: { m3: 1, m6: 2, m12: 3 }, maxUsers: 5, features: { dashboard: true } }); await activate(P, t.id, plan.body.id);
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const bad = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    expect((await c.post('/auth/device-key/register', { publicKey: bad })).status).toBe(400);          // only EC P-256
    const reg = await c.post('/auth/device-key/register', { publicKey: spki, name: 'Pixel' }); expect(reg.status).toBe(200); const id = reg.body.keyId;
    const phone = new Client(app); const ch = await phone.post('/auth/device-key/challenge', { tenant: t.slug, keyId: id }); expect(ch.status).toBe(200);
    const ok = await phone.post('/auth/device-key/login', { cid: ch.body.cid, keyId: id, signature: sign(privateKey, ch.body.challenge, id), deviceName: 'Pixel' });
    expect(ok.status).toBe(200); expect(ok.body.accessToken).toBeTruthy(); expect(ok.body.refreshToken).toBeTruthy(); expect(ok.body.scope).toBe('full');
    expect((await phone.post('/auth/device-key/login', { cid: ch.body.cid, keyId: id, signature: sign(privateKey, ch.body.challenge, id) })).status).toBe(400);   // challenge works once
    const ch2 = await phone.post('/auth/device-key/challenge', { tenant: t.slug, keyId: id });
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    expect((await phone.post('/auth/device-key/login', { cid: ch2.body.cid, keyId: id, signature: sign(other, ch2.body.challenge, id) })).status).toBe(401);          // someone else's key
    const ch3 = await phone.post('/auth/device-key/challenge', { tenant: t.slug, keyId: id });
    expect((await phone.post('/auth/device-key/login', { cid: ch3.body.cid, keyId: id, signature: sign(privateKey, ch3.body.challenge + 'x', id) })).status).toBe(401);   // signature for another challenge
    // the key can be removed from the account like any passkey, after which it no longer works
    const list = (await c.get('/auth/passkeys')).body.passkeys; expect(list.length).toBe(1); expect((await c.del(`/auth/passkeys/${list[0].id}`)).status).toBe(200);
    const ch4 = await phone.post('/auth/device-key/challenge', { tenant: t.slug, keyId: id });
    expect((await phone.post('/auth/device-key/login', { cid: ch4.body.cid, keyId: id, signature: sign(privateKey, ch4.body.challenge, id) })).status).toBe(401);
  });
});
