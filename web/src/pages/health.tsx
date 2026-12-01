// Studio: alerts, errors, incidents, sign-in security and announcements. English, left-to-right, like the rest of the platform console.
import { useEffect, useState } from 'react';
import { Badge, Skeleton } from '../ui';

type Call = (m: string, path: string, body?: unknown) => Promise<any>;
const when = (s?: string | null) => (s ? new Date(s).toLocaleString() : '—');
const tone = (s: string): any => (['critical', 'CRITICAL', 'FAILED'].includes(s) ? 'bad' : ['warning', 'major', 'ACKNOWLEDGED', 'PENDING'].includes(s) ? 'warn' : 'ok');
const STATUSES = ['DETECTED', 'INVESTIGATING', 'IDENTIFIED', 'MITIGATING', 'MONITORING', 'RESOLVED', 'CLOSED'];

function useLoad(call: Call, path: string) {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState('');
  const load = async () => { try { setD(await call('GET', path)); setErr(''); } catch (e: any) { setErr(e?.message ?? 'Could not load'); } };
  useEffect(() => { void load(); }, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  return { d, err, load };
}
const Err = ({ m }: { m: string }) => (m ? <div className="banner bad" role="alert">{m}</div> : null);

function Alerts({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/alerts'); const [msg, setMsg] = useState('');
  const run = async (fn: () => Promise<any>, ok: string) => { try { await fn(); setMsg(ok); await load(); } catch (e: any) { setMsg(e?.message ?? 'Failed'); } };
  if (!d) return err ? <Err m={err} /> : <Skeleton rows={4} />;
  return <div className="stack">{msg && <div className="banner" role="status">{msg}</div>}
    <div className="card stack"><h3>Open alerts</h3>{d.open.length === 0 ? <div className="mute">Nothing is firing.</div> : d.open.map((a: any) => <div key={a.id} className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
      <Badge tone={tone(a.severity)}>{a.severity}</Badge><div style={{ flex: 1, minWidth: 200 }}><b>{a.title}</b><div className="mute small">{a.detail} · since {when(a.opened_at)}</div>{a.first_action && <div className="small">First step: {a.first_action}</div>}</div>
      {a.status === 'OPEN' && <button className="btn sm" onClick={() => run(() => call('POST', `/platform/alerts/${a.id}/ack`), 'Acknowledged')}>Acknowledge</button>}
      <button className="btn sm" onClick={() => run(() => call('POST', `/platform/alerts/${a.id}/incident`), 'Incident opened')}>Open incident</button></div>)}</div>
    <div className="card stack"><h3>Rules</h3><table><thead><tr><th>Rule</th><th>Threshold</th><th>Severity</th><th>On</th><th>E-mail</th></tr></thead><tbody>{d.rules.map((r: any) => <tr key={r.key}><td>{r.label}</td>
      <td><input className="input" type="number" style={{ width: 90 }} defaultValue={r.threshold} aria-label={`${r.label} threshold`} onBlur={(e) => Number(e.target.value) !== r.threshold && run(() => call('PATCH', `/platform/alerts/rules/${r.key}`, { threshold: Number(e.target.value) }), 'Saved')} /> <span className="mute small">{r.unit}</span></td>
      <td>{r.severity}</td><td><input type="checkbox" checked={r.enabled} aria-label={`${r.label} enabled`} onChange={(e) => run(() => call('PATCH', `/platform/alerts/rules/${r.key}`, { enabled: e.target.checked }), 'Saved')} /></td>
      <td><input type="checkbox" checked={r.notify_email} aria-label={`${r.label} e-mail`} onChange={(e) => run(() => call('PATCH', `/platform/alerts/rules/${r.key}`, { notifyEmail: e.target.checked }), 'Saved')} /></td></tr>)}</tbody></table></div>
    <div className="card stack"><h3>Recently resolved</h3>{d.history.length === 0 ? <div className="mute">None yet.</div> : d.history.slice(0, 10).map((a: any) => <div key={a.id} className="small">{a.title} — resolved {when(a.resolved_at)}</div>)}</div></div>;
}

function Errors({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/errors'); const [open, setOpen] = useState<any>(null);
  if (!d) return err ? <Err m={err} /> : <Skeleton rows={4} />;
  const show = async (fp: string) => setOpen(await call('GET', `/platform/errors/${fp}`));
  return <div className="stack"><div className="card stack"><h3>Error groups <span className="mute small">({d.newestHour} new in the last hour)</span></h3>
    <table><thead><tr><th>Error</th><th>Where</th><th>Times</th><th>Last seen</th><th>Status</th></tr></thead><tbody>{d.groups.length === 0 ? <tr><td className="mute" colSpan={5}>No errors recorded.</td></tr> : d.groups.map((g: any) => <tr key={g.fingerprint}>
      <td><button className="btn sm" onClick={() => show(g.fingerprint)}>{g.name}</button><div className="mute small">{g.message}</div></td><td className="small">{g.route ?? g.category}</td><td className="num">{g.occurrences}</td><td className="small">{when(g.last_seen)}</td>
      <td><select className="input" value={g.status} aria-label="status" onChange={async (e) => { await call('POST', `/platform/errors/${g.fingerprint}/status`, { status: e.target.value }); await load(); }}>{['OPEN', 'RESOLVED', 'IGNORED'].map((s) => <option key={s}>{s}</option>)}</select></td></tr>)}</tbody></table></div>
    {open && <div className="card stack"><h3>Latest events</h3><button className="btn sm" onClick={() => setOpen(null)}>Close</button>{open.events.slice(0, 5).map((e: any) => <div key={e.error_id} className="small"><b dir="ltr">{e.error_id}</b> · {when(e.at)} · {e.method} {e.route} · {e.status_code}<pre dir="ltr" style={{ whiteSpace: 'pre-wrap', fontSize: 11 }}>{e.stack}</pre></div>)}</div>}</div>;
}

function Incidents({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/incidents'); const [open, setOpen] = useState<any>(null); const [f, setF] = useState({ title: '', severity: 'minor', note: '' }); const [note, setNote] = useState(''); const [msg, setMsg] = useState('');
  const show = async (id: string) => setOpen(await call('GET', `/platform/incidents/${id}`));
  const wrap = async (fn: () => Promise<any>) => { try { await fn(); setMsg(''); await load(); if (open) await show(open.incident.id); } catch (e: any) { setMsg(e?.message ?? 'Failed'); } };
  if (!d) return err ? <Err m={err} /> : <Skeleton rows={4} />;
  const i = open?.incident;
  return <div className="stack">{msg && <div className="banner bad" role="alert">{msg}</div>}
    <form className="card stack" onSubmit={(e) => { e.preventDefault(); void wrap(async () => { await call('POST', '/platform/incidents', { title: f.title, severity: f.severity, note: f.note || undefined }); setF({ title: '', severity: 'minor', note: '' }); }); }}>
      <h3>Open an incident</h3><input className="input" placeholder="What is wrong?" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} required minLength={3} />
      <div className="row" style={{ gap: 8 }}><select className="input" value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}>{['info', 'minor', 'major', 'critical'].map((s) => <option key={s}>{s}</option>)}</select><input className="input" style={{ flex: 1 }} placeholder="First note (optional)" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /><button className="btn primary">Open</button></div></form>
    <div className="card"><table><thead><tr><th>Incident</th><th>Severity</th><th>Status</th><th>Started</th></tr></thead><tbody>{d.incidents.length === 0 ? <tr><td className="mute" colSpan={4}>No incidents.</td></tr> : d.incidents.map((x: any) => <tr key={x.id}><td><button className="btn sm" onClick={() => show(x.id)}>{x.title}</button></td><td><Badge tone={tone(x.severity)}>{x.severity}</Badge></td><td>{x.status}</td><td className="small">{when(x.started_at)}</td></tr>)}</tbody></table></div>
    {i && <div className="card stack"><div className="row" style={{ gap: 8 }}><h3 style={{ flex: 1 }}>{i.title}</h3><button className="btn sm" onClick={() => setOpen(null)}>Close</button></div>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>{STATUSES.map((s) => <button key={s} className={`btn sm${i.status === s ? ' primary' : ''}`} disabled={i.status === s} onClick={() => wrap(() => call('POST', `/platform/incidents/${i.id}/status`, { status: s }))}>{s}</button>)}</div>
      {(['rootCause', 'recoverySteps', 'prevention'] as const).map((k) => { const col = k === 'rootCause' ? 'root_cause' : k === 'recoverySteps' ? 'recovery_steps' : 'prevention'; return <label key={k} className="stack small">{k === 'rootCause' ? 'Root cause' : k === 'recoverySteps' ? 'Recovery steps' : 'Prevention'}<textarea className="input" rows={2} defaultValue={i[col] ?? ''} onBlur={(e) => e.target.value !== (i[col] ?? '') && wrap(() => call('PATCH', `/platform/incidents/${i.id}`, { [k]: e.target.value }))} /></label>; })}
      <h4>Timeline</h4>{open.timeline.map((t: any, n: number) => <div key={n} className="small"><span className="mute">{when(t.at)}</span> · <b>{t.kind}</b> · {t.text} {t.actor && <span className="mute">({t.actor})</span>}</div>)}
      <form className="row" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); void wrap(async () => { await call('POST', `/platform/incidents/${i.id}/events`, { text: note }); setNote(''); }); }}><input className="input" style={{ flex: 1 }} placeholder="Add a note" value={note} onChange={(e) => setNote(e.target.value)} required /><button className="btn">Add</button></form></div>}</div>;
}

function Security({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/security'); const [pol, setPol] = useState<any>(null); const [msg, setMsg] = useState(''); const [em, setEm] = useState<Record<string, string>>({});
  useEffect(() => { if (d) setPol(d.policy); }, [d]);
  if (!d || !pol) return err ? <Err m={err} /> : <Skeleton rows={4} />;
  const F: [string, string][] = [['pairMax', 'Failures per account + address'], ['windowMinutes', 'Window (minutes)'], ['baseLockSeconds', 'First lock (seconds)'], ['maxLockSeconds', 'Longest lock (seconds)'], ['accountMax', 'Failures per account (any address)'], ['accountLockMinutes', 'Account lock (minutes)'], ['ipMax', 'Failures per address'], ['ipWindowMinutes', 'Address window (minutes)']];
  return <div className="stack">{msg && <div className="banner" role="status">{msg}</div>}
    <div className="kpis">{Object.entries(d.counts24h).map(([k, v]) => <div key={k} className="card kpi"><span className="l">{k.replace('auth.', '')} (24 h)</span><span className="v num">{v as number}</span></div>)}<div className="card kpi"><span className="l">Active sessions</span><span className="v num">{d.sessions.web + d.sessions.app}</span><span className="s">{d.sessions.web} web · {d.sessions.app} app</span></div></div>
    <form className="card stack" onSubmit={async (e) => { e.preventDefault(); try { await call('PUT', '/platform/security/policy', { ...Object.fromEntries(F.map(([k]) => [k, Number(pol[k])])), confirm: true }); setMsg('Policy saved'); await load(); } catch (x: any) { setMsg(x?.message ?? 'Rejected (check the limits)'); } }}>
      <h3>Sign-in protection policy</h3><div className="grid2">{F.map(([k, l]) => <label key={k} className="stack small">{l}<input className="input" type="number" min={1} value={pol[k]} onChange={(e) => setPol({ ...pol, [k]: e.target.value })} /></label>)}</div><button className="btn primary">Save policy</button></form>
    <div className="card stack"><h3>Locked accounts</h3>{d.locks.length === 0 ? <div className="mute">None.</div> : d.locks.map((l: any, n: number) => <form key={n} className="row small" style={{ gap: 8 }} onSubmit={async (e) => { e.preventDefault(); try { const r = await call('POST', '/platform/security/unlock', { tenantId: l.tenant, email: em[n] }); setMsg(`Unlocked (${r.unlocked})`); await load(); } catch { setMsg('Could not unlock: type the full e-mail'); } }}>
      <span>{l.company} · {l.email}</span><input className="input" type="email" placeholder="full e-mail to confirm" value={em[n] ?? ''} onChange={(e) => setEm({ ...em, [n]: e.target.value })} required /><button className="btn sm">Unlock</button></form>)}</div>
    <div className="card stack"><h3>Suspicious addresses (last hour)</h3>{d.suspiciousIps.length === 0 ? <div className="mute">None.</div> : d.suspiciousIps.map((s: any) => <div key={s.ip} className="small" dir="ltr">{s.ip} — {s.failures} failures, {s.accounts} accounts, {s.companies} companies · {s.note}</div>)}
      {d.blockedIps.length > 0 && <><h4>Blocked now</h4>{d.blockedIps.map((b: any) => <div key={b.ip ?? b} className="row small" style={{ gap: 8 }} dir="ltr"><span>{b.ip ?? b}</span><button className="btn sm" onClick={async () => { await call('POST', '/platform/security/unblock-ip', { ip: b.ip ?? b }); await load(); }}>Unblock</button></div>)}</>}</div>
    <div className="card stack"><h3>Recent failed sign-ins</h3>{d.failed.slice(0, 15).map((r: any, n: number) => <div key={n} className="small" dir="ltr">{when(r.at)} · {r.company ?? '—'} · {r.user ?? '—'} · {r.ip}</div>)}</div></div>;
}

const KINDS = ['maintenance', 'update', 'feature', 'security', 'disruption', 'restored', 'policy', 'general'];
function Announcements({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/announcements'); const [tenants, setTenants] = useState<any[]>([]); const [msg, setMsg] = useState('');
  const [f, setF] = useState<any>({ kind: 'maintenance', titleAr: '', titleEn: '', bodyAr: '', bodyEn: '', aud: 'all', tenantIds: [], channels: ['in_app'], requireAck: false, scheduledAt: '', eventAt: '', tz: 'UTC', priority: 'normal' });
  useEffect(() => { void call('GET', '/platform/tenants').then((r) => setTenants(r.tenants ?? r ?? [])).catch(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const iso = (v: string) => (v ? new Date(v).toISOString() : undefined);
  const submit = async (draft: boolean) => {
    const audience = f.aud === 'tenants' ? { type: 'tenants', tenantIds: f.tenantIds } : { type: f.aud };
    const clean = (s: string) => s.trim() || undefined;
    try { const r = await call('POST', '/platform/announcements', { kind: f.kind, titleAr: clean(f.titleAr), titleEn: clean(f.titleEn), bodyAr: clean(f.bodyAr), bodyEn: clean(f.bodyEn), audience, channels: f.channels, requireAck: f.requireAck, priority: f.priority, tz: f.tz, scheduledAt: iso(f.scheduledAt), eventAt: iso(f.eventAt), draft });
      setMsg(`${draft ? 'Saved as draft' : 'Scheduled'} for ${r.recipients.users} people in ${r.recipients.companies} companies`); await load(); } catch (e: any) { setMsg(e?.message ?? 'Rejected'); }
  };
  if (!d) return err ? <Err m={err} /> : <Skeleton rows={4} />;
  return <div className="stack">{msg && <div className="banner" role="status">{msg}</div>}
    <form className="card stack" onSubmit={(e) => { e.preventDefault(); void submit(false); }}><h3>New announcement</h3>
      <div className="grid2"><label className="stack small">Type<select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
        <label className="stack small">Audience<select className="input" value={f.aud} onChange={(e) => setF({ ...f, aud: e.target.value })}><option value="all">All users</option><option value="owners">Company owners</option><option value="tenants">Specific companies</option><option value="platform_admins">Platform admins (e-mail only)</option></select></label></div>
      {f.aud === 'tenants' && <select className="input" multiple size={5} aria-label="companies" value={f.tenantIds} onChange={(e) => setF({ ...f, tenantIds: [...e.target.selectedOptions].map((o) => o.value) })}>{tenants.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>}
      <div className="grid2"><input className="input" dir="rtl" placeholder="العنوان" value={f.titleAr} onChange={(e) => setF({ ...f, titleAr: e.target.value })} /><input className="input" placeholder="Title" value={f.titleEn} onChange={(e) => setF({ ...f, titleEn: e.target.value })} />
        <textarea className="input" dir="rtl" rows={3} placeholder="النص" value={f.bodyAr} onChange={(e) => setF({ ...f, bodyAr: e.target.value })} /><textarea className="input" rows={3} placeholder="Message" value={f.bodyEn} onChange={(e) => setF({ ...f, bodyEn: e.target.value })} /></div>
      <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>{(['in_app', 'email', 'push'] as const).map((c) => <label key={c} className="small"><input type="checkbox" checked={f.channels.includes(c)} onChange={(e) => setF({ ...f, channels: e.target.checked ? [...f.channels, c] : f.channels.filter((x: string) => x !== c) })} /> {c}</label>)}<label className="small"><input type="checkbox" checked={f.requireAck} onChange={(e) => setF({ ...f, requireAck: e.target.checked })} /> must acknowledge</label></div>
      <div className="grid2"><label className="stack small">Send at (empty = now)<input className="input" type="datetime-local" value={f.scheduledAt} onChange={(e) => setF({ ...f, scheduledAt: e.target.value })} /></label><label className="stack small">Event time (shown in the time zone below)<input className="input" type="datetime-local" value={f.eventAt} onChange={(e) => setF({ ...f, eventAt: e.target.value })} /></label>
        <label className="stack small">Time zone<input className="input" value={f.tz} onChange={(e) => setF({ ...f, tz: e.target.value })} placeholder="Africa/Cairo" /></label></div>
      <div className="row" style={{ gap: 8 }}><button className="btn primary" disabled={f.channels.length === 0}>Send / schedule</button><button type="button" className="btn" onClick={() => submit(true)} disabled={f.channels.length === 0}>Save draft</button></div></form>
    <div className="card"><table><thead><tr><th>Announcement</th><th>Status</th><th>Delivery</th><th /></tr></thead><tbody>{d.announcements.length === 0 ? <tr><td className="mute" colSpan={4}>None yet.</td></tr> : d.announcements.map((a: any) => <tr key={a.id}><td><b>{a.title_en || a.title_ar}</b><div className="mute small">{a.kind} · {a.audience.type} · {a.channels.join(', ')} · {when(a.scheduled_at)}</div></td><td>{a.status}</td>
      <td className="small">{Object.entries(a.counts).map(([k, v]) => <Badge key={k} tone={tone(k)}>{k} {v as number}</Badge>)}</td>
      <td className="row" style={{ gap: 4 }}>{['DRAFT', 'SCHEDULED'].includes(a.status) && <button className="btn sm" onClick={async () => { await call('POST', `/platform/announcements/${a.id}/send-now`); await load(); }}>Send now</button>}{['DRAFT', 'SCHEDULED', 'SENDING'].includes(a.status) && <button className="btn sm" onClick={async () => { await call('POST', `/platform/announcements/${a.id}/cancel`); await load(); }}>Cancel</button>}{(a.counts.FAILED ?? 0) > 0 && <button className="btn sm" onClick={async () => { await call('POST', `/platform/announcements/${a.id}/retry-failed`); await load(); }}>Retry failed</button>}</td></tr>)}</tbody></table></div></div>;
}

export function HealthTab({ call }: { call: Call }) {
  const [t, setT] = useState<'alerts' | 'errors' | 'incidents' | 'security' | 'announcements'>('alerts');
  return <div className="stack"><div className="tabs" role="tablist">{(['alerts', 'errors', 'incidents', 'security', 'announcements'] as const).map((k) => <button key={k} role="tab" aria-selected={t === k} className="tab" onClick={() => setT(k)}>{k[0].toUpperCase() + k.slice(1)}</button>)}</div>
    {t === 'alerts' && <Alerts call={call} />}{t === 'errors' && <Errors call={call} />}{t === 'incidents' && <Incidents call={call} />}{t === 'security' && <Security call={call} />}{t === 'announcements' && <Announcements call={call} />}</div>;
}
