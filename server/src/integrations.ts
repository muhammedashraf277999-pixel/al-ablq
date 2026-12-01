// Developer settings: connect the mail provider, add sending domains (with real DKIM keys and a live DNS check), the suppression list, bounce/complaint and inbound webhooks.
// Nothing here pretends a provider is connected: every status comes from a real test (SMTP handshake, DNS lookup, signed webhook).
import { generateKeyPairSync, createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import nodemailer from 'nodemailer';
import { sql } from 'kysely';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import { audit } from './audit.js';
import { HttpError, notFound } from './errors.js';
import { parse, uuid } from './validators.js';
import { forgetMailConfig, mailConfig } from './mailconf.js';
import { open, seal } from './secretbox.js';

type PGuard = { preHandler: (req: FastifyRequest, r: FastifyReply) => Promise<void> };
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;
const confirm = z.object({ confirm: z.literal(true) });
const mailBody = z.object({ host: z.string().trim().regex(HOST).max(253), port: z.number().int().min(1).max(65535), secure: z.boolean(), user: z.string().trim().max(254).default(''),
  password: z.string().max(500).optional(), from: z.string().trim().min(3).max(200).regex(/^[^\r\n]+$/), spfInclude: z.string().trim().regex(/^[a-z0-9.-]{3,253}$/i).optional(), confirm: z.literal(true) }).strict();
const domainBody = z.object({ domain: z.string().trim().toLowerCase().max(253), tenantId: uuid.optional(), purpose: z.enum(['transactional', 'company']).default('transactional') }).strict();
const idParam = z.object({ id: uuid }).strict();

/** DNS lookups go through one function so tests can replace the network. */
export let txtLookup: (name: string) => Promise<string[]> = async (name) => { const r = new Resolver({ timeout: 4000, tries: 1 }); try { return (await r.resolveTxt(name)).map((x) => x.join('')); } catch (e: any) { if (['ENOTFOUND', 'ENODATA'].includes(e?.code)) return []; throw e; } };
export const setTxtLookup = (fn: typeof txtLookup) => { txtLookup = fn; };

export function dnsRecords(dom: { domain: string; selector: string; dkim_public: string; verify_token: string }, spfInclude?: string) {
  return [
    { key: 'ownership', type: 'TXT', name: `_muhandes-verify.${dom.domain}`, value: `muhandes-verify=${dom.verify_token}`, required: true, why: 'Proves you control the domain.' },
    { key: 'dkim', type: 'TXT', name: `${dom.selector}._domainkey.${dom.domain}`, value: `v=DKIM1; k=rsa; p=${dom.dkim_public}`, required: true, why: 'Lets receivers verify mail signed by this platform.' },
    { key: 'spf', type: 'TXT', name: dom.domain, value: spfInclude ? `v=spf1 include:${spfInclude} ~all` : '(enter your provider\'s SPF include in the provider settings first)', required: false, why: 'Lists the servers allowed to send for the domain.' },
    { key: 'dmarc', type: 'TXT', name: `_dmarc.${dom.domain}`, value: `v=DMARC1; p=none; rua=mailto:dmarc@${dom.domain}`, required: false, why: 'Tells receivers what to do with mail that fails SPF/DKIM. Start with p=none, move to quarantine once reports look clean.' },
  ];
}
async function check(dom: any, spfInclude?: string) {
  const out: Record<string, { ok: boolean; found: string[]; error?: string }> = {};
  for (const r of dnsRecords(dom, spfInclude)) {
    try {
      const found = await txtLookup(r.name);
      const ok = r.key === 'ownership' ? found.includes(r.value) : r.key === 'dkim' ? found.some((x) => x.replace(/\s/g, '').includes(`p=${dom.dkim_public}`)) : r.key === 'spf' ? found.some((x) => x.startsWith('v=spf1') && (!spfInclude || x.includes(`include:${spfInclude}`))) : found.some((x) => x.startsWith('v=DMARC1'));
      out[r.key] = { ok, found: found.slice(0, 5).map((x) => x.slice(0, 200)) };
    } catch (e: any) { out[r.key] = { ok: false, found: [], error: String(e?.code ?? 'LOOKUP_FAILED') }; }
  }
  return out;
}

/** Everything that needs an account with a paid or third-party provider. Each is switched on from Studio (or says exactly where it is set), and none pretends to work without credentials. */
export const SERVICES = [
  { key: 'mail', name: 'Outgoing e-mail (SMTP provider)', paid: true, neededFor: 'activation and reset links, licence reminders, alerts, announcements', where: 'studio', tab: 'email' },
  { key: 'domains', name: 'Sending domain + DNS records', paid: true, neededFor: 'mail that is not marked as spam; one verified domain per company if wanted (a domain name is bought from a registrar)', where: 'studio', tab: 'domains' },
  { key: 'push', name: 'Mobile push (Firebase Cloud Messaging)', paid: false, neededFor: 'notifications on the Android app when it is closed (Firebase push is free; needs a Google/Firebase project)', where: 'studio', tab: 'push' },
  { key: 'mail_webhooks', name: 'Provider bounce / inbound webhooks', paid: true, neededFor: 'automatic suppression of bad addresses and inbound mail (depends on your mail provider plan)', where: 'studio', tab: 'webhooks' },
  { key: 'offsite_backup', name: 'Off-site backup storage', paid: true, neededFor: 'copies of backups away from the server (cloud storage, NAS or USB)', where: 'host', how: 'Set OFFSITE_CMD in backup.env (Linux) or OFFSITE_DIR in .env.office (Windows office server): backups run on the server itself, outside this application.' },
  { key: 'hosting', name: 'Server / managed PostgreSQL / extra instances', paid: true, neededFor: 'running the platform and zero-downtime rolling releases (2+ instances)', where: 'host', how: 'Chosen and paid with your hosting provider; enter your monthly cost under Usage so per-company shares are calculated.' },
] as const;
export function integrationRoutes(f: FastifyInstance, d: Deps, g: PGuard) {
  const db = d.db.platform; const who = (req: FastifyRequest) => req.platformAuth!.adminId;
  const log = (req: FastifyRequest, action: string, entityId: string | null, after?: unknown) => audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: who(req), action, entity: 'integration', entityId: entityId ?? undefined, after, ip: req.ip });

  f.get('/platform/integrations', g, async () => {
    const m = await mailConfig(d); const hook = (await sql<any>`select 1 from integrations where key = ${'mail_webhook' + d.cfg.INTEGRATIONS_NS}`.execute(db)).rows.length > 0;
    const counts = (await sql<any>`select (select count(*)::int from mail_domains) domains, (select count(*)::int from mail_domains where status = 'VERIFIED') verified, (select count(*)::int from mail_suppressions) suppressed, (select count(*)::int from inbound_messages) inbound`.execute(db)).rows[0];
    return {
      mail: { source: m.source, configured: m.source !== 'none', provider: m.provider ?? null, from: m.from, passwordSet: m.source === 'db' ? !!(await sql<any>`select secret_enc from integrations where key = ${'mail' + d.cfg.INTEGRATIONS_NS}`.execute(db)).rows[0]?.secret_enc : null },
      mailWebhook: { configured: hook, bounceUrl: `${d.cfg.APP_URL}${d.cfg.API_PREFIX}/webhooks/mail/events`, inboundUrl: `${d.cfg.APP_URL}${d.cfg.API_PREFIX}/webhooks/mail/inbound` },
      push: await (async () => { await d.push?.refresh(true); return { configured: !!d.push?.enabled, source: d.push?.source ?? 'none', projectId: d.push?.creds?.projectId ?? null, clientEmail: d.push?.creds?.clientEmail ?? null, how: 'Paste the Firebase service-account JSON below (Project settings > Service accounts > Generate new private key).' }; })(),
      services: SERVICES,
      domains: counts,
      offsiteBackup: { configured: !!process.env.OFFSITE_CMD, how: 'Set OFFSITE_CMD in backup.env (see docs/ops/BACKUP_AND_RESTORE_GUIDE.md).' },
      tenantDatabases: { mode: d.cfg.TENANT_DB_MODE, canProvision: !!d.cfg.OWNER_DATABASE_URL },
    };
  });

  f.put('/platform/integrations/mail', g, async (req) => {
    const { confirm: _c, password, ...c } = parse(mailBody, req.body);
    const old = (await sql<any>`select secret_enc from integrations where key = ${'mail' + d.cfg.INTEGRATIONS_NS}`.execute(db)).rows[0]?.secret_enc ?? null;
    const sealed = password ? seal(d.cfg.KEK_BASE64, 'mail', password) : old;                   // empty password field = keep the saved one
    await sql`insert into integrations (key, config, secret_enc, updated_by) values (${'mail' + d.cfg.INTEGRATIONS_NS}, ${JSON.stringify(c)}::jsonb, ${sealed}, ${who(req)}) on conflict (key) do update set config = excluded.config, secret_enc = excluded.secret_enc, updated_at = now(), updated_by = excluded.updated_by`.execute(db);
    forgetMailConfig(); await log(req, 'integration.mail_saved', null, { host: c.host, port: c.port, secure: c.secure, user: c.user, from: c.from, passwordChanged: !!password }); return { saved: true };
  });
  f.delete('/platform/integrations/mail', g, async (req) => { parse(confirm, req.body ?? {}); await sql`delete from integrations where key = ${'mail' + d.cfg.INTEGRATIONS_NS}`.execute(db); forgetMailConfig(); await log(req, 'integration.mail_removed', null); return { removed: true }; });
  f.post('/platform/integrations/mail/test', { ...g, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const b = parse(z.object({ to: z.string().email().max(254).optional() }).strict(), req.body ?? {}); const m = await mailConfig(d);
    if (m.source === 'none') return { ok: false, step: 'config', error: 'NOT_CONFIGURED' };
    const t = nodemailer.createTransport(m.options as any);
    try { await t.verify(); } catch (e: any) { await log(req, 'integration.mail_test_failed', null, { code: e?.code }); return { ok: false, step: 'connect', error: String(e?.code ?? e?.name ?? 'ERROR').slice(0, 60) }; }
    if (b.to) { try { await t.sendMail({ from: m.from, to: b.to, subject: 'Muhandes Manager mail test', text: 'This is a test message from your Muhandes Manager platform. If you can read it, outgoing mail works.' }); } catch (e: any) { return { ok: false, step: 'send', error: String(e?.code ?? e?.name ?? 'ERROR').slice(0, 60) }; } }
    await log(req, 'integration.mail_test_ok', null, { sent: !!b.to }); return { ok: true, step: b.to ? 'sent' : 'connected' };
  });
  // ---- mobile push (Firebase): the service-account JSON is pasted once, the private key is sealed and never shown again ----
  const pushBody = z.object({ serviceAccountJson: z.string().min(50).max(10_000), confirm: z.literal(true) }).strict();
  f.put('/platform/integrations/push', g, async (req) => {
    const b = parse(pushBody, req.body); let j: any; try { j = JSON.parse(b.serviceAccountJson); } catch { throw new HttpError(400, 'NOT_JSON'); }
    if (j?.type !== 'service_account' || !j.project_id || !j.client_email || typeof j.private_key !== 'string' || !/^[\w-]{4,60}$/.test(j.project_id) || !/^[^\s@]+@[^\s@]+$/.test(j.client_email)) throw new HttpError(400, 'NOT_A_SERVICE_ACCOUNT');
    try { const { importPKCS8 } = await import('jose'); await importPKCS8(j.private_key, 'RS256'); } catch { throw new HttpError(400, 'BAD_PRIVATE_KEY'); }
    await sql`insert into integrations (key, config, secret_enc, updated_by) values (${'push' + d.cfg.INTEGRATIONS_NS}, ${JSON.stringify({ projectId: j.project_id, clientEmail: j.client_email })}::jsonb, ${seal(d.cfg.KEK_BASE64, 'push', j.private_key)}, ${who(req)}) on conflict (key) do update set config = excluded.config, secret_enc = excluded.secret_enc, updated_at = now(), updated_by = excluded.updated_by`.execute(db);
    await d.push?.refresh(true); await log(req, 'integration.push_saved', null, { projectId: j.project_id }); return { saved: true, projectId: j.project_id };
  });
  f.delete('/platform/integrations/push', g, async (req) => { parse(confirm, req.body ?? {}); await sql`delete from integrations where key = ${'push' + d.cfg.INTEGRATIONS_NS}`.execute(db); await d.push?.refresh(true); await log(req, 'integration.push_removed', null); return { removed: true }; });
  f.post('/platform/integrations/push/test', { ...g, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async () => {
    await d.push?.refresh(true); if (!d.push?.enabled) return { ok: false, error: 'NOT_CONFIGURED' };
    try { await (d.push as any).accessToken(d.push.creds); return { ok: true, note: 'Google accepted the credentials. Delivery to a phone also needs the app installed and signed in.' }; } catch (e: any) { return { ok: false, error: String(e?.message ?? 'AUTH_FAILED').slice(0, 60) }; }   // a real token request to Google
  });
  f.post('/platform/integrations/mail-webhook/rotate', g, async (req) => {
    parse(confirm, req.body); const secret = randomBytes(32).toString('base64url');
    await sql`insert into integrations (key, config, secret_enc, updated_by) values (${'mail_webhook' + d.cfg.INTEGRATIONS_NS}, '{}', ${seal(d.cfg.KEK_BASE64, 'mailhook', secret)}, ${who(req)}) on conflict (key) do update set secret_enc = excluded.secret_enc, updated_at = now(), updated_by = excluded.updated_by`.execute(db);
    await log(req, 'integration.webhook_secret_rotated', null); return { secret, note: 'Shown once. Put it in your provider as the signing secret; requests carry x-muhandes-signature: sha256=<hmac of the raw body>.' };
  });

  // ---- sending domains ----
  const spf = async () => ((await mailConfig(d)).provider as any)?.spfInclude as string | undefined ?? ((await sql<any>`select config from integrations where key = ${'mail' + d.cfg.INTEGRATIONS_NS}`.execute(db)).rows[0]?.config?.spfInclude as string | undefined);
  f.get('/platform/mail/domains', g, async () => { const inc = await spf(); return { domains: (await sql<any>`select d.*, t.name as tenant_name from mail_domains d left join tenants t on t.id = d.company_id order by d.created_at`.execute(db)).rows.map((x: any) => ({ id: x.id, domain: x.domain, purpose: x.purpose, tenantId: x.company_id, tenantName: x.tenant_name, status: x.status, checks: x.checks, lastCheckedAt: x.last_checked_at, records: dnsRecords(x, inc) })) }; });
  f.post('/platform/mail/domains', g, async (req, reply) => {
    const b = parse(domainBody, req.body); if (b.purpose === 'company' && !b.tenantId) throw new HttpError(400, 'TENANT_REQUIRED');
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64'); const selector = 'ab' + new Date().toISOString().slice(0, 7).replace('-', '');
    try {
      const id = (await sql<{ id: string }>`insert into mail_domains (domain, company_id, purpose, selector, dkim_private_enc, dkim_public, verify_token) values (${b.domain}, ${b.tenantId ?? null}, ${b.purpose}, ${selector}, ${seal(d.cfg.KEK_BASE64, 'dkim', privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)}, ${pub}, ${randomBytes(18).toString('base64url')}) returning id`.execute(db)).rows[0].id;
      await log(req, 'integration.domain_added', id, { domain: b.domain, purpose: b.purpose }); return reply.code(201).send({ id });
    } catch (e: any) { if (e?.code === '23505') throw new HttpError(409, 'DOMAIN_EXISTS'); if (e?.code === '23514') throw new HttpError(400, 'INVALID_DOMAIN'); throw e; }
  });
  f.post('/platform/mail/domains/:id/check', { ...g, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const { id } = parse(idParam, req.params); const row = (await sql<any>`select * from mail_domains where id = ${id}`.execute(db)).rows[0]; if (!row) throw notFound();
    const checks = await check(row, await spf()); const status = checks.ownership.ok && checks.dkim.ok ? 'VERIFIED' : 'FAILED';
    await sql`update mail_domains set checks = ${JSON.stringify(checks)}::jsonb, status = ${status}, last_checked_at = now() where id = ${id}`.execute(db); await log(req, 'integration.domain_checked', id, { status }); return { status, checks };
  });
  f.delete('/platform/mail/domains/:id', g, async (req) => { const { id } = parse(idParam, req.params); parse(confirm, req.body ?? {}); const r = await sql`delete from mail_domains where id = ${id} returning id`.execute(db); if (!r.rows.length) throw notFound(); await log(req, 'integration.domain_removed', id); return { removed: true }; });

  // ---- suppression list and inbound mail ----
  f.get('/platform/mail/suppressions', g, async () => ({ suppressions: (await sql<any>`select email, reason, detail, created_at from mail_suppressions order by created_at desc limit 200`.execute(db)).rows }));
  f.post('/platform/mail/suppressions', g, async (req) => { const b = parse(z.object({ email: z.string().trim().toLowerCase().email().max(254) }).strict(), req.body); await sql`insert into mail_suppressions (email, reason) values (${b.email}, 'manual') on conflict do nothing`.execute(db); await log(req, 'integration.suppressed', null, { email: b.email }); return { ok: true }; });
  f.delete('/platform/mail/suppressions/:email', g, async (req) => { const e = parse(z.object({ email: z.string().trim().toLowerCase().email() }).strict(), req.params).email; await sql`delete from mail_suppressions where email = ${e}`.execute(db); await log(req, 'integration.unsuppressed', null, { email: e }); return { ok: true }; });
  f.get('/platform/mail/inbound', g, async () => ({ messages: (await sql<any>`select m.id, m.from_addr, m.to_addr, m.subject, m.size, m.received_at, d.domain, m.company_id as tenant_id from inbound_messages m join mail_domains d on d.id = m.domain_id order by m.received_at desc limit 100`.execute(db)).rows }));
}

/** Public endpoints your mail provider calls. Each request must carry an HMAC of its raw body made with the secret you generated in Studio; nothing else is accepted. */
export function mailWebhookRoutes(f: FastifyInstance, d: Deps) {
  const db = d.db.platform;
  f.register(async (i) => {
    i.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1_000_000 }, (_req, body, done) => done(null, body));
    const verify = async (req: FastifyRequest) => {
      const row = (await sql<any>`select secret_enc from integrations where key = ${'mail_webhook' + d.cfg.INTEGRATIONS_NS}`.execute(db)).rows[0]; if (!row?.secret_enc) throw new HttpError(503, 'WEBHOOK_NOT_CONFIGURED');
      const want = createHmac('sha256', open(d.cfg.KEK_BASE64, 'mailhook', row.secret_enc)).update(String(req.body)).digest('hex'); const got = String(req.headers['x-muhandes-signature'] ?? '').replace(/^sha256=/, '');
      if (got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw new HttpError(401, 'BAD_SIGNATURE');
      try { return JSON.parse(String(req.body)); } catch { throw new HttpError(400, 'BAD_JSON'); }
    };
    const evBody = z.object({ events: z.array(z.object({ type: z.enum(['bounce', 'complaint']), email: z.string().trim().toLowerCase().email().max(254), detail: z.string().max(300).optional(), permanent: z.boolean().default(true) })).min(1).max(500) });
    i.post('/webhooks/mail/events', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
      const b = parse(evBody, await verify(req)); let n = 0;
      for (const e of b.events) { if (e.type === 'bounce' && !e.permanent) continue;                       // a soft bounce (mailbox full) is retried, not blocked forever
        n += (await sql`insert into mail_suppressions (email, reason, detail) values (${e.email}, ${e.type}, ${e.detail ?? null}) on conflict do nothing`.execute(db)).numAffectedRows ? 1 : 0; }
      return { suppressed: n };
    });
    const inBody = z.object({ messageId: z.string().min(1).max(300), to: z.string().trim().toLowerCase().email().max(254), from: z.string().trim().max(320), subject: z.string().max(500).default(''), text: z.string().max(200_000).default('') });
    i.post('/webhooks/mail/inbound', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req) => {
      const b = parse(inBody, await verify(req)); const domain = b.to.split('@')[1];
      const dom = (await sql<any>`select id, company_id, max_inbound from mail_domains where domain = ${domain} and status = 'VERIFIED'`.execute(db)).rows[0]; if (!dom) throw new HttpError(404, 'UNKNOWN_DOMAIN');   // the company is decided by OUR record of the domain, never by anything in the message
      if (Number((await sql<any>`select count(*) c from inbound_messages where domain_id = ${dom.id}`.execute(db)).rows[0].c) >= dom.max_inbound) throw new HttpError(507, 'MAILBOX_FULL');
      const r = await sql`insert into inbound_messages (domain_id, company_id, message_id, from_addr, to_addr, subject, body, size) values (${dom.id}, ${dom.company_id}, ${b.messageId}, ${b.from}, ${b.to}, ${b.subject}, ${b.text}, ${Buffer.byteLength(b.text)}) on conflict do nothing`.execute(db);
      return { stored: Number(r.numAffectedRows ?? 0) === 1 };   // a repeated delivery of the same message is accepted and ignored
    });
  });
}
