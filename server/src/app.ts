import Fastify, { type FastifyInstance } from 'fastify';
import { legalPublicRoutes } from './legal.js';
import { setMailHintSink } from './audit.js';
import { statusRoutes } from './devops.js';
import { mailWebhookRoutes } from './integrations.js';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { admit, release } from './admission.js';
import { metrics } from './metrics.js';
import { captureError } from './errtrack.js';
import { healthRoutes } from './platform-health.js';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { ZodError } from 'zod';
import type { Config } from './config.js';
import { Database } from './db.js';
import { Keyring } from './crypto.js';
import { Passwords } from './password.js';
import { Tokens, Revocations, LoginGuard } from './session.js';
import { HttpError } from './errors.js';
import type { Deps } from './deps.js';
import { makeGuard } from './guard.js';
import { publicRoutes } from './routes/public.js';
import { authRoutes } from './routes/auth.js';
import { passkeyRoutes } from './routes/passkeys.js';
import { joinRoutes } from './routes/join.js';
import { adminRoutes } from './routes/admin.js';
import { platformRoutes } from './routes/platform.js';
import { audit } from './audit.js';
import { supportRoutes } from './routes/support.js';
import { mobileRoutes } from './routes/mobile.js';
import { securityRoutes } from './security.js';
import { announcementRoutes } from './announce.js';
import { financeReportRoutes } from './routes/finance-reports.js';
import { demoRoutes } from './routes/demo.js';
import { quoteRoutes } from './routes/quotes.js';
import { companyRoutes } from './routes/companies.js';
import { Push } from './push.js';
import { onNotify } from './notify.js';
import { businessRoutes } from './routes/business.js';
import { ledgerRoutes } from './routes/ledger.js';
import { billingRoutes } from './routes/billing.js';
import { nodeRoutes } from './routes/nodes.js';
import { attendanceRoutes } from './routes/attendance.js';
import { documentRoutes } from './routes/documents.js';
import { taskRoutes } from './routes/tasks.js';
import { profileRoutes } from './routes/profile.js';
import { dataRoutes } from './routes/dataio.js';
import { licensingRoutes } from './routes/licensing.js';
import { financeRoutes } from './routes/finance.js';
import { officeRoutes } from './routes/office.js';
import { GrantKeys } from './nodes.js';

export interface App { fastify: FastifyInstance; deps: Deps; push: Push; close(): Promise<void> }

export async function buildApp(cfg: Config, opts: { logger?: boolean } = {}): Promise<App> {
  const keyring = new Keyring(Buffer.from(cfg.KEK_BASE64, 'base64'));
  const redis = new Redis(cfg.REDIS_URL, { maxRetriesPerRequest: 2 });
  const deps: Deps = {
    cfg, redis, keyring, db: new Database(cfg, keyring), passwords: new Passwords(cfg.PASSWORD_PEPPER),
    tokens: new Tokens(cfg.JWT_SECRET), revocations: new Revocations(redis), loginGuard: new LoginGuard(redis), grantKeys: GrantKeys.load(cfg.GRANT_PRIVATE_KEY_PEM),
  };
  const f = Fastify({
    logger: opts.logger ? { level: 'info', redact: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-csrf-token"]'] } : false,
    bodyLimit: 1_048_576,
    trustProxy: cfg.TRUST_PROXY ? cfg.TRUST_PROXY.split(',').map((x) => x.trim()) : false, // only the listed proxy may set X-Forwarded-For
  });

  const origins = cfg.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
  const originOk = (o: string) => {
    if (origins.includes(o)) return true;
    try { const h = new URL(o).hostname; return h === cfg.BASE_DOMAIN || h.endsWith('.' + cfg.BASE_DOMAIN); } catch { return false; }
  };

  // The SPA (when served from here) and the API have different Content-Security-Policies; helmet's CSP is set per response below.
  await f.register(helmet, { contentSecurityPolicy: false, hsts: { maxAge: 63072000, includeSubDomains: true, preload: true }, referrerPolicy: { policy: 'no-referrer' } });
  f.addHook('onSend', async (_req, reply) => { reply.header('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=(), usb=()'); }); // location only for attendance, on our own origin
  const isApi = (url: string) => !cfg.WEB_DIST || url.startsWith(cfg.API_PREFIX + '/');
  const API_CSP = "default-src 'none'; frame-ancestors 'none'";
  const SPA_CSP = `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'${cfg.STORAGE_PUBLIC_ORIGIN ? ' ' + new URL(cfg.STORAGE_PUBLIC_ORIGIN).origin : ''}; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
  f.addHook('onSend', async (req, reply) => { reply.header('Content-Security-Policy', isApi(req.url) ? API_CSP : SPA_CSP); });
  await f.register(cors, { origin: (o, cb) => cb(null, !o || originOk(o)), credentials: true });
  await f.register(cookie);
  // Overload protection (see admission.ts): first thing on every request, except the health check.
  f.addHook('onRequest', async (req, reply) => {
    if (req.url.split('?')[0].endsWith('/health')) return;
    try { admit(req, cfg.MAX_INFLIGHT); } catch (e) { reply.header('Retry-After', '1'); throw e; }
  });
  f.addHook('onResponse', async (req, reply) => { release(req); if (!req.url.split('?')[0].endsWith('/health')) metrics.record(reply.statusCode, reply.elapsedTime, (req as any)._tid); });
  // Access state (role, 2FA, status, licence) may just have changed: make every server process re-read it (see guard.ts). Done in onSend: the change is committed by then,
  // and the answer has not reached the client yet, so the client's next request can never beat the bump.
  f.addHook('onSend', async (req, reply, payload) => {
    const tid = (req as any)._bumpTenant as string | undefined;
    if (tid && reply.statusCode < 400) await redis.incr(`ge:${tid}`).catch(() => {});
    else if (req.method !== 'GET' && req.url.startsWith(cfg.API_PREFIX + '/platform/') && reply.statusCode < 400) await redis.incr('ge:all').catch(() => {});
    return payload;
  });
  f.addHook('onRequestAbort', async (req) => release(req));
  await f.register(rateLimit, { global: true, max: cfg.RATE_MAX, timeWindow: '1 minute', redis, nameSpace: 'rl:' });

  // Cross-site request defence on top of SameSite=Strict: state-changing requests must come from an allowed Origin.
  f.addHook('onRequest', async (req) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    const o = req.headers.origin;
    if (typeof o === 'string' && !originOk(o)) throw new HttpError(403, 'ORIGIN_NOT_ALLOWED');
  });
  f.addHook('onSend', async (req, reply) => { if (isApi(req.url)) reply.header('Cache-Control', 'no-store'); });

  f.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'VALIDATION' } });
    if (err?.code === '23514' && /PERIOD_CLOSED/.test(String(err.message))) return reply.code(409).send({ error: { code: 'PERIOD_CLOSED' } });
    if (typeof err.statusCode === 'number' && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: { code: err.statusCode === 429 ? 'TOO_MANY_REQUESTS' : 'BAD_REQUEST' } });
    }
    req.log.error({ type: err?.name, code: err?.code }, 'unhandled error'); // no stack, no message in the log: they can echo user data
    const errorId = captureError(deps, err, req);   // stored (redacted) for the platform owner; the user only gets the ID to quote
    return reply.code(500).send({ error: { code: 'INTERNAL', errorId } });
  });
  const spaIndex = cfg.WEB_DIST && existsSync(join(cfg.WEB_DIST, 'index.html'));
  f.setNotFoundHandler((req, reply) => {
    if (spaIndex && req.method === 'GET' && !isApi(req.url)) return reply.header('Cache-Control', 'no-cache').sendFile('index.html'); // client-side routes
    return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
  });
  // index.html, the service worker and the manifest must revalidate on every load, otherwise a new release looks unchanged for up to an hour.
  // Files under /assets/ have content hashes in their names, so they can be cached for a year.
  if (cfg.WEB_DIST) await f.register(fastifyStatic, { root: cfg.WEB_DIST, wildcard: false, cacheControl: false,
    setHeaders: (res, path) => { res.header('Cache-Control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'); } });

  healthRoutes(f, deps); statusRoutes(f, deps);
  f.get('/health', async () => ({ ok: true, version: process.env.APP_VERSION ?? 'dev' })); // liveness only: no data, no dependencies

  // Licence Studio isolation (see STUDIO_PORT in config): the same code, but the operator console is only reachable on its own port.
  if (cfg.STUDIO_PORT) {
    const allow = cfg.STUDIO_ALLOWED_IPS.split(',').map((x) => x.trim()).filter(Boolean); const P = cfg.API_PREFIX;
    f.addHook('onRequest', async (req, reply) => {
      const u = req.url; const studioApi = u.startsWith(P + '/platform/'); const studioPage = u === '/platform' || u.startsWith('/platform?');
      const onStudio = req.raw.socket.localPort === cfg.STUDIO_PORT;
      if (!onStudio) { if (studioApi || studioPage) return reply.code(404).send({ error: { code: 'NOT_FOUND' } }); return; }
      if ((allow.length && !allow.includes(req.ip)) || (P && u.startsWith(P + '/') && !studioApi && !u.startsWith(P + '/health'))) return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
      if (u === '/') return reply.redirect('/platform');
    });
  }
  // Maintenance mode (set in the Licence Studio): reading keeps working, every change from a company app answers 503 until it is switched off.
  f.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    const u = req.url; const P = cfg.API_PREFIX; if (!u.startsWith(P + '/') || u.startsWith(P + '/auth/') || u.startsWith(P + '/platform/') || u.startsWith(P + '/public/') || u.startsWith(P + '/webhooks/')) return;
    const m = (await deps.db.platformSettings()).maintenance; if (m.on) return reply.code(503).send({ error: { code: 'MAINTENANCE', message: m.message } });
  });
  // Every change made in a developer's support session is written to the tenant's audit chain under the developer's identity.
  f.addHook('onResponse', async (req, reply) => {
    const s = req.auth?.support; if (!s || req.method === 'GET' || req.method === 'HEAD' || reply.statusCode >= 400) return;
    await audit(await deps.db.platformFor(req.auth!.tenantId), req.auth!.tenantId, { actorType: 'PLATFORM_ADMIN', actorId: s.adminId, action: 'support.action', after: { method: req.method, path: req.url.split('?')[0], status: reply.statusCode }, ip: req.ip }).catch(() => {});
  });
  setMailHintSink((tenantId) => { void redis.zadd('mail:dirty', Date.now(), tenantId).catch(() => {}); });
  const push = new Push(cfg, deps.db); deps.push = push; onNotify((t, u, n) => { void push.send(t, u, n).catch(() => {}); }); // best effort: a push failure never fails the request
  const guard = makeGuard(deps);
  const mount = (fn: (i: FastifyInstance) => Promise<void>) => f.register(async (i) => fn(i), { prefix: cfg.API_PREFIX });
  await mount((i) => publicRoutes(i, deps));
  await mount((i) => authRoutes(i, deps, guard));
  await mount((i) => passkeyRoutes(i, deps, guard));
  await mount((i) => joinRoutes(i, deps));
  await mount((i) => adminRoutes(i, deps, guard));
  await mount((i) => businessRoutes(i, deps, guard));
  await mount((i) => ledgerRoutes(i, deps, guard));
  await mount((i) => billingRoutes(i, deps, guard));
  await mount((i) => nodeRoutes(i, deps, guard));
  await mount((i) => attendanceRoutes(i, deps, guard));
  await mount((i) => documentRoutes(i, deps, guard));
  await mount((i) => taskRoutes(i, deps, guard));
  await mount((i) => profileRoutes(i, deps, guard));
  await mount((i) => dataRoutes(i, deps, guard));
  await mount((i) => licensingRoutes(i, deps, guard));
  await mount((i) => financeRoutes(i, deps, guard));
  await mount((i) => officeRoutes(i, deps, guard));
  await mount((i) => supportRoutes(i, deps, guard));
  await mount((i) => mobileRoutes(i, deps, guard));
  await mount(async (i) => securityRoutes(i, deps, guard));
  await mount(async (i) => announcementRoutes(i, deps, guard));
  await mount(async (i) => mailWebhookRoutes(i, deps));
  await mount(async (i) => legalPublicRoutes(i, deps));
  await mount((i) => financeReportRoutes(i, deps, guard));
  await mount((i) => demoRoutes(i, deps, guard));
  await mount((i) => quoteRoutes(i, deps, guard));
  await mount((i) => companyRoutes(i, deps, guard));
  await mount((i) => platformRoutes(i, deps));

  return {
    fastify: f, deps, push,
    async close() { await f.close(); await deps.db.close(); redis.disconnect(); },
  };
}
