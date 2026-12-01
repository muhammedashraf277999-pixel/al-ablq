import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { Client, PW, activate, makePlan, makePlatformAdmin, newTenant, owner, resetAuthState, start } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

describe('who may see the subscription', () => {
  it('the plan, dates, duration, seats and features are shown only to the owner and to people who hold the licence permission', async () => {
    const { t, c: ownerC } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 9 })).id);
    const hash = await app.deps.passwords.hash(PW); const mk = async (name: string, perms: object) => {
      const email = `${name}@${t.slug}.test`;
      await app.deps.db.withTenant(t.id, async ({ trx }) => {
        const role = (await sql<any>`insert into roles (tenant_id, name, permissions, requires_2fa) values (${t.id}, ${name}, ${JSON.stringify(perms)}::jsonb, false) returning id`.execute(trx)).rows[0].id;
        await sql`insert into users (tenant_id, email, full_name, password_hash, status, role_id, email_verified_at) values (${t.id}, ${email}, ${name}, ${hash}, 'ACTIVE', ${role}, now())`.execute(trx);
      });
      const c = new Client(app, t.slug); await resetAuthState(app, t.id, email); expect((await c.post('/auth/login', { tenant: t.slug, email, password: PW }, { csrf: false })).status).toBe(200); return c;
    };
    const staff = await mk('staff', { time: ['view', 'create'], documents: ['view'] });
    const licensor = await mk('licensor', { license: ['view'], documents: ['view'] });
    const auditor = await mk('auditor', { audit: ['view'], documents: ['view'] });

    const full = (await ownerC.get('/auth/me')).body; expect(full.license.planName).toBe('Pro'); expect(full.license.maxUsers).toBe(9); expect(full.license.expiresAt).toBeTruthy(); expect(full.license.features).toBeTruthy(); expect(full.usage.seats).toBeGreaterThanOrEqual(4);
    expect((await licensor.get('/auth/me')).body.license.planName).toBe('Pro');                                                      // the licence permission is enough
    for (const who of [staff, auditor]) {
      const me = (await who.get('/auth/me')).body;
      expect(me.license).toEqual({ state: 'ACTIVE', expiresAt: null, readOnlyUntil: null, daysLeft: null, maxUsers: 0, planName: null, features: {} });   // only "usable or not"
      expect(me.usage).toBeNull(); expect(JSON.stringify(me)).not.toMatch(/Pro|expiresAt":"/);
      expect((await who.get('/license')).status).toBe(403);                                                                           // the licence page itself is refused
    }
    // the audit trail hides subscription events from an auditor who lacks the licence permission, and shows them to the owner
    const actions = async (c: Client) => ((await c.get('/admin/audit?limit=200')).body.events as any[]).map((e) => e.action);
    expect((await actions(auditor)).some((a) => /^(subscription|license)\./.test(a))).toBe(false);
    expect(await actions(ownerC)).toContain('subscription.created');
    // the storage allowance comes from the plan: only those who may see the subscription get it
    expect((await staff.get('/documents')).body.quotaBytes).toBeNull(); expect((await ownerC.get('/documents')).body.quotaBytes).toBeGreaterThan(0);
  }, 60_000);
});
