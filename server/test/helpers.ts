import pg from 'pg';
import { sql } from 'kysely';
import { generate } from 'otplib';
import { buildApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { uuidv7 } from '../src/uuid7.js';
import { Keyring } from '../src/crypto.js';
import { Passwords } from '../src/password.js';
import { generateSecret } from 'otplib';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const URL = (role: string, pw: string) => `postgres://${role}:${pw}@localhost:5432/folio_test`;
export const cfg = loadConfig({
  NODE_ENV: 'test', PORT: '0',
  APP_DATABASE_URL: URL('folio_app', 'app_dev_pw'), PLATFORM_DATABASE_URL: URL('folio_platform', 'platform_dev_pw'),
  REDIS_URL: 'redis://localhost:6379/1',
  JWT_SECRET: 'j'.repeat(48), PASSWORD_PEPPER: 'p'.repeat(48), CSRF_SECRET: 'c'.repeat(48),
  KEK_BASE64: Buffer.alloc(32, 7).toString('base64'),
  GRANT_PRIVATE_KEY_PEM: generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
  STORAGE_DIR: mkdtempSync(join(tmpdir(), 'folio-files-')),
  ...(process.env.TEST_PER_COMPANY ? { TENANT_DB_MODE: 'per_company', OWNER_DATABASE_URL: 'postgres://folio_owner:owner_dev_pw@localhost:5432/folio_test' } : {}),   // run the WHOLE suite with a database per company
  BOT_PROTECTION: 'off', ALLOW_TENANT_HEADER: 'true', AUTH_RATE_MAX: '1000', LOGIN_RATE_MAX: '1000', GUARD_CACHE_MS: '0', ALLOWED_ORIGINS: 'http://localhost:5173',
});
export const PW = 'Str0ng-Passw0rd!';
export const owner = () => new pg.Pool({ connectionString: URL('folio_owner', 'owner_dev_pw'), max: 3 });

let lastApp: App | undefined;
export async function start(): Promise<App> {
  const app = await buildApp(cfg); lastApp = app;
  await app.deps.redis.flushdb();
  return app;
}

/** A tiny browser: keeps cookies, sends the CSRF header on unsafe methods, targets a tenant by header. */
export class Client {
  jar = new Map<string, string>();
  constructor(public app: App, public tenant?: string, public ip = '10.0.0.' + Math.floor(Math.random() * 250 + 2)) {}
  get csrf() { return this.jar.get('__Host-csrf'); }
  async req(method: string, url: string, o: { body?: unknown; headers?: Record<string, string>; csrf?: boolean; tenant?: string | null; cookies?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    const t = o.tenant === undefined ? this.tenant : o.tenant ?? undefined;
    if (t) headers['x-tenant-slug'] = t;
    if (o.csrf !== false && this.csrf && method !== 'GET') headers['x-csrf-token'] = this.csrf;
    const res = await this.app.fastify.inject({ method: method as any, url, payload: o.body as any, headers,
      cookies: o.cookies ?? Object.fromEntries(this.jar), remoteAddress: this.ip });
    for (const c of res.cookies as any[]) { if (c.value === '' || c.maxAge === 0) this.jar.delete(c.name); else this.jar.set(c.name, c.value); }
    return { status: res.statusCode, body: (res.body ? safeJson(res.body) : null) as any, headers: res.headers, raw: res };
  }
  get = (u: string, o?: any) => this.req('GET', u, o);
  post = (u: string, body?: unknown, o: any = {}) => this.req('POST', u, { ...o, body });
  patch = (u: string, body?: unknown, o: any = {}) => this.req('PATCH', u, { ...o, body });
  put = (u: string, body?: unknown, o: any = {}) => this.req('PUT', u, { ...o, body });
  del = (u: string, o?: any) => this.req('DELETE', u, o);
}
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return s; } };

/** Test-only: clears the TOTP replay window and lockout counters so many logins can happen inside one 30 s window. */
export async function resetAuthState(app: App, tenantId?: string, email?: string) {
  const r = app.deps.redis;
  const ks = await r.keys('totp:*'); if (ks.length) await r.del(...ks);
  if (tenantId && email) { const ks2 = (await r.keys(`*lf:*:${tenantId}:${email}*`)).filter((k) => k.startsWith('lf:') || k.startsWith('lk:lf:')); if (ks2.length) await r.del(...ks2); }
}
export async function freshCode(app: App, secret: string) { await resetAuthState(app); return generate({ secret }); }

let n = 0;
export const uniq = (p = 't') => `${p}${Date.now().toString(36)}${(n++).toString(36)}`.slice(0, 30);
export const idem = () => ({ 'idempotency-key': uuidv7() });

let platPool: pg.Pool | undefined;
/** Reads the dev outbox as folio_platform (BYPASSRLS); the pool argument is kept for call-site compatibility. */
export async function lastMail(_unused: pg.Pool, to: string, subject?: string): Promise<string> {
  const db = (platPool ??= new pg.Pool({ connectionString: URL('folio_platform', 'platform_dev_pw'), max: 2 }));
  for (let i = 0; i < 40; i++) {
    const r = await db.query(`select body from email_outbox where to_email=$1 ${subject ? 'and subject=$2' : ''} order by id desc limit 1`, subject ? [to, subject] : [to]);
    if (r.rows[0]) return r.rows[0].body as string;
    if (lastApp && process.env.TEST_PER_COMPANY) for (const k of await lastApp.deps.db.everyPlatform()) { const x = await sql<any>`select body from email_outbox where to_email = ${to} and (${subject ?? null}::text is null or subject = ${subject ?? null}) order by id desc limit 1`.execute(k); if (x.rows[0]) return x.rows[0].body as string; }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no mail for ' + to);
}
/** Like lastMail, but looks in every company database too (mail of a company with its own database sits there). */
export async function lastMailAny(app: App, to: string, subject?: string, tenantId?: string): Promise<string> {
  for (let i = 0; i < 40; i++) {
    // with the company known, only its own database is looked at
    for (const k of tenantId ? [await app.deps.db.platformFor(tenantId)] : await app.deps.db.everyPlatform()) { const r = await sql<any>`select body from email_outbox where to_email = ${to} and (${subject ?? null}::text is null or subject = ${subject ?? null}) order by id desc limit 1`.execute(k); if (r.rows[0]) return r.rows[0].body as string; }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no mail for ' + to);
}
export const tokenIn = (body: string) => body.split('token=')[1].trim();

export interface Tenant { slug: string; id: string; ownerEmail: string; totp: string }

/** Registers a company, verifies the owner's email, completes mandatory 2FA enrolment, returns a signed-in owner client. */
export async function newTenant(app: App, db: pg.Pool, slug = uniq()): Promise<{ t: Tenant; c: Client }> {
  const c = new Client(app, slug);
  const ownerEmail = `owner@${slug}.test`;
  const r = await c.post('/public/tenants', { companyName: 'Acme ' + slug, slug, ownerName: 'Olivia Owner', ownerEmail, password: PW });
  if (r.status !== 201) throw new Error('register failed ' + JSON.stringify(r.body));
  const id = (await app.deps.db.resolveTenant(slug))!.id;
  await c.post('/auth/verify-email', { token: tokenIn(await lastMailAny(app, ownerEmail, 'Verify your email', id)) });
  const t: Tenant = { slug, id, ownerEmail, totp: '' };
  await signIn(c, t, ownerEmail, PW, t);
  return { t, c };
}

/** Logs in; enrols TOTP when the session is limited to enrolment. Stores the secret on `holder.totp`. */
export async function signIn(c: Client, t: Tenant, email: string, password: string, holder: { totp: string }) {
  await resetAuthState(c.app, t.id, email);
  const body: any = { tenant: t.slug, email, password };
  if (holder.totp) body.totp = await generate({ secret: holder.totp });
  const r = await c.post('/auth/login', body, { csrf: false });
  if (r.status !== 200) return r;
  if (r.body.scope === 'enroll_2fa') {
    const s = await c.post('/auth/totp/setup');
    if (!s.body?.secret) throw new Error('totp setup failed ' + s.status + ' ' + JSON.stringify(s.body));
    holder.totp = s.body.secret;
    await resetAuthState(c.app);
    const e = await c.post('/auth/totp/enable', { code: await generate({ secret: holder.totp }) });
    if (e.status !== 200) throw new Error('enable failed ' + JSON.stringify(e.body));
  }
  return r;
}

export async function makePlatformAdmin(app: App, db: pg.Pool, email = `root-${uniq()}@platform.test`) {
  const secret = generateSecret();
  const keyring = new Keyring(Buffer.from(cfg.KEK_BASE64, 'base64'));
  await db.query('insert into platform_admins (email, password_hash, totp_secret_enc) values ($1,$2,$3)',
    [email, await new Passwords(cfg.PASSWORD_PEPPER).hash(PW), keyring.encryptPlatform('totp', secret)]);
  const c = new Client(app);
  const r = await c.post('/platform/auth/login', { email, password: PW, totp: await generate({ secret }) }, { csrf: false });
  if (r.status !== 200) throw new Error('platform login failed ' + JSON.stringify(r.body));
  c.jar.set('__Host-csrf', r.body.csrfToken);
  return { c, email, secret };
}

let planCode = 0;
export async function makePlan(p: Client, o: { maxUsers?: number; price?: number } = {}) {
  const r = await p.post('/platform/plans', { code: `plan-${Date.now().toString(36)}-${planCode++}`, name: 'Pro', currency: 'EGP',
    prices: { m3: o.price ?? 300000, m6: 550000, m12: 1000000 }, maxUsers: o.maxUsers ?? 50, features: { dashboard: true } });
  if (r.status !== 201) throw new Error('plan failed ' + JSON.stringify(r.body));
  return r.body as { id: string };
}
export async function activate(p: Client, tenantId: string, planId: string, months = 3) {
  const r = await p.post(`/platform/tenants/${tenantId}/subscriptions`, { planId, months }, { headers: idem() });
  if (r.status !== 201) throw new Error('activate failed ' + JSON.stringify(r.body));
  return r.body;
}
