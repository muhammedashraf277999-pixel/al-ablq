import cluster from 'node:cluster';
import { availableParallelism } from 'node:os';
import { loadConfig } from './config.js';

const cfg = loadConfig();

// Several processes share the same port (the OS spreads connections between them). The primary only supervises: it restarts a process that dies. Nothing is kept in a process
// that another one needs (sessions, rate limits and revocations live in Redis, data in PostgreSQL), so any process can answer any request.
const workers = cfg.WORKERS === 0 ? Math.min(availableParallelism(), 8) : cfg.WORKERS;
if (workers > 1 && cluster.isPrimary) {
  let quitting = false;
  const spawn = (leader: boolean) => { const w = cluster.fork({ FOLIO_LEADER: leader ? '1' : '0' }); w.on('exit', (code) => { if (quitting) return; console.error(`worker ${w.process.pid} exited (${code}); starting another`); setTimeout(() => spawn(leader), 1000); }); };
  for (let i = 0; i < workers; i++) spawn(i === 0);
  // Stopping: pass the signal on (each process drains itself), do not restart them, leave when all are gone.
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { quitting = true; for (const w of Object.values(cluster.workers ?? {})) w?.process.kill('SIGTERM'); const t = setInterval(() => { if (!Object.values(cluster.workers ?? {}).some((w) => w && !w.isDead())) process.exit(0); }, 200); t.unref; });
  console.log(`started ${workers} server processes`);
} else {
  const { buildApp } = await import('./app.js');
  const app = await buildApp(cfg, { logger: true });
  // Background jobs run in one process at a time: the leader, chosen by a renewing lock in Redis (works across containers and servers; another process takes over if the leader stops).
  const { Leader } = await import('./leader.js'); const { startOpsPublisher, recordDeployment } = await import('./ops.js');
  let recorded = false; const leader = new Leader(app.deps.redis, 'leader:jobs', 20_000, (is) => { app.fastify.log.info({ leader: is }, 'job leadership'); if (is && !recorded) { recorded = true; void recordDeployment(app.deps); } });
  {
    const { runScheduled } = await import('./jobs.js'); const { deliverOutbox } = await import('./mailer.js'); const { trackJob } = await import('./ops.js'); const { evaluateAlerts } = await import('./platform-health.js');
    const every = (name: string, ms: number, fn: () => Promise<unknown>) => setInterval(() => { if (leader.is) trackJob(app.deps, name, fn).catch((e) => app.fastify.log.error({ type: e?.name, job: name }, 'background job failed')); }, ms).unref();
    every('licence-reminders', 15 * 60_000, () => runScheduled(app.deps));
    every('email-delivery', 5_000, () => deliverOutbox(app.deps));
    every('alert-evaluation', 30_000, () => evaluateAlerts(app.deps));
    const { maintenanceTick } = await import('./devops.js'); every('maintenance-windows', 30_000, () => maintenanceTick(app.deps));
    const { processAnnouncements } = await import('./announce.js'); every('announcements', 15_000, () => processAnnouncements(app.deps, app.push));
    const { recordHistory } = await import('./ops.js'); every('ops-history', 60_000, () => recordHistory(app.deps));
    const { runRetention } = await import('./retention.js'); every('retention', 6 * 3_600_000, () => runRetention(app.deps));
    leader.start();
  }
  startOpsPublisher(app.deps);
  await app.fastify.listen({ port: cfg.PORT, host: '0.0.0.0' });
  // Graceful stop: say "not ready" first so the proxy stops sending new requests, wait for the proxy to notice, finish what is running, then exit. A hard limit prevents a hung stop.
  const { drain } = await import('./platform-health.js');
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { if (stopping) return; stopping = true; drain.on = true; app.fastify.log.info({ sig }, 'draining'); void leader.stop();   // hand the jobs over at once instead of after the lock expires
    setTimeout(() => process.exit(1), cfg.DRAIN_TIMEOUT_MS + cfg.DRAIN_WAIT_MS).unref();
    setTimeout(() => { app.close().then(() => process.exit(0), () => process.exit(1)); }, cfg.DRAIN_WAIT_MS); });
  if (cfg.STUDIO_PORT) { // second listener for the Licence Studio; the onRequest hook in app.ts keeps each port to its own pages
    const { createServer } = await import('node:http');
    createServer((req, res) => app.fastify.routing(req, res)).listen(cfg.STUDIO_PORT, '0.0.0.0');
    app.fastify.log.info(`Licence Studio on port ${cfg.STUDIO_PORT}`);
  }
}
