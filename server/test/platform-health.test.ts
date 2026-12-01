import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { Client, makePlatformAdmin, newTenant, owner, start } from './helpers.js';
import { captureError, redact } from '../src/errtrack.js';
import { evaluateAlerts } from '../src/platform-health.js';
import { publishSnapshot } from '../src/ops.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });
const until = async (fn: () => Promise<boolean>, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };

describe('health checks', () => {
  it('liveness needs nothing, readiness checks only the database and the cache', async () => {
    expect((await app.fastify.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
    const r = await app.fastify.inject({ method: 'GET', url: '/health/ready' }); expect(r.statusCode).toBe(200); expect(JSON.parse(r.body)).toEqual({ ok: true, checks: { database: true, cache: true } });
  });
});

describe('error tracking', () => {
  it('groups repeats, redacts secrets, keeps an ID per event, and is for platform admins only', async () => {
    expect(redact('login failed password=hunter2secret token: abcdefghijklmnop')).not.toMatch(/hunter2secret|abcdefghijklmnop/);
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++) ids.add(captureError(app.deps, Object.assign(new Error(`boom ${i} password=hunter2secret`), { code: 'XX000' })));
    expect(ids.size).toBe(3);
    expect(await until(async () => ((await P.get('/platform/errors')).body.groups ?? []).some((g: any) => g.occurrences >= 3))).toBe(true);
    const grp = (await P.get('/platform/errors')).body.groups.find((g: any) => g.message.includes('boom')); expect(grp.message).toContain('password=[redacted]'); expect(grp.message).not.toContain('hunter2secret');
    const detail = (await P.get(`/platform/errors/${grp.fingerprint}`)).body; expect(detail.events.length).toBeGreaterThanOrEqual(1); expect(JSON.stringify(detail)).not.toContain('hunter2secret'); expect([...ids]).toContain(detail.events[0].error_id);
    expect((await P.post(`/platform/errors/${grp.fingerprint}/status`, { status: 'IGNORED' })).status).toBe(200);
    const { c } = await newTenant(app, own); expect((await c.get('/platform/errors')).status).toBe(401); expect((await new Client(app).get('/platform/errors')).status).toBe(401);
  });
});

describe('alerts, incidents and safe actions', () => {
  it('fires once, e-mails the platform admins once, resolves on its own, and turns into an incident with a timeline', async () => {
    await publishSnapshot(app.deps);
    const mailCount = async () => Number((await sql<any>`select count(*)::int c from email_outbox where subject like '%uses%MB of memory%'`.execute(app.deps.db.platform)).rows[0].c); const before = await mailCount();   // the test DB keeps mail from earlier runs
    expect((await P.patch('/platform/alerts/rules/memory', { threshold: 1 })).status).toBe(200);          // any process uses more than 1 MB: guaranteed to fire
    await evaluateAlerts(app.deps); await evaluateAlerts(app.deps);
    let a = (await P.get('/platform/alerts')).body; const mem = a.open.filter((x: any) => x.rule_key === 'memory'); expect(mem).toHaveLength(1); expect(mem[0].first_action).toMatch(/restart/i);
    const mails = (await mailCount()) - before; expect(mails).toBeGreaterThanOrEqual(1); expect(mails).toBeLessThanOrEqual(Number((await sql<any>`select count(*)::int c from platform_admins where not disabled`.execute(app.deps.db.platform)).rows[0].c));   // once per platform admin (not once per evaluation)
    expect((await P.post(`/platform/alerts/${mem[0].id}/ack`)).status).toBe(200); expect((await P.post(`/platform/alerts/${mem[0].id}/ack`)).status).toBe(404);
    const inc = await P.post(`/platform/alerts/${mem[0].id}/incident`); expect(inc.status).toBe(201);
    expect((await P.patch('/platform/alerts/rules/memory', { threshold: 10_000_000 })).status).toBe(200); await evaluateAlerts(app.deps);
    a = (await P.get('/platform/alerts')).body; expect(a.open.some((x: any) => x.rule_key === 'memory')).toBe(false); expect(a.history.some((x: any) => x.rule_key === 'memory')).toBe(true);
    expect((await P.patch('/platform/alerts/rules/nope', { threshold: 1 })).status).toBe(404); expect((await P.patch('/platform/alerts/rules/memory', { threshold: -5 })).status).toBe(400);
    // incident lifecycle: cannot be closed until the post-mortem is written; closed incidents are final
    const id = inc.body.id; expect((await P.post(`/platform/incidents/${id}/status`, { status: 'IDENTIFIED', note: 'a process leaks' })).status).toBe(200);
    expect((await P.post(`/platform/incidents/${id}/status`, { status: 'CLOSED' })).body.error.code).toBe('POSTMORTEM_REQUIRED');
    expect((await P.patch(`/platform/incidents/${id}`, { rootCause: 'cache growth', recoverySteps: 'restarted the process', prevention: 'cap the cache', affectedServices: ['api'] })).status).toBe(200);
    expect((await P.post(`/platform/incidents/${id}/events`, { text: 'restarted container 2', kind: 'action' })).status).toBe(200);
    expect((await P.post(`/platform/incidents/${id}/status`, { status: 'CLOSED' })).status).toBe(200); expect((await P.post(`/platform/incidents/${id}/status`, { status: 'MONITORING' })).status).toBe(409);
    const d = (await P.get(`/platform/incidents/${id}`)).body; expect(d.incident).toMatchObject({ status: 'CLOSED', root_cause: 'cache growth' }); expect(d.incident.resolved_at).toBeTruthy(); expect(d.timeline.map((e: any) => e.kind)).toEqual(expect.arrayContaining(['opened', 'status', 'action', 'closed']));
    expect((await P.get('/platform/incidents?q=cache')).body.incidents.some((i: any) => i.id === id)).toBe(true); expect((await P.get('/platform/incidents?q=zzzzzz')).body.incidents).toHaveLength(0);
  });
  it('only runs allow-listed actions, only when confirmed, and records them', async () => {
    expect((await P.post('/platform/actions/pause-email', {})).status).toBe(400); expect((await P.post('/platform/actions/pause-email', { confirm: false })).status).toBe(400);
    expect((await P.post('/platform/actions/pause-email', { confirm: true })).body).toEqual({ paused: true }); expect((await P.get('/platform/actions/state')).body.emailPaused).toBe(true);
    expect((await P.post('/platform/actions/resume-email', { confirm: true })).body).toEqual({ paused: false });
    expect((await P.post('/platform/actions/retry-failed-emails', { confirm: true })).status).toBe(200); expect((await P.post('/platform/actions/shell', { confirm: true })).status).toBe(404);
    const n = Number((await sql<any>`select count(*)::int c from audit_log where action like 'action.%' and tenant_id is null`.execute(app.deps.db.platform)).rows[0].c); expect(n).toBeGreaterThanOrEqual(3);
  });
});
