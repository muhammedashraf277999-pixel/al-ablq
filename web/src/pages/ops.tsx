// Operations Center: real measurements from the running servers and the database. Nothing here is estimated or made up; an empty box means nothing was measured.
import { useEffect, useState } from 'react';
import { Badge, Skeleton } from '../ui';

const bytes = (n: number) => (n > 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.round(n / 1e3) + ' KB');
const up = (s: number) => (s > 86400 ? Math.floor(s / 86400) + ' d ' + Math.floor((s % 86400) / 3600) + ' h' : s > 3600 ? Math.floor(s / 3600) + ' h ' + Math.floor((s % 3600) / 60) + ' m' : Math.floor(s / 60) + ' m ' + (s % 60) + ' s');
const ms = (v: number | null) => (v === null ? '—' : v === Infinity ? '> 5 s' : '≤ ' + v + ' ms');
const ago = (iso: string | null) => { if (!iso) return 'never'; const s = Math.round((Date.now() - Date.parse(iso)) / 1000); return s < 90 ? s + ' s ago' : s < 5400 ? Math.round(s / 60) + ' min ago' : s < 172800 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago'; };

function Kpi({ label, value, sub, tone }: { label: string; value: string | number; sub?: string; tone?: 'ok' | 'warn' | 'bad' }) {
  return <div className={`card kpi${tone ? ' k-' + tone : ''}`}><span className="l">{label}</span><span className="v num">{value}</span>{sub && <span className="s">{sub}</span>}</div>;
}

function Spark({ label, vals, unit }: { label: string; vals: (number | null)[]; unit: string }) {
  const v = vals.map((x) => x ?? 0); const max = Math.max(1, ...v); const w = 240, h = 48; const pts = v.map((y, i) => `${(i / Math.max(1, v.length - 1)) * w},${h - 3 - (y / max) * (h - 8)}`).join(' ');
  return <div className="stack" style={{ gap: 2 }}><div className="small mute">{label}</div><svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} role="img" aria-label={label}><polyline points={pts} fill="none" stroke="var(--accent, #3fc4ce)" strokeWidth="1.6" strokeLinejoin="round" /></svg>
    <div className="small num">now {v.at(-1) ?? 0} {unit} · peak {max} {unit}</div></div>;
}
function History({ call }: { call: (m: string, path: string, body?: unknown) => Promise<any> }) {
  const [m, setM] = useState(180); const [s, setS] = useState<any[] | null>(null);
  useEffect(() => { let on = true; const go = async () => { try { const r = await call('GET', `/platform/ops/history?minutes=${m}`); if (on) setS(r.samples); } catch { /* keep the last picture */ } }; void go(); const id = setInterval(go, 60_000); return () => { on = false; clearInterval(id); }; }, [m]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="card stack"><div className="row" style={{ gap: 8 }}><h3 style={{ flex: 1 }}>History</h3><select className="input" value={m} onChange={(e) => setM(Number(e.target.value))} aria-label="period"><option value={60}>1 hour</option><option value={180}>3 hours</option><option value={720}>12 hours</option><option value={1440}>24 hours</option></select></div>
    {!s || s.length < 2 ? <div className="mute small">Collecting: one sample a minute, kept 24 hours. Check back in a few minutes.</div> : <div className="grid2"><Spark label="Requests / s" vals={s.map((x) => x.rps)} unit="" /><Spark label="Latency p95 (ms)" vals={s.map((x) => (x.p95 === Infinity ? 5000 : x.p95))} unit="ms" /><Spark label="Errors %" vals={s.map((x) => x.err)} unit="%" /><Spark label="CPU % (busiest process)" vals={s.map((x) => x.cpu)} unit="%" /><Spark label="Memory MB (largest process)" vals={s.map((x) => x.mem)} unit="MB" /><Spark label="DB connections" vals={s.map((x) => x.db)} unit="" /></div>}</div>;
}

export function OpsTab({ call }: { call: (m: string, path: string, body?: unknown) => Promise<any> }) {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState(''); const [inc, setInc] = useState({ title: '', severity: 'minor', note: '' });
  const load = async () => { try { setD(await call('GET', '/platform/ops')); setErr(''); } catch { setErr('Could not load measurements.'); } };
  useEffect(() => { void load(); const id = setInterval(load, 10_000); return () => clearInterval(id); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return err ? <div className="banner bad" role="alert">{err}</div> : <Skeleton rows={5} />;
  const a = d.api; const total = a.hist.reduce((x: number, y: number) => x + y, 0) || 1; const labels = [...a.buckets.map((b: number) => '≤ ' + b), '> 5000'];
  const open = d.incidents.filter((i: any) => i.status === 'OPEN');
  const dbTone = d.database.maxConnections && d.database.connections > d.database.maxConnections * 0.8 ? 'bad' : undefined;
  return <div className="stack" data-testid="ops">
    {err && <div className="banner warn" role="status">{err} Showing the last data received.</div>}
    {open.length > 0 && <div className="banner bad" role="alert"><b>{open.length} open incident{open.length > 1 ? 's' : ''}:</b> {open.map((i: any) => i.title).join(' · ')}</div>}
    <div className="kpis">
      <Kpi label="Server processes" value={d.instances.length} sub={d.instances.length === 0 ? 'none reported in the last 25 s' : d.instances.map((i: any) => i.version).filter((v: string, k: number, arr: string[]) => arr.indexOf(v) === k).join(', ')} tone={d.instances.length === 0 ? 'bad' : 'ok'} />
      <Kpi label="Requests / s" value={a.requestsPerSecond} sub={`last ${a.windowSeconds} s: ${a.requests}`} />
      <Kpi label="Latency p95" value={ms(a.p95)} sub={`p50 ${ms(a.p50)} · p99 ${ms(a.p99)}`} tone={a.p95 !== null && a.p95 > 1000 ? 'warn' : undefined} />
      <Kpi label="Server errors" value={a.errorRatePct + '%'} sub={`${a.serverErrors} errors · ${a.shed} shed (busy) · ${a.clientErrors} client`} tone={a.serverErrors > 0 ? 'bad' : 'ok'} />
      <Kpi label="Database connections" value={`${d.database.connections} / ${d.database.maxConnections || '?'}`} sub={`size ${bytes(d.database.sizeBytes)}`} tone={dbTone} />
      <Kpi label="Email queue" value={d.queues.email.pending} sub={d.queues.email.stuck ? `${d.queues.email.stuck} failing` : 'none failing'} tone={d.queues.email.stuck ? 'warn' : undefined} />
    </div>

    <History call={call} />
    <div className="card stack"><h3>Application instances</h3>{d.instances.length === 0 ? <div className="mute">No process has reported in the last 25 seconds.</div> : <table><thead><tr><th>Host · pid</th><th>Version</th><th>Up</th><th>CPU</th><th>Memory</th><th>Event loop p99</th><th>In flight</th><th>DB pool (used / idle / waiting)</th><th>Redis</th></tr></thead>
      <tbody>{d.instances.map((i: any) => <tr key={i.host + i.pid}><td dir="ltr">{i.host} · {i.pid}</td><td>{i.version}</td><td>{up(i.uptimeS)}</td><td className="num">{i.cpuPct}%</td><td className="num">{i.rssMb} MB</td><td className="num">{i.eventLoopP99Ms} ms</td><td className="num">{i.inflight}</td>
        <td className="num">{i.db.total - i.db.idle} / {i.db.idle} / <b style={{ color: i.db.waiting > 0 ? 'var(--bad)' : undefined }}>{i.db.waiting}</b></td><td className="num">{i.redisMs === null ? 'down' : i.redisMs + ' ms'}</td></tr>)}</tbody></table>}</div>

    <div className="grid2">
      <div className="card stack"><h3>Response time, last {a.windowSeconds} s</h3>{a.requests === 0 ? <div className="mute">No requests in this window.</div> : labels.map((l: string, i: number) => <div key={l} className="row" style={{ gap: 8 }}><span className="small num" style={{ width: 64, textAlign: 'end' }}>{l} ms</span>
        <div className="meter" style={{ flex: 1 }}><i style={{ width: `${(a.hist[i] / total) * 100}%` }} /></div><span className="small num" style={{ width: 44 }}>{a.hist[i]}</span></div>)}</div>
      <div className="card stack"><h3>Database</h3><table><tbody>
        <tr><td>Size</td><td className="num">{bytes(d.database.sizeBytes)}</td></tr><tr><td>Connections</td><td className="num">{d.database.connections} of {d.database.maxConnections || '?'}</td></tr>
        <tr><td>Replicas</td><td>{d.database.replicas === null ? <span className="mute">cannot be read here</span> : d.database.replicas === 0 ? <Badge tone="warn">none configured</Badge> : <Badge tone="ok">{d.database.replicas} streaming</Badge>}</td></tr>
        <tr><td>Replication lag</td><td className="num">{d.database.replicationLagSeconds === null ? '—' : d.database.replicationLagSeconds.toFixed(1) + ' s'}</td></tr>
        <tr><td>Storage volume</td><td className="num">{d.disk ? `${d.disk.freeGb} GB free of ${d.disk.totalGb} GB` : '—'}</td></tr>
        <tr><td>Oldest unsent e-mail</td><td className="num">{d.queues.email.oldest_s == null ? '—' : up(d.queues.email.oldest_s)}</td></tr></tbody></table></div>
    </div>

    <div className="grid2">
      <div className="card stack"><h3>Companies</h3><div className="row wrap">{Object.entries(d.tenants).map(([k, v]) => <Badge key={k} tone={k === 'ACTIVE' ? 'ok' : 'warn'}>{k} {v as number}</Badge>)}</div>
        <h3 style={{ marginTop: 8 }}>Busiest in the last minute</h3>{d.topTenants.length === 0 ? <div className="mute">No signed-in traffic.</div> : <table><thead><tr><th>Company</th><th className="num">Requests</th><th className="num">Avg ms</th><th className="num">Errors</th><th className="num">Throttled</th></tr></thead>
          <tbody>{d.topTenants.map((t: any) => <tr key={t.tenant}><td>{t.name}</td><td className="num">{t.requests}</td><td className="num">{t.avgMs}</td><td className="num">{t.errors}</td><td className="num">{t.throttled}</td></tr>)}</tbody></table>}</div>
      <div className="card stack"><h3>Security, last 24 hours</h3><table><tbody>{['auth.login', 'auth.login_mobile', 'auth.login_failed', 'auth.recovery_code_used', 'node.approved', 'node.revoked', 'data.erased', 'user.self_deleted'].map((k) => <tr key={k}><td dir="ltr">{k}</td><td className="num">{d.security.last24h[k] ?? 0}</td></tr>)}</tbody></table>
        {d.security.failedLoginBursts.length > 0 ? <div className="banner warn" role="status">{d.security.failedLoginBursts.map((b: any) => `${b.tenant}: ${b.failedLastHour} failed sign-ins in the last hour`).join(' · ')}</div> : <div className="mute small">No company had 10 or more failed sign-ins in the last hour.</div>}</div>
    </div>

    <div className="grid2">
      <div className="card stack"><h3>Mobile</h3><table><tbody><tr><td>Active app sessions</td><td className="num">{d.mobile.devices}</td></tr><tr><td>App sign-ins, 24 h</td><td className="num">{d.mobile.logins24h}</td></tr></tbody></table><div className="mute small">Offline queues live on the phones; their sync results are not reported to the server.</div></div>
      <div className="card stack"><h3>Slowest database transactions (over 1 s)</h3>{d.slowTransactions.length === 0 ? <div className="mute">None recorded.</div> : <table><tbody>{d.slowTransactions.map((s: any, i: number) => <tr key={i}><td className="num">{s.ms} ms</td><td className="mute small">{ago(s.at)}</td><td className="mute small" dir="ltr">{s.tenant ?? ''}</td></tr>)}</tbody></table>}</div>
    </div>

    <div className="card stack"><h3>Master nodes and their local backups</h3>{d.nodes.length === 0 ? <div className="mute">No master nodes.</div> : <table><thead><tr><th>Node</th><th>Company</th><th>Status</th><th>Last seen</th><th>Backups kept</th><th>Last backup</th><th className="num">Copies</th></tr></thead>
      <tbody>{d.nodes.map((n: any) => <tr key={n.id}><td>{n.name}</td><td>{n.company}</td><td><Badge tone={n.status === 'APPROVED' ? 'ok' : 'warn'}>{n.status}</Badge></td><td>{ago(n.last_seen_at)}</td><td>{n.backup_days === 0 ? 'off' : n.backup_days + ' days'}</td>
        <td><Badge tone={n.backup_days > 0 && (!n.backup_last_at || Date.now() - Date.parse(n.backup_last_at) > 36 * 3600_000) ? 'bad' : 'ok'}>{ago(n.backup_last_at)}</Badge></td><td className="num">{n.backup_count} · {bytes(Number(n.backup_bytes))}</td></tr>)}</tbody></table>}
      <div className="mute small">Backups of the main server's database are made by deploy/backup.sh on the host; they are not visible to this page.</div></div>

    <div className="card stack"><h3>Incidents</h3>
      <form className="row wrap" onSubmit={async (e) => { e.preventDefault(); try { await call('POST', '/platform/incidents', { title: inc.title.trim(), severity: inc.severity, ...(inc.note.trim() ? { note: inc.note.trim() } : {}) }); setInc({ title: '', severity: 'minor', note: '' }); await load(); } catch { setErr('Could not record the incident.'); } }}>
        <input value={inc.title} onChange={(e) => setInc({ ...inc, title: e.target.value })} placeholder="What happened" required minLength={3} maxLength={200} style={{ flex: 2, minWidth: 200 }} aria-label="Incident title" />
        <select value={inc.severity} onChange={(e) => setInc({ ...inc, severity: e.target.value })} aria-label="Severity" style={{ width: 130 }}>{['info', 'minor', 'major', 'critical'].map((s) => <option key={s}>{s}</option>)}</select>
        <input value={inc.note} onChange={(e) => setInc({ ...inc, note: e.target.value })} placeholder="Note (optional)" maxLength={2000} style={{ flex: 2, minWidth: 160 }} aria-label="Note" /><button className="btn primary">Record incident</button></form>
      {d.incidents.length === 0 ? <div className="mute">No incidents recorded.</div> : <table><tbody>{d.incidents.map((i: any) => <tr key={i.id}><td><Badge tone={i.severity === 'critical' || i.severity === 'major' ? 'bad' : i.severity === 'minor' ? 'warn' : undefined}>{i.severity}</Badge></td><td><b>{i.title}</b>{i.note && <div className="mute small">{i.note}</div>}</td><td className="mute small">{ago(i.started_at)}</td>
        <td>{i.status === 'OPEN' ? <button className="btn sm" onClick={async () => { try { await call('POST', `/platform/incidents/${i.id}/resolve`, {}); await load(); } catch { setErr('Could not resolve.'); } }}>Resolve</button> : <Badge tone="ok">resolved {ago(i.resolved_at)}</Badge>}</td></tr>)}</tbody></table>}</div>

    <div className="card stack"><h3>Deployment history</h3>{d.deployments.length === 0 ? <div className="mute">Recorded when a server process starts.</div> : <table><tbody>{d.deployments.map((x: any, i: number) => <tr key={i}><td>{x.version}</td><td dir="ltr">{x.host} · {x.pid}</td><td className="mute small">{new Date(x.started_at).toLocaleString()}</td></tr>)}</tbody></table>}</div>
    <div className="mute small">Updated {ago(d.generatedAt)} · refreshes every 10 s. Each server process publishes its own measurements every 5 s; a process that stops publishing disappears after 25 s.</div>
  </div>;
}
