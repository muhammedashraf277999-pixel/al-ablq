import { monitorEventLoopDelay } from 'node:perf_hooks';
import { hostname, loadavg } from 'node:os';
import { readFileSync } from 'node:fs';

/**
 * What this server process measures about itself. Everything shown in the Operations Center comes from here (and from the database), nothing is invented.
 * Latency is kept as a histogram over the last minute (12 slots of 5 s), so percentiles describe NOW, not the whole life of the process; histograms from several processes add up exactly.
 */
export const BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000] as const;   // the last bucket is "slower than 5 s"
const SLOTS = 12, SLOT_MS = 5000;
interface Slot { t: number; hist: number[]; n: number; e4: number; e5: number; busy: number }
const slot = (t: number): Slot => ({ t, hist: new Array(BUCKETS_MS.length + 1).fill(0), n: 0, e4: 0, e5: 0, busy: 0 });

export class Metrics {
  readonly started = Date.now(); total = 0; loginRateLimited = 0;
  private slots: Slot[] = [slot(Math.floor(Date.now() / SLOT_MS))];
  private tenants = new Map<string, { n: number; err: number; busy: number; ms: number }>(); private tenantsAt = Date.now();
  slow: { at: string; ms: number; tenant: string | null }[] = [];
  private eld = monitorEventLoopDelay({ resolution: 20 }); private cpu = process.cpuUsage(); private cpuAt = Date.now();
  constructor() { this.eld.enable(); }
  private netPrev: { rx: number; tx: number; at: number } | null = null;
  /** Network bytes per second since the last look (all non-loopback interfaces; Linux only, null elsewhere). */
  private net(): { rxBps: number; txBps: number } | null {
    try { let rx = 0, tx = 0; for (const l of readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) { const [n, rest] = l.split(':'); if (!rest || n.trim() === 'lo') continue; const c = rest.trim().split(/\s+/).map(Number); rx += c[0]; tx += c[8]; }
      const now = Date.now(), p = this.netPrev; this.netPrev = { rx, tx, at: now }; if (!p || now <= p.at) return null; return { rxBps: Math.round((rx - p.rx) / ((now - p.at) / 1000)), txBps: Math.round((tx - p.tx) / ((now - p.at) / 1000)) }; } catch { return null; }
  }

  private cur(now = Date.now()): Slot {
    const t = Math.floor(now / SLOT_MS); let s = this.slots[this.slots.length - 1];
    if (s.t !== t) { s = slot(t); this.slots.push(s); if (this.slots.length > SLOTS) this.slots.shift(); }
    return s;
  }
  /** One finished request. [tenant] is known only for signed-in requests. */
  record(status: number, ms: number, tenant?: string) {
    const s = this.cur(); this.total++; s.n++;
    let i = BUCKETS_MS.findIndex((b) => ms <= b); if (i < 0) i = BUCKETS_MS.length; s.hist[i]++;
    if (status >= 500 && status !== 503) s.e5++; else if (status === 503) s.busy++; else if (status >= 400) s.e4++;
    if (status === 429) this.loginRateLimited++;
    if (tenant) {
      if (Date.now() - this.tenantsAt > 60_000) { this.tenants.clear(); this.tenantsAt = Date.now(); }
      const t = this.tenants.get(tenant) ?? { n: 0, err: 0, busy: 0, ms: 0 }; t.n++; t.ms += ms; if (status >= 500) t.err++; if (status === 429) t.busy++; this.tenants.set(tenant, t);
    }
  }
  /** A database transaction that took long: the nearest thing to a slow-query log without extensions. */
  recordSlow(ms: number, tenant: string | null) { this.slow.unshift({ at: new Date().toISOString(), ms: Math.round(ms), tenant }); if (this.slow.length > 30) this.slow.pop(); }

  snapshot(extra: { inflight: number; db: { total: number; idle: number; waiting: number }; redisMs: number | null; version: string }) {
    const now = Date.now(); this.cur(now); const live = this.slots.filter((s) => now - s.t * SLOT_MS < SLOTS * SLOT_MS);
    const hist = new Array(BUCKETS_MS.length + 1).fill(0); let n = 0, e4 = 0, e5 = 0, busy = 0; for (const s of live) { s.hist.forEach((v, i) => (hist[i] += v)); n += s.n; e4 += s.e4; e5 += s.e5; busy += s.busy; }
    const cu = process.cpuUsage(this.cpu); const cpuPct = Math.min(100 * 4, Math.round((100 * (cu.user + cu.system) / 1000) / Math.max(1, now - this.cpuAt))); this.cpu = process.cpuUsage(); this.cpuAt = now;
    const m = process.memoryUsage(); const top = [...this.tenants.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 8).map(([tenant, v]) => ({ tenant, requests: v.n, errors: v.err, throttled: v.busy, avgMs: Math.round(v.ms / v.n) }));
    return { host: hostname(), pid: process.pid, version: extra.version, at: new Date(now).toISOString(), uptimeS: Math.round((now - this.started) / 1000), totalRequests: this.total,
      window: { seconds: SLOTS * SLOT_MS / 1000, requests: n, clientErrors: e4, serverErrors: e5, shed: busy, hist }, inflight: extra.inflight,
      cpuPct, rssMb: Math.round(m.rss / 1048576), heapMb: Math.round(m.heapUsed / 1048576), eventLoopP99Ms: Math.round(this.eld.percentile(99) / 1e6 * 10) / 10, loadAvg1: Math.round(loadavg()[0] * 100) / 100, net: this.net(), db: extra.db, redisMs: extra.redisMs, topTenants: top, slow: this.slow.slice(0, 10) };
  }
}
export const metrics = new Metrics();

/** p50/p95/p99 (upper bucket edge, in ms) from a merged histogram; null when there were no requests. */
export function percentiles(hist: number[]) {
  const n = hist.reduce((a, b) => a + b, 0); if (!n) return { p50: null, p95: null, p99: null };
  const at = (q: number) => { let acc = 0; for (let i = 0; i < hist.length; i++) { acc += hist[i]; if (acc >= q * n) return i < BUCKETS_MS.length ? BUCKETS_MS[i] : Infinity; } return Infinity; };
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}
