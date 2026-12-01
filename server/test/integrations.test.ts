import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import pg from 'pg';
import { sql } from 'kysely';
import { Client, makePlatformAdmin, newTenant, owner, uniq } from './helpers.js';
import { setTxtLookup, dnsRecords } from '../src/integrations.js';
import { deliverOutbox } from '../src/mailer.js';
import { buildApp } from '../src/app.js';
import { forgetMailConfig } from '../src/mailconf.js';
import { cfg } from './helpers.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await buildApp({ ...cfg, INTEGRATIONS_NS: '_it' } as any);   // provider settings live under their own keys: other test files share this database
   own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { setTxtLookup(async () => []); await sql`delete from integrations where key in ('mail_it', 'mail_webhook_it', 'push_it')`.execute(app.deps.db.platform); await app.close(); await own.end(); });
const sign = (secret: string, body: string) => ({ 'content-type': 'application/json', 'x-muhandes-signature': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') });
const hook = (path: string, body: unknown, headers: Record<string, string>) => app.fastify.inject({ method: 'POST', url: app.deps.cfg.API_PREFIX + path, payload: JSON.stringify(body), headers });

describe('mail provider', () => {
  it('saves the provider, never returns the password, and reports a real connection result', async () => {
    const body = { host: '127.0.0.1', port: 1, secure: false, user: 'u', password: 'S3cret-Pass-Value', from: 'Muhandes Manager <no-reply@example.test>', confirm: true };
    expect((await P.put('/platform/integrations/mail', { ...body, confirm: false })).status).toBe(400);
    expect((await P.put('/platform/integrations/mail', { ...body, host: 'bad host!' })).status).toBe(400);
    expect((await P.put('/platform/integrations/mail', body)).status).toBe(200);
    const g = await P.get('/platform/integrations'); expect(JSON.stringify(g.body)).not.toContain('S3cret-Pass-Value'); expect(g.body.mail).toMatchObject({ source: 'db', configured: true, passwordSet: true });
    const raw = (await sql<any>`select secret_enc from integrations where key = 'mail_it'`.execute(app.deps.db.platform)).rows[0].secret_enc as Buffer; expect(raw.toString('latin1')).not.toContain('S3cret');   // sealed at rest
    const t = await P.post('/platform/integrations/mail/test', {}); expect(t.body).toMatchObject({ ok: false, step: 'connect' });   // nothing listens on port 1: said honestly
    const c = (await newTenant(app, own)).c; expect((await c.get('/platform/integrations')).status).toBe(401);
    await P.del('/platform/integrations/mail', { body: { confirm: true } } as any); forgetMailConfig();   // the database is shared by parallel test files: leave no provider behind
  });
  it('mail to a suppressed address is never attempted', async () => {
    const to = `gone-${uniq()}@x.test`; await P.post('/platform/mail/suppressions', { email: to });
    await sql`insert into email_outbox (tenant_id, to_email, subject, body) values (null, ${to}, 's', 'b')`.execute(app.deps.db.platform);
    forgetMailConfig(); const app2 = await buildApp({ ...cfg, INTEGRATIONS_NS: '_it', SMTP_URL: 'smtp://127.0.0.1:1' } as any);   // an app of its own with a provider in its environment: no shared state
    const r = await deliverOutbox(app2.deps, new Date(), `^${to.replace(/[.+]/g, '\\$&')}$`); expect(r).toEqual({ sent: 0, failed: 1 });
    expect((await sql<any>`select last_error from email_outbox where to_email = ${to}`.execute(app.deps.db.platform)).rows[0].last_error).toBe('SUPPRESSED'); await app2.close(); forgetMailConfig();
  });
});

describe('mobile push', () => {
  it('accepts only a real service account, seals the private key, and says honestly when Google cannot be reached', async () => {
    const { generateKeyPairSync } = await import('node:crypto'); const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const sa = (o: object = {}) => JSON.stringify({ type: 'service_account', project_id: 'demo-proj', client_email: 'svc@demo-proj.iam.gserviceaccount.com', private_key: pem, ...o });
    expect((await P.put('/platform/integrations/push', { serviceAccountJson: 'x'.repeat(60), confirm: true })).status).toBe(400);
    expect((await P.put('/platform/integrations/push', { serviceAccountJson: sa({ private_key: 'not a key' }), confirm: true })).body.error.code).toBe('BAD_PRIVATE_KEY');
    expect((await P.put('/platform/integrations/push', { serviceAccountJson: sa({ type: 'user' }), confirm: true })).body.error.code).toBe('NOT_A_SERVICE_ACCOUNT');
    try {
      expect((await P.put('/platform/integrations/push', { serviceAccountJson: sa(), confirm: true })).status).toBe(200);
      const g = await P.get('/platform/integrations'); expect(g.body.push).toMatchObject({ configured: true, source: 'studio', projectId: 'demo-proj' }); expect(JSON.stringify(g.body)).not.toContain('PRIVATE KEY'); expect(g.body.services.length).toBeGreaterThanOrEqual(5);
      const raw = (await sql<any>`select secret_enc from integrations where key = 'push_it'`.execute(app.deps.db.platform)).rows[0].secret_enc as Buffer; expect(raw.toString('latin1')).not.toContain('PRIVATE KEY');
    } finally { expect((await P.del('/platform/integrations/push', { body: { confirm: true } } as any)).status).toBe(200); }   // shared database: leave nothing behind
    expect((await P.get('/platform/integrations')).body.push.configured).toBe(false);
  });
});

describe('sending domains and DNS', () => {
  it('generates DKIM, checks real records, and only verifies when ownership and DKIM are published', async () => {
    const domain = `${uniq('mail')}.example.test`; const r = await P.post('/platform/mail/domains', { domain }); expect(r.status).toBe(201);
    expect((await P.post('/platform/mail/domains', { domain })).status).toBe(409); expect((await P.post('/platform/mail/domains', { domain: 'not a domain' })).status).toBe(400);
    const dom = (await P.get('/platform/mail/domains')).body.domains.find((x: any) => x.id === r.body.id); const rec = Object.fromEntries(dom.records.map((x: any) => [x.key, x]));
    expect(rec.dkim.value).toMatch(/^v=DKIM1; k=rsa; p=MII/); expect(JSON.stringify(dom)).not.toContain('PRIVATE KEY');
    setTxtLookup(async () => []); expect((await P.post(`/platform/mail/domains/${r.body.id}/check`)).body.status).toBe('FAILED');
    setTxtLookup(async (n) => (n === rec.ownership.name ? [rec.ownership.value] : []));   expect((await P.post(`/platform/mail/domains/${r.body.id}/check`)).body.status).toBe('FAILED');   // DKIM missing
    setTxtLookup(async (n) => (n === rec.ownership.name ? [rec.ownership.value] : n === rec.dkim.name ? [rec.dkim.value] : []));
    const ok = (await P.post(`/platform/mail/domains/${r.body.id}/check`)).body; expect(ok.status).toBe('VERIFIED'); expect(ok.checks.spf.ok).toBe(false); expect(ok.checks.dmarc.ok).toBe(false);
    expect((await P.del(`/platform/mail/domains/${r.body.id}`, { body: { confirm: true } } as any)).status).toBe(200);
    expect(dnsRecords({ domain: 'a.test', selector: 's', dkim_public: 'K', verify_token: 't' }, 'spf.provider.test').find((x) => x.key === 'spf')!.value).toBe('v=spf1 include:spf.provider.test ~all');
  });
});

describe('provider webhooks', () => {
  it('rejects anything not signed, suppresses hard bounces, and resolves inbound mail by OUR domain record', async () => {
    expect((await hook('/webhooks/mail/events', { events: [] }, { 'content-type': 'application/json' })).statusCode).toBe(503);   // no secret created yet
    const secret = (await P.post('/platform/integrations/mail-webhook/rotate', { confirm: true })).body.secret; expect(secret.length).toBeGreaterThan(30);
    const bad = await hook('/webhooks/mail/events', { events: [] }, { 'content-type': 'application/json', 'x-muhandes-signature': 'sha256=' + 'a'.repeat(64) }); expect(bad.statusCode).toBe(401);
    const em = `bounce-${uniq()}@x.test`; const ev = { events: [{ type: 'bounce', email: em, permanent: true }, { type: 'bounce', email: `soft-${em}`, permanent: false }, { type: 'complaint', email: `c-${em}` }] };
    const ok = await hook('/webhooks/mail/events', ev, sign(secret, JSON.stringify(ev))); expect(ok.statusCode).toBe(200); expect(JSON.parse(ok.body).suppressed).toBe(2);
    const list = (await P.get('/platform/mail/suppressions')).body.suppressions.map((x: any) => x.email); expect(list).toContain(em); expect(list).not.toContain(`soft-${em}`);
    // inbound: the company comes from the verified domain record
    const { t } = await newTenant(app, own); const domain = `${uniq('in')}.example.test`; const d = await P.post('/platform/mail/domains', { domain, purpose: 'company', tenantId: t.id });
    const mail = { messageId: '<m1@x>', to: `support@${domain}`, from: 'client@x.test', subject: 'Hi', text: 'hello' };
    expect((await hook('/webhooks/mail/inbound', mail, sign(secret, JSON.stringify(mail)))).statusCode).toBe(404);   // not verified yet
    await sql`update mail_domains set status = 'VERIFIED' where id = ${d.body.id}`.execute(app.deps.db.platform);
    const first = await hook('/webhooks/mail/inbound', mail, sign(secret, JSON.stringify(mail))); expect(JSON.parse(first.body).stored).toBe(true);
    expect(JSON.parse((await hook('/webhooks/mail/inbound', mail, sign(secret, JSON.stringify(mail)))).body).stored).toBe(false);   // same message twice = once
    const m = (await P.get('/platform/mail/inbound')).body.messages.find((x: any) => x.to_addr === mail.to); expect(m.tenant_id).toBe(t.id);
    const evil = { ...mail, messageId: '<m2@x>', to: `x@${domain}`, subject: 'tenant_id=other' }; expect(JSON.parse((await hook('/webhooks/mail/inbound', evil, sign(secret, JSON.stringify(evil)))).body).stored).toBe(true);
  });
});

describe('Deployment Center', () => {
  it('production only gets what ran on staging, needs every check, a second approver, and keeps rollback in the record', async () => {
    const P2 = (await makePlatformAdmin(app, own)).c; const v = `9.${Date.now() % 100000}.0`;
    const prod = (await P.post('/platform/releases', { version: v, environment: 'production', notes: 'x' })).body.id; const ck = { testsPassed: true, backupTaken: true, migrationsBackwardCompatible: true, rollbackPlanWritten: true };
    expect((await P.post(`/platform/releases/${prod}/approve`, { checks: { ...ck, backupTaken: false }, confirm: true })).status).toBe(400);
    expect((await P.post(`/platform/releases/${prod}/approve`, { checks: ck, confirm: true })).body.error.code).toBe('STAGING_FIRST');
    const stg = (await P.post('/platform/releases', { version: v, environment: 'staging' })).body.id; expect((await P.post(`/platform/releases/${stg}/approve`, { checks: ck, confirm: true })).status).toBe(200);
    expect((await P.post(`/platform/releases/${stg}/deployed`, { confirm: true })).status).toBe(200);
    expect((await P.post(`/platform/releases/${prod}/approve`, { checks: ck, confirm: true })).body.error.code).toBe('SECOND_APPROVER_REQUIRED');
    expect((await P2.post(`/platform/releases/${prod}/approve`, { checks: ck, confirm: true })).status).toBe(200);
    expect((await P.post(`/platform/releases/${prod}/deployed`, { confirm: true })).status).toBe(200);
    expect((await P.get(`/platform/releases/${prod}/runbook`)).body.runbook).toContain('migrate-all');
    expect((await P.post(`/platform/releases/${prod}/rollback`, { reason: 'p95 doubled', confirm: true })).body.status).toBe('ROLLED_BACK');
    expect((await P.post(`/platform/releases/${prod}/rollback`, { reason: 'again', confirm: true })).status).toBe(409);
  });
});

describe('maintenance windows, status page, usage and quotas', () => {
  it('validates windows, shows the public status, and reports usage with quotas but no invented prices', async () => {
    const soon = new Date(Date.now() + 3600_000).toISOString(); const later = new Date(Date.now() + 7200_000).toISOString();
    expect((await P.post('/platform/maintenance', { startsAt: later, endsAt: soon, messageEn: 'x' })).status).toBe(400);
    const w = await P.post('/platform/maintenance', { startsAt: soon, endsAt: later, messageAr: 'صيانة', messageEn: 'Planned work' }); expect(w.status).toBe(201);
    const st = await app.fastify.inject({ method: 'GET', url: '/status.json' }); expect(st.statusCode).toBe(200); expect(JSON.parse(st.body).upcoming.some((u: any) => u.messageEn === 'Planned work')).toBe(true);
    const html = await app.fastify.inject({ method: 'GET', url: '/status' }); expect(html.headers['content-type']).toContain('text/html'); expect(html.body).toContain('Planned work');
    expect((await P.post(`/platform/maintenance/${w.body.id}/cancel`)).status).toBe(200);
    const { t } = await newTenant(app, own); expect((await P.put(`/platform/tenants/${t.id}/quotas`, { maxStorageMb: 1, maxEmailsMonth: 5 })).status).toBe(200);
    expect((await P.put('/platform/costs', { currency: 'usd', serverMonthly: 40, storagePerGbMonth: 0.02, emailPerThousand: 1 })).status).toBe(200);
    const u = (await P.get('/platform/usage')).body; const me = u.companies.find((x: any) => x.id === t.id); expect(me.quota).toMatchObject({ maxStorageMb: 1, maxEmailsMonth: 5 }); expect(me.users).toBeGreaterThanOrEqual(1); expect(u.costs.currency).toBe('USD');
    await sql`delete from integrations where key = 'costs'`.execute(app.deps.db.platform); expect((await P.get('/platform/usage')).body.companies.find((x: any) => x.id === t.id).estimatedCost).toBeNull();   // no prices entered = no cost shown
  });
});
