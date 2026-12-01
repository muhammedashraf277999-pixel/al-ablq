// Platform owner tools on top of the measurements in ops.ts: health checks, alerts, error groups, the incident lifecycle and a short list of SAFE recovery actions.
// There is deliberately no shell access, no raw SQL and no destructive command here; every action is allow-listed, needs confirmation and is audited.
import { sql } from 'kysely';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from './deps.js';
import { collectOps } from './ops.js';
import { audit } from './audit.js';
import { HttpError, notFound } from './errors.js';
import { parse, uuid } from './validators.js';

// ---------------------------------------------------------------- health checks (public, no data, cheap)
const cache: Record<string, { at: number; ok: boolean; ms: number }> = {};
async function check(name: string, ttl: number, fn: () => Promise<unknown>) {
  const c = cache[name]; if (c && Date.now() - c.at < ttl) return c;
  const t0 = performance.now(); let ok = true; try { await Promise.race([fn(), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 1500))]); } catch { ok = false; }
  return (cache[name] = { at: Date.now(), ok, ms: Math.round(performance.now() - t0) });   // cached a few seconds: a probe every second must not become load on the database
}
/** Set when the process was told to stop: readiness says 503 so the proxy sends new requests elsewhere while running ones finish. */
export const drain = { on: false };
export function healthRoutes(f: FastifyInstance, d: Deps) {
  f.get('/health/live', async () => ({ ok: true }));                       // the process answers: nothing else is checked, so a database problem never makes a restart loop
  f.get('/health/ready', async (_req, reply) => {
    if (drain.on) return reply.code(503).send({ ok: false, draining: true });                        // can this instance serve traffic: database and Redis only. E-mail, push and other integrations are NOT checked here
    const [db, redis] = await Promise.all([check('db', 3000, () => sql`select 1`.execute(d.db.platform)), check('redis', 3000, () => d.redis.ping())]);
    const ok = db.ok && redis.ok; return reply.code(ok ? 200 : 503).send({ ok, checks: { database: db.ok, cache: redis.ok } });
  });
}

// ---------------------------------------------------------------- alerts
type Ops = Awaited<ReturnType<typeof collectOps>>;
interface Verdict { firing: boolean; value: number | null; title: string; detail: string; firstAction: string; evidence?: unknown }
export const RULES: Record<string, { label: string; unit: string; eval: (o: Ops, t: number) => Verdict }> = {
  no_instances: { label: 'No server process reporting', unit: 'processes', eval: (o, t) => ({ firing: o.instances.length < t, value: o.instances.length, title: 'No server process is reporting', detail: 'No process published measurements in the last 25 seconds.', firstAction: 'Check the containers on the host (docker compose ps) and the Redis connection. This alert cannot detect the whole platform being down: use an external uptime monitor too.' }) },
  error_rate: { label: 'Server error rate', unit: '%', eval: (o, t) => ({ firing: o.api.requests >= 20 && o.api.errorRatePct >= t, value: o.api.errorRatePct, title: `Server errors at ${o.api.errorRatePct}%`, detail: `${o.api.serverErrors} of ${o.api.requests} requests failed in the last ${o.api.windowSeconds} s.`, firstAction: 'Open Errors: the newest group is the likeliest cause. If it started with a deployment, consider rolling back.', evidence: { serverErrors: o.api.serverErrors, requests: o.api.requests } }) },
  latency_p95: { label: 'Slow responses (p95)', unit: 'ms', eval: (o, t) => ({ firing: o.api.requests >= 20 && o.api.p95 !== null && o.api.p95 >= t, value: o.api.p95 === Infinity ? 9999 : o.api.p95, title: `95% of requests slower than ${o.api.p95} ms`, detail: 'Response times are above the limit you set.', firstAction: 'Look at database connections and the pool-waiting number on each process, then the slowest transactions and the busiest company.', evidence: { hist: o.api.hist } }) },
  cpu: { label: 'High CPU', unit: '%', eval: (o, t) => { const m = Math.max(0, ...o.instances.map((i: any) => i.cpuPct)); return { firing: m >= t, value: m, title: `CPU at ${m}% on a server process`, detail: 'A process has been using most of a core.', firstAction: 'Check whether one company is generating the load (Operations > busiest companies); consider more processes (WORKERS) or a bigger machine.' }; } },
  memory: { label: 'High memory per process', unit: 'MB', eval: (o, t) => { const m = Math.max(0, ...o.instances.map((i: any) => i.rssMb)); return { firing: m >= t, value: m, title: `A process uses ${m} MB of memory`, detail: 'Memory that keeps growing between restarts suggests a leak.', firstAction: 'Note the process and its uptime; if memory only ever grows, schedule a restart and report it to an engineer with the uptime figure.' }; } },
  disk_free: { label: 'Low disk space', unit: '% free', eval: (o, t) => { const p = o.disk ? Math.round((o.disk.freeGb / o.disk.totalGb) * 100) : null; return { firing: p !== null && p <= t, value: p, title: `Only ${p}% of the storage volume is free`, detail: o.disk ? `${o.disk.freeGb} GB free of ${o.disk.totalGb} GB.` : '', firstAction: 'Remove old backups and logs, then plan more space. Do not delete anything under the database or files volumes by hand.' }; } },
  db_connections: { label: 'Database connections', unit: '% of max', eval: (o, t) => { const p = o.database.maxConnections ? Math.round((o.database.connections / o.database.maxConnections) * 100) : 0; return { firing: p >= t, value: p, title: `${o.database.connections} of ${o.database.maxConnections} database connections in use`, detail: 'New requests may start failing when the limit is reached.', firstAction: 'Check DB_POOL_MAX x processes against max_connections and look for transactions stuck for a long time.' }; } },
  db_pool_waiting: { label: 'Requests waiting for a database connection', unit: 'requests', eval: (o, t) => { const m = Math.max(0, ...o.instances.map((i: any) => i.db.waiting)); return { firing: m >= t, value: m, title: `${m} requests are waiting for a database connection`, detail: 'The connection pool of a process is exhausted.', firstAction: 'The database or a slow transaction is the bottleneck; see slowest transactions. Raising the pool only helps if the database has spare capacity.' }; } },
  email_backlog: { label: 'E-mail queue backlog', unit: 'messages', eval: (o, t) => ({ firing: o.queues.email.pending >= t, value: o.queues.email.pending, title: `${o.queues.email.pending} e-mails waiting`, detail: o.queues.email.oldest_s ? `The oldest has waited ${Math.round(o.queues.email.oldest_s / 60)} minutes.` : '', firstAction: 'Check the mail provider (SMTP_URL) and whether e-mail delivery is paused.' }) },
  email_stuck: { label: 'Failing e-mails', unit: 'messages', eval: (o, t) => ({ firing: o.queues.email.stuck >= t, value: o.queues.email.stuck, title: `${o.queues.email.stuck} e-mails keep failing`, detail: 'They failed 3 or more delivery attempts.', firstAction: 'Fix the cause (credentials, provider limits), then use "Retry failed e-mails".' }) },
  failed_logins: { label: 'Failed sign-ins in the last hour', unit: 'sign-ins', eval: (o, t) => ({ firing: (o.security.failedLastHour ?? 0) >= t, value: o.security.failedLastHour ?? 0, title: `${o.security.failedLastHour} failed sign-ins in the last hour`, detail: 'More than usual may mean password guessing.', firstAction: 'Open Security: look for one IP or one company. Lockouts are already protecting accounts; block the IP at the proxy if it persists.', evidence: o.security.failedLoginBursts }) },
  backup_stale: { label: 'Master-node backup is old', unit: 'hours', eval: (o, t) => { const old = o.nodes.filter((n: any) => n.status === 'APPROVED' && n.backup_days > 0 && (!n.backup_last_at || Date.now() - Date.parse(n.backup_last_at) > t * 3600_000)); return { firing: old.length > 0, value: old.length, title: `${old.length} master node(s) have no recent backup`, detail: old.map((n: any) => n.name).join(', '), firstAction: 'Check that the node computer is on and that the service runs; run "folio-node backups" on it.' }; } },
  tenant_hot: { label: 'One company is very busy', unit: 'requests/min', eval: (o, t) => { const x = o.topTenants[0]; return { firing: !!x && x.requests >= t, value: x?.requests ?? 0, title: `${x?.name} made ${x?.requests} requests in a minute`, detail: 'It may be a script, an import or a loop in a client.', firstAction: 'Check its throttled count; per-company limits already protect the others. Contact the company if it continues.' }; } },
};

export async function evaluateAlerts(d: Deps) {
  const db = d.db.platform; const ops = await collectOps(d);
  const rules = (await sql<any>`select key, enabled, severity, threshold::float t, notify_email from alert_rules`.execute(db)).rows;
  for (const r of rules) {
    const def = RULES[r.key]; if (!def) continue;
    const v = r.enabled ? def.eval(ops, r.t) : null;
    if (v?.firing) {
      const ins = await sql<any>`insert into alerts (rule_key, severity, title, detail, first_action, evidence) values (${r.key}, ${r.severity}, ${v.title}, ${v.detail}, ${v.firstAction}, ${JSON.stringify({ value: v.value, threshold: r.t, ...(v.evidence ? { data: v.evidence } : {}) })}::jsonb)
        on conflict (rule_key) where status <> 'RESOLVED' do update set last_seen = now(), title = excluded.title, detail = excluded.detail, evidence = excluded.evidence returning id, (xmax = 0) as is_new`.execute(db);
      if (ins.rows[0]?.is_new && r.notify_email) {
        const admins = (await sql<any>`select email from platform_admins where not disabled`.execute(db)).rows;
        for (const a of admins) await sql`insert into email_outbox (tenant_id, to_email, subject, body) values (null, ${a.email}, ${`[${r.severity.toUpperCase()}] ${v.title}`}, ${`${v.detail}\n\nFirst action: ${v.firstAction}\n\nOpen the Studio > Operations > Alerts to acknowledge it.`})`.execute(db);
        await sql`update alerts set notified_at = now() where id = ${ins.rows[0].id}`.execute(db);
      }
    } else await sql`update alerts set status = 'RESOLVED', resolved_at = now() where rule_key = ${r.key} and status <> 'RESOLVED'`.execute(db);   // it stopped on its own
  }
}

// ---------------------------------------------------------------- routes
const idParam = z.object({ id: uuid }).strict(); const keyParam = z.object({ key: z.string().regex(/^[a-z_]{2,40}$/) }).strict();
const ruleBody = z.object({ enabled: z.boolean(), threshold: z.number().min(0).max(1e7), severity: z.enum(['info', 'warning', 'critical']), notifyEmail: z.boolean() }).partial().strict();
const STATUSES = ['DETECTED', 'INVESTIGATING', 'IDENTIFIED', 'MITIGATING', 'MONITORING', 'RESOLVED', 'CLOSED'] as const;
const incidentBody = z.object({ title: z.string().trim().min(3).max(200), severity: z.enum(['info', 'minor', 'major', 'critical']), note: z.string().trim().max(2000).optional(), affectedServices: z.array(z.string().trim().max(40)).max(10).optional(), affectedCompanies: z.array(uuid).max(200).optional(), detectedAt: z.string().datetime().optional(), alertId: uuid.optional() }).strict();
const incidentPatch = z.object({ rootCause: z.string().trim().max(4000), recoverySteps: z.string().trim().max(4000), prevention: z.string().trim().max(4000), affectedServices: z.array(z.string().trim().max(40)).max(10), affectedCompanies: z.array(uuid).max(200), ownerId: uuid.nullable() }).partial().strict();
const statusBody = z.object({ status: z.enum(STATUSES), note: z.string().trim().max(2000).optional() }).strict();
const noteBody = z.object({ text: z.string().trim().min(1).max(2000), kind: z.enum(['note', 'action']).default('note') }).strict();
const confirmBody = z.object({ confirm: z.literal(true) }).strict();
const groupStatus = z.object({ status: z.enum(['OPEN', 'RESOLVED', 'IGNORED']) }).strict();
const fpParam = z.object({ fp: z.string().regex(/^[0-9a-f]{40}$/) }).strict();

type Guard = { preHandler: (req: FastifyRequest, r: FastifyReply) => Promise<void> };
export function platformHealthRoutes(f: FastifyInstance, d: Deps, g: Guard) {
  const db = d.db.platform; const who = (req: FastifyRequest) => req.platformAuth!.adminId;
  const log = (req: FastifyRequest, action: string, entity: string, id: string | null, after?: unknown) => audit(db, null, { actorType: 'PLATFORM_ADMIN', actorId: who(req), action, entity, entityId: id ?? undefined, after, ip: req.ip });

  // ---- alerts
  f.get('/platform/alerts', g, async () => ({
    open: (await sql<any>`select * from alerts where status <> 'RESOLVED' order by case severity when 'critical' then 0 when 'warning' then 1 else 2 end, opened_at desc`.execute(db)).rows,
    history: (await sql<any>`select * from alerts where status = 'RESOLVED' order by resolved_at desc limit 30`.execute(db)).rows,
    rules: (await sql<any>`select key, enabled, severity, threshold::float threshold, notify_email from alert_rules order by key`.execute(db)).rows.map((r: any) => ({ ...r, label: RULES[r.key]?.label, unit: RULES[r.key]?.unit })) }));
  f.patch('/platform/alerts/rules/:key', g, async (req) => {
    const { key } = parse(keyParam, req.params); const b = parse(ruleBody, req.body); if (!RULES[key]) throw notFound();
    const r = await sql`update alert_rules set enabled = coalesce(${b.enabled ?? null}, enabled), threshold = coalesce(${b.threshold ?? null}, threshold), severity = coalesce(${b.severity ?? null}, severity), notify_email = coalesce(${b.notifyEmail ?? null}, notify_email), updated_at = now() where key = ${key} returning key`.execute(db);
    if (!r.rows.length) throw notFound(); await log(req, 'alert.rule_changed', 'alert_rule', null, { key, ...b }); return { key };
  });
  f.post('/platform/alerts/:id/ack', g, async (req) => {
    const { id } = parse(idParam, req.params); const r = await sql`update alerts set status = 'ACKNOWLEDGED', acknowledged_by = ${who(req)} where id = ${id} and status = 'FIRING' returning id`.execute(db); if (!r.rows.length) throw notFound();
    await log(req, 'alert.acknowledged', 'alert', id); return { id, status: 'ACKNOWLEDGED' };
  });

  // ---- error groups
  f.get('/platform/errors', g, async (req) => {
    const st = (req.query as any)?.status; const rows = (await sql<any>`select fingerprint, category, severity, message, route, version, first_seen, last_seen, occurrences, status, (select count(distinct affected_company) from error_events e where e.fingerprint = g.fingerprint)::int as companies from error_groups g where ${st ? sql`status = ${String(st)}` : sql`true`} order by last_seen desc limit 50`.execute(db)).rows;
    return { groups: rows, newestHour: Number((await sql<any>`select count(*)::int c from error_groups where first_seen > now() - interval '1 hour'`.execute(db)).rows[0].c) };
  });
  f.get('/platform/errors/:fp', g, async (req) => {
    const { fp } = parse(fpParam, req.params); const gr = (await sql<any>`select * from error_groups where fingerprint = ${fp}`.execute(db)).rows[0]; if (!gr) throw notFound();
    return { group: gr, events: (await sql<any>`select error_id, at, service, version, environment, correlation_id, affected_company, route, method, status_code, stack, context from error_events where fingerprint = ${fp} order by at desc limit 20`.execute(db)).rows };
  });
  f.post('/platform/errors/:fp/status', g, async (req) => {
    const { fp } = parse(fpParam, req.params); const b = parse(groupStatus, req.body); const r = await sql`update error_groups set status = ${b.status} where fingerprint = ${fp} returning fingerprint`.execute(db); if (!r.rows.length) throw notFound();
    await log(req, 'error_group.status', 'error_group', null, { fp, status: b.status }); return { fingerprint: fp, status: b.status };
  });

  // ---- incident lifecycle
  f.get('/platform/incidents', g, async (req) => {
    const q = String((req.query as any)?.q ?? '').trim().slice(0, 80); const st = String((req.query as any)?.status ?? '');
    return { incidents: (await sql<any>`select id, title, severity, status, affected_services, started_at, detected_at, resolved_at, owner_id from incidents where (${q === ''} or title ilike ${'%' + q.replace(/[%_]/g, '') + '%'} or coalesce(root_cause, '') ilike ${'%' + q.replace(/[%_]/g, '') + '%'}) and (${st === ''} or status = ${st}) order by started_at desc limit 100`.execute(db)).rows };
  });
  f.get('/platform/incidents/:id', g, async (req) => {
    const { id } = parse(idParam, req.params); const i = (await sql<any>`select * from incidents where id = ${id}`.execute(db)).rows[0]; if (!i) throw notFound();
    return { incident: i, timeline: (await sql<any>`select e.at, e.kind, e.text, a.email as actor from incident_events e left join platform_admins a on a.id = e.actor where e.incident_id = ${id} order by e.at`.execute(db)).rows };
  });
  f.post('/platform/incidents', g, async (req, reply) => {
    const b = parse(incidentBody, req.body);
    const id = (await sql<{ id: string }>`insert into incidents (title, severity, note, created_by, owner_id, status, affected_services, affected_companies, detected_at, alert_id) values (${b.title}, ${b.severity}, ${b.note ?? null}, ${who(req)}, ${who(req)}, 'INVESTIGATING', ${b.affectedServices ?? []}, ${b.affectedCompanies ?? []}, ${b.detectedAt ?? null}, ${b.alertId ?? null}) returning id`.execute(db)).rows[0].id;
    await sql`insert into incident_events (incident_id, actor, kind, text) values (${id}, ${who(req)}, 'opened', ${'Opened: ' + b.title})`.execute(db); await log(req, 'incident.opened', 'incident', id, { severity: b.severity }); return reply.code(201).send({ id });
  });
  f.post('/platform/alerts/:id/incident', g, async (req, reply) => {
    const { id } = parse(idParam, req.params); const a = (await sql<any>`select * from alerts where id = ${id}`.execute(db)).rows[0]; if (!a) throw notFound();
    const sev = a.severity === 'critical' ? 'critical' : a.severity === 'warning' ? 'minor' : 'info';
    const iid = (await sql<{ id: string }>`insert into incidents (title, severity, note, created_by, owner_id, status, detected_at, alert_id) values (${a.title}, ${sev}, ${a.detail}, ${who(req)}, ${who(req)}, 'INVESTIGATING', ${a.opened_at}, ${id}) returning id`.execute(db)).rows[0].id;
    await sql`insert into incident_events (incident_id, actor, kind, text) values (${iid}, ${who(req)}, 'opened', ${'Opened from alert: ' + a.title})`.execute(db); await log(req, 'incident.opened', 'incident', iid, { fromAlert: id }); return reply.code(201).send({ id: iid });
  });
  f.patch('/platform/incidents/:id', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(incidentPatch, req.body);
    const r = await sql`update incidents set root_cause = coalesce(${b.rootCause ?? null}, root_cause), recovery_steps = coalesce(${b.recoverySteps ?? null}, recovery_steps), prevention = coalesce(${b.prevention ?? null}, prevention),
      affected_services = coalesce(${b.affectedServices ?? null}, affected_services), affected_companies = coalesce(${b.affectedCompanies ?? null}, affected_companies), owner_id = case when ${b.ownerId !== undefined} then ${b.ownerId ?? null} else owner_id end where id = ${id} returning id`.execute(db);
    if (!r.rows.length) throw notFound(); await sql`insert into incident_events (incident_id, actor, kind, text) values (${id}, ${who(req)}, 'note', 'Details updated')`.execute(db); await log(req, 'incident.updated', 'incident', id); return { id };
  });
  f.post('/platform/incidents/:id/status', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(statusBody, req.body); const cur = (await sql<any>`select status, root_cause, recovery_steps, prevention from incidents where id = ${id}`.execute(db)).rows[0]; if (!cur) throw notFound();
    if (cur.status === 'CLOSED') throw new HttpError(409, 'INCIDENT_CLOSED');
    if (b.status === 'CLOSED' && !(cur.root_cause && cur.recovery_steps && cur.prevention)) throw new HttpError(409, 'POSTMORTEM_REQUIRED');   // an incident is closed only once the cause, the recovery and the prevention are written down
    await sql`update incidents set status = ${b.status}, resolved_at = case when ${b.status} in ('RESOLVED', 'CLOSED') and resolved_at is null then now() when ${b.status} not in ('RESOLVED', 'CLOSED') then null else resolved_at end where id = ${id}`.execute(db);
    await sql`insert into incident_events (incident_id, actor, kind, text) values (${id}, ${who(req)}, ${b.status === 'CLOSED' ? 'closed' : 'status'}, ${`Status: ${cur.status} → ${b.status}${b.note ? '. ' + b.note : ''}`})`.execute(db); await log(req, 'incident.status', 'incident', id, { from: cur.status, to: b.status }); return { id, status: b.status };
  });
  f.post('/platform/incidents/:id/events', g, async (req) => {
    const { id } = parse(idParam, req.params); const b = parse(noteBody, req.body); if (!(await sql`select 1 from incidents where id = ${id}`.execute(db)).rows.length) throw notFound();
    await sql`insert into incident_events (incident_id, actor, kind, text) values (${id}, ${who(req)}, ${b.kind}, ${b.text})`.execute(db); return { ok: true };
  });

  // ---- safe recovery actions: a short allow-list, each confirmed and audited
  f.post('/platform/actions/retry-failed-emails', g, async (req) => {
    parse(confirmBody, req.body); const r = await sql`update email_outbox set attempts = 0, next_attempt_at = now(), last_error = null where sent_at is null and attempts >= 3`.execute(db);
    await log(req, 'action.retry_failed_emails', 'email_outbox', null, { count: Number(r.numAffectedRows ?? 0) }); return { retried: Number(r.numAffectedRows ?? 0) };
  });
  f.post('/platform/actions/pause-email', g, async (req) => { parse(confirmBody, req.body); await d.redis.set('email:paused', '1'); await log(req, 'action.email_paused', 'email', null); return { paused: true }; });
  f.post('/platform/actions/resume-email', g, async (req) => { parse(confirmBody, req.body); await d.redis.del('email:paused'); await log(req, 'action.email_resumed', 'email', null); return { paused: false }; });
  f.get('/platform/actions/state', g, async () => ({ emailPaused: (await d.redis.get('email:paused')) === '1' }));
}
