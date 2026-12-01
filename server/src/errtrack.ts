// Structured error tracking. An error becomes one row in error_events (with an ID the user can quote) and bumps one row in error_groups, so one bug that fails 10,000 times is ONE entry.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import { VERSION } from './ops.js';

const SECRETS = /(password|passwd|secret|token|authorization|cookie|api[_-]?key|private[_-]?key|credential)(["'\s:=]+)[^\s"',;}]{3,}/gi;
/** Never keep secrets in an error record, even by accident in a message or stack. */
export const redact = (s: string) => s.replace(SECRETS, '$1$2[redacted]').replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[jwt]').replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, '[long-value]');

export function categorize(err: any): 'database' | 'validation' | 'integration' | 'auth' | 'server' {
  const c = String(err?.code ?? ''); const n = String(err?.name ?? '');
  if (/^(08|22|23|40|53|54|55|57)/.test(c) || /DatabaseError|ReplyError|ConnectionError/.test(n) || /ECONNREFUSED|timeout exceeded when trying to connect/i.test(String(err?.message))) return 'database';
  if (/ZodError|ValidationError/.test(n)) return 'validation';
  if (/ETIMEDOUT|ENOTFOUND|ECONNRESET|SMTP|FetchError/.test(c + n + String(err?.message))) return 'integration';
  return 'server';
}
const frame = (stack: string) => (stack.split('\n').find((l) => /[\\/]src[\\/]/.test(l)) ?? '').replace(/^\s*at\s+/, '').replace(/.*[\\/]src[\\/]/, 'src/').replace(/:\d+\)?$/, '').replace(/\s*\(.*$/, '');
export function fingerprint(err: any, route?: string) {
  const msg = String(err?.message ?? '').split('\n')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<id>').replace(/\d+/g, 'N').slice(0, 160);
  return createHash('sha1').update([categorize(err), err?.name ?? '', msg, frame(String(err?.stack ?? '')), route ?? ''].join('|')).digest('hex').slice(0, 40);
}

let windowStart = 0, inWindow = 0; const perFp = new Map<string, { t: number; n: number }>();
/** Records an error without ever slowing or failing the request: asynchronous, rate-limited, and silent if the database itself is the problem. Returns the error ID at once. */
export function captureError(d: Deps, err: any, req?: FastifyRequest, o: { severity?: 'warning' | 'error' | 'critical'; service?: string } = {}): string {
  const errorId = 'err_' + randomBytes(6).toString('hex');
  const now = Date.now(); if (now - windowStart > 1000) { windowStart = now; inWindow = 0; } if (++inWindow > 50) return errorId;      // a storm is counted, not stored 50+ times a second
  const route = req ? `${req.method} ${(req.routeOptions?.url ?? req.url.split('?')[0]).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id')}` : undefined;
  const fp = fingerprint(err, route); const e = perFp.get(fp) ?? { t: now, n: 0 }; if (now - e.t > 60_000) { e.t = now; e.n = 0; } e.n++; perFp.set(fp, e); if (perFp.size > 2000) perFp.clear();
  const store = e.n <= 5;                                                                       // at most 5 full records per minute per bug; the counter still counts all
  const msg = redact(String(err?.message ?? err ?? 'error')).slice(0, 500); const stack = redact(String(err?.stack ?? '')).slice(0, 4000);
  const ctx = { code: err?.code ?? null, name: err?.name ?? null, userAgentClass: /Android|okhttp/i.test(String(req?.headers['user-agent'])) ? 'app' : 'browser' };
  void (async () => {
    const db = d.db.platform;
    await sql`insert into error_groups (fingerprint, category, severity, message, route, version) values (${fp}, ${categorize(err)}, ${o.severity ?? 'error'}, ${msg}, ${route ?? null}, ${VERSION})
      on conflict (fingerprint) do update set last_seen = now(), occurrences = error_groups.occurrences + 1, status = case when error_groups.status = 'RESOLVED' then 'OPEN' else error_groups.status end`.execute(db);
    if (store) await sql`insert into error_events (error_id, fingerprint, service, version, environment, correlation_id, affected_company, route, method, status_code, stack, context)
      values (${errorId}, ${fp}, ${o.service ?? 'api'}, ${VERSION}, ${d.cfg.NODE_ENV}, ${req?.id ?? null}, ${(req as any)?._tid ?? null}, ${route ?? null}, ${req?.method ?? null}, ${500}, ${stack}, ${JSON.stringify(ctx)}::jsonb)`.execute(db);
  })().catch(() => {});
  return errorId;
}
