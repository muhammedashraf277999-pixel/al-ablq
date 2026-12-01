// Operator console for the platform owner (not for customers). English only on purpose: it is an internal tool.
import { useEffect, useState } from 'react';
import { uuidv7 } from '../api';
import { Badge, Field, Skeleton, useToast } from '../ui';
import { OpsTab } from './ops';
import { HealthTab } from './health';
import { IntegrationsTab } from './integrations';

let csrf = '';
class PErr extends Error { constructor(public status: number, public code: string) { super(code); } }
async function p<T = any>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
  const r = await fetch('/api' + path, { method, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }), ...extra } });
  const text = await r.text(); const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new PErr(r.status, data?.error?.code ?? 'ERROR');
  return data as T;
}
const egp = (minor: number, cur = 'EGP') => new Intl.NumberFormat('en', { style: 'currency', currency: cur }).format(minor / 100);
const day = (s: string | null) => (s ? s.slice(0, 10) : '—');
const tone = (s: string) => ({ ACTIVE: 'ok', EXPIRING: 'warn', READ_ONLY: 'bad', LOCKED: 'bad', SUSPENDED: 'bad' } as any)[s];

function Login({ onIn }: { onIn: () => void }) {
  const [f, setF] = useState({ email: '', password: '', totp: '' }); const [err, setErr] = useState('');
  return <div className="auth"><main className="panel"><div className="form"><h1>Developer Studio</h1>
    <form className="stack" onSubmit={async (e) => { e.preventDefault(); setErr(''); try { csrf = (await p('POST', '/platform/auth/login', f)).csrfToken; onIn(); } catch { setErr('Sign-in failed. Check email, password and the 6-digit code.'); } }}>
      <Field label="Email"><input type="email" dir="ltr" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required autoComplete="username" /></Field>
      <Field label="Password"><input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required autoComplete="current-password" /></Field>
      <Field label="Authenticator code"><input dir="ltr" inputMode="numeric" maxLength={6} value={f.totp} onChange={(e) => setF({ ...f, totp: e.target.value })} required autoComplete="one-time-code" /></Field>
      {err && <div className="banner bad" role="alert">{err}</div>}<button className="btn primary">Sign in</button></form></div></main></div>;
}

function Company({ id, plans, onBack }: { id: string; plans: any[]; onBack: () => void }) {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState(''); const [reason, setReason] = useState(''); const [days, setDays] = useState('30'); const [seats, setSeats] = useState(''); const [toast, say] = useToast();
  const [sel, setSel] = useState({ plan: plans.find((x) => x.active)?.id ?? '', months: '12' });
  const load = async () => { try { setD(await p('GET', `/platform/tenants/${id}`)); setErr(''); } catch { setErr('Could not load the company.'); } };
  useEffect(() => { void load(); }, [id]);
  const act = async (fn: () => Promise<unknown>, ok: string, needReason = true) => { if (needReason && reason.trim().length < 3) return setErr('Enter a reason (at least 3 characters). It is written to the audit log.'); try { await fn(); say(ok); setReason(''); await load(); } catch (e) { setErr(e instanceof PErr ? e.code : 'Failed'); } };
  if (!d) return <div className="card">{err ? <div className="banner bad">{err}</div> : <Skeleton rows={4} />}</div>;
  const cur = d.subscriptions.find((x: any) => x.current); const r = { reason: reason.trim() };
  return <div className="stack">{toast}<div className="row"><button className="btn sm" onClick={onBack}>← Back</button><h2 style={{ flex: 1 }}>{d.tenant.name} <span className="mute small" dir="ltr">{d.tenant.slug}</span></h2><Badge tone={tone(d.license.state)}>{d.license.state}</Badge>{d.tenant.status !== 'ACTIVE' && <Badge tone="bad">{d.tenant.status}</Badge>}</div>
    {err && <div className="banner bad" role="alert">{err}</div>}
    <div className="card stack"><div className="mute small">Owner: {d.tenant.owner ? `${d.tenant.owner.name} · ${d.tenant.owner.email}` : '—'} · users: {Object.entries(d.users).map(([k, v]) => `${k} ${v}`).join(', ') || '0'} · valid until {day(d.license.expiresAt)}</div>
      <Field label="Reason (required for every action below; kept in the audit log)"><input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} /></Field>
      <div className="row wrap"><select aria-label="Plan" value={sel.plan} onChange={(e) => setSel({ ...sel, plan: e.target.value })}>{plans.filter((x) => x.active).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
        <select aria-label="Months" value={sel.months} onChange={(e) => setSel({ ...sel, months: e.target.value })}>{['3', '6', '12', '24', '36'].filter((m) => { const pl = plans.find((x) => x.id === sel.plan); return ['3', '6', '12'].includes(m) || pl?.prices?.['m' + m] != null; }).map((m) => <option key={m} value={m}>{m} months</option>)}</select>
        <button className="btn sm primary" disabled={!sel.plan} onClick={() => act(() => p('POST', `/platform/tenants/${id}/subscriptions`, { planId: sel.plan, months: Number(sel.months), kind: 'MANUAL' }, { 'idempotency-key': uuidv7() }), 'Subscription activated / renewed', false)}>Renew / change plan</button></div>
      {cur && <div className="row wrap"><input aria-label="Days" type="number" min="1" max="366" style={{ width: 90 }} value={days} onChange={(e) => setDays(e.target.value)} /><button className="btn sm" onClick={() => act(() => p('POST', `/platform/subscriptions/${cur.id}/extend`, { ...r, days: Number(days) }), 'Extended')}>Extend days</button>
        <input aria-label="Seats" type="number" min="1" placeholder={`Seats (${cur.maxUsers})`} style={{ width: 120 }} value={seats} onChange={(e) => setSeats(e.target.value)} /><button className="btn sm" disabled={!seats} onClick={() => act(() => p('PATCH', `/platform/subscriptions/${cur.id}`, { ...r, maxUsers: Number(seats) }), 'Seats changed')}>Change seats</button>
        <button className="btn sm" onClick={() => act(() => p('POST', `/platform/subscriptions/${cur.id}/features`, { ...r, masterNode: !cur.features?.masterNode }), cur.features?.masterNode ? 'Master Node disabled' : 'Master Node enabled')}>Master Node: {cur.features?.masterNode ? 'ON → turn off' : 'OFF → turn on'}</button>
        <button className="btn sm danger" onClick={() => confirm('End the subscription today? The company becomes read-only for the grace period, then locks.') && act(() => p('POST', `/platform/subscriptions/${cur.id}/cancel`, { ...r, mode: 'END_TODAY' }), 'Subscription ended today')}>End today</button>
        <button className="btn sm danger" onClick={() => confirm('Lock the company immediately?') && act(() => p('POST', `/platform/subscriptions/${cur.id}/cancel`, { ...r, mode: 'LOCK_NOW' }), 'Locked now')}>Stop now (lock)</button></div>}
      <div><button className="btn sm danger" onClick={() => act(() => p('POST', `/platform/tenants/${id}/status`, { status: d.tenant.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE' }), 'Status changed', false)}>{d.tenant.status === 'ACTIVE' ? 'Suspend company' : 'Reactivate company'}</button></div></div>
    <div className="card stack"><h3>Support access</h3>{d.support ? <><div className="small">The owner granted <b>{d.support.mode === 'EDIT' ? 'read and edit' : 'read-only'}</b> access until {new Date(d.support.expiresAt).toLocaleString()}. Everything you change is recorded in the company's audit log under your name, and the owner is notified.</div>
      <div><button className="btn primary" onClick={() => act(async () => { const r = await p('POST', `/platform/tenants/${id}/support-session`, { reason: reason.trim() }); window.open(r.url, '_blank', 'noopener'); }, 'Opening the company in a new tab (the link works once, for 60 seconds)')}>Open company as support</button></div></>
      : <div className="mute small">No active grant. The company owner can allow access from Settings › Security. Without it you cannot enter.</div>}</div>
    <div className="card stack"><h3>Master Node (customer's main device)</h3>{d.nodes.length === 0 ? <div className="mute">No device enrolled.</div> : <table><tbody>{d.nodes.map((n: any) => <tr key={n.id}><td><b>{n.name}</b><div className="mute small">agent {n.agentVersion ?? '—'} · seen {day(n.lastSeenAt)}</div></td><td><code dir="ltr" style={{ wordBreak: 'break-all' }}>{n.fingerprint}</code> <button className="btn sm" onClick={() => void navigator.clipboard?.writeText(n.fingerprint).then(() => say('Copied'))}>Copy ID</button></td><td><Badge tone={n.status === 'APPROVED' ? 'ok' : n.status === 'REVOKED' ? 'bad' : 'warn'}>{n.status}</Badge></td>
      <td>{n.status !== 'REVOKED' && <button className="btn sm danger" onClick={() => confirm('Revoke this device? It stops syncing and the customer can enrol another.') && act(() => p('POST', `/platform/nodes/${n.id}/revoke`, r), 'Device revoked')}>Revoke</button>}</td></tr>)}</tbody></table>}</div>
    <div className="card stack"><h3>Subscription history</h3><table><tbody>{d.subscriptions.map((x: any) => <tr key={x.id}><td><b>{x.planName}</b> {x.current && <Badge tone="ok">current</Badge>}<div className="mute small">{x.kind} · {x.months} months · {x.maxUsers} seats</div></td><td className="num">{day(x.startsAt)} → {day(x.expiresAt)}</td><td className="num">{egp(x.priceMinor, x.currency)}</td><td><Badge tone={x.status === 'ACTIVE' ? 'ok' : 'bad'}>{x.status}</Badge></td></tr>)}</tbody></table></div>
    {d.requests.length > 0 && <div className="card stack"><h3>Licence requests</h3><table><tbody>{d.requests.map((x: any) => <tr key={x.id}><td>{x.planName} · {x.months} months</td><td className="num">{egp(x.priceMinor, x.currency)}</td><td className="mute small" dir="ltr">{x.paymentRef ?? '—'}</td><td><Badge tone={x.status === 'APPROVED' ? 'ok' : x.status === 'PENDING' ? 'warn' : 'bad'}>{x.status}</Badge></td></tr>)}</tbody></table></div>}
    <div className="card stack"><h3>Recent events</h3>{d.events.length === 0 ? <div className="mute">None.</div> : d.events.map((e: any, i: number) => <div key={i} className="row small"><span className="mute num">{day(e.at)}</span><code>{e.action}</code><span className="mute">{e.actor}</span></div>)}</div></div>;
}

export function PlatformPage() {
  const [authed, setAuthed] = useState(false); const [tab, setTab] = useState<'overview' | 'operations' | 'health' | 'tenants' | 'requests' | 'plans' | 'developer' | 'settings'>('overview'); const [reqs, setReqs] = useState<any[]>([]);
  const [tenants, setTenants] = useState<any[] | null>(null); const [plans, setPlans] = useState<any[]>([]); const [settings, setSettings] = useState<any>(null);
  const [toast, say] = useToast(); const [err, setErr] = useState(''); const [ov, setOv] = useState<any>(null); const [open, setOpen] = useState<string | null>(null); const [q, setQ] = useState(''); const [fl, setFl] = useState('ALL'); const [ed, setEd] = useState<any>(null);
  const [pick, setPick] = useState<Record<string, { plan: string; months: string }>>({});
  const [np, setNp] = useState({ code: '', name: '', m3: '', m6: '', m12: '', m24: '', m36: '', maxUsers: '20', masterNode: false, storageGb: '5' });
  const load = async () => {
    try { const [t, pl, s, rq, o] = await Promise.all([p('GET', '/platform/tenants'), p('GET', '/platform/plans'), p('GET', '/platform/settings'), p('GET', '/platform/license-requests'), p('GET', '/platform/overview')]); setOv(o); setTenants(t.tenants); setPlans(pl.plans); setSettings(s); setReqs(rq.requests); setErr(''); }
    catch (e) { if (e instanceof PErr && e.status === 401) setAuthed(false); else setErr('Could not load data.'); }
  };
  useEffect(() => { if (authed) void load(); }, [authed]);
  // Security: the studio signs itself out after 10 idle minutes (the server cookie also expires after 15).
  useEffect(() => { if (!authed) return; let t: ReturnType<typeof setTimeout>; const out = () => { void p('POST', '/platform/auth/logout', {}).catch(() => {}); setAuthed(false); };
    const reset = () => { clearTimeout(t); t = setTimeout(out, 10 * 60_000); }; const ev = ['pointerdown', 'keydown', 'scroll'] as const; ev.forEach((e) => window.addEventListener(e, reset)); reset();
    return () => { clearTimeout(t); ev.forEach((e) => window.removeEventListener(e, reset)); }; }, [authed]);
  const act = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); say(ok); await load(); } catch (e) { setErr(e instanceof PErr ? e.code : 'Failed'); } };
  if (!authed) return <Login onIn={() => setAuthed(true)} />;
  const cents = (v: string) => Math.round(Number(v) * 100);
  return <div className="main" dir="ltr" lang="en" style={{ maxWidth: 1000, margin: '0 auto' }}>{toast}
    <div className="row"><h1 style={{ flex: 1 }}>Developer Studio</h1><button className="btn sm" onClick={async () => { await p('POST', '/platform/auth/logout', {}).catch(() => {}); setAuthed(false); }}>Sign out</button></div>
    <div className="tabs" role="tablist">{(['overview', 'operations', 'health', 'tenants', 'requests', 'plans', 'developer', 'settings'] as const).map((k) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{k[0].toUpperCase() + k.slice(1)}{k === 'requests' && reqs.some((r) => r.status === 'PENDING') ? ` (${reqs.filter((r) => r.status === 'PENDING').length})` : ''}</button>)}</div>
    {err && <div className="banner bad" role="alert">{err}</div>}
    {settings && settings.mailConfigured === false && <div className="banner warn" role="status">E-mail is NOT configured (no SMTP_URL): verification, password-reset and approval e-mails are not delivered. Set SMTP_URL, or read them from the email_outbox table.</div>}
    {tab === 'operations' && <OpsTab call={p} />}
    {tab === 'health' && <HealthTab call={p} />}
    {tab === 'operations' || tab === 'health' ? null : !tenants ? <Skeleton rows={4} /> : tab === 'overview' && ov ? <div className="stack">
      <div className="grid2">{(['ACTIVE', 'EXPIRING', 'READ_ONLY', 'LOCKED', 'SUSPENDED'] as const).map((k) => <button key={k} className="card kpi" style={{ textAlign: 'start' }} onClick={() => { setFl(k); setTab('tenants'); }}><span className="l">{k.replace('_', ' ')}</span><span className="v num">{ov.counts[k] ?? 0}</span></button>)}
        <div className="card kpi"><span className="l">Companies</span><span className="v num">{ov.tenants}</span></div>
        <button className="card kpi" style={{ textAlign: 'start' }} onClick={() => setTab('requests')}><span className="l">Pending requests</span><span className="v num">{ov.pendingRequests}</span></button></div>
      <div className="card stack"><h3>Sales (active subscriptions, excluding trials)</h3>{ov.sales.length === 0 ? <div className="mute">None yet.</div> : ov.sales.map((m: any) => <div key={m.currency} className="row"><b>{m.currency}</b><span className="mute small">this month</span><span className="num">{egp(m.monthMinor, m.currency)}</span><span className="mute small">this year</span><span className="num">{egp(m.yearMinor, m.currency)}</span></div>)}</div>
      <div className="card stack"><h3>Expiring or read-only</h3>{ov.expiring.length === 0 ? <div className="mute">Nobody needs attention.</div> : <table><tbody>{ov.expiring.map((x: any) => <tr key={x.id}><td><b>{x.name}</b><div className="mute small" dir="ltr">{x.slug}</div></td><td><Badge tone={tone(x.state)}>{x.state}</Badge></td><td className="num">{day(x.expiresAt)} ({x.daysLeft}d)</td><td><button className="btn sm" onClick={() => { setOpen(x.id); setTab('tenants'); }}>Open</button></td></tr>)}</tbody></table>}</div></div>
    : tab === 'tenants' && open ? <Company id={open} plans={plans} onBack={() => { setOpen(null); void load(); }} /> : tab === 'tenants' && <div className="card stack">
      <div className="row wrap"><input aria-label="Search" placeholder="Search name or slug" value={q} onChange={(e) => setQ(e.target.value)} /><select aria-label="State" value={fl} onChange={(e) => setFl(e.target.value)}>{['ALL', 'ACTIVE', 'EXPIRING', 'READ_ONLY', 'LOCKED', 'SUSPENDED'].map((x) => <option key={x}>{x}</option>)}</select></div>
      <table><tbody>{tenants.filter((t) => (fl === 'ALL' || (fl === 'SUSPENDED' ? t.status === 'SUSPENDED' : t.license.state === fl && t.status !== 'SUSPENDED')) && (t.name + ' ' + t.slug).toLowerCase().includes(q.toLowerCase())).map((t) => {
      const sel = pick[t.id] ?? { plan: plans.find((x) => x.active)?.id ?? '', months: '12' };
      return <tr key={t.id}><td><button className="btn sm" onClick={() => setOpen(t.id)}>Open</button> <b>{t.name}</b><div className="mute small" dir="ltr">{t.slug} · {t.activeUsers} users</div></td>
        <td><Badge tone={tone(t.license.state)}>{t.license.state}</Badge>{t.status !== 'ACTIVE' && <> <Badge tone="bad">{t.status}</Badge></>}<div className="mute small">until {day(t.license.expiresAt)}</div></td>
        <td className="row"><select aria-label="Plan" value={sel.plan} onChange={(e) => setPick({ ...pick, [t.id]: { ...sel, plan: e.target.value } })}>{plans.filter((x) => x.active).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
          <select aria-label="Months" value={sel.months} onChange={(e) => setPick({ ...pick, [t.id]: { ...sel, months: e.target.value } })}>{['3', '6', '12', '24', '36'].filter((m) => { const pl = plans.find((x) => x.id === sel.plan); return m === '3' || m === '6' || m === '12' || pl?.prices?.['m' + m] != null; }).map((m) => <option key={m} value={m}>{m} months</option>)}</select>
          <button className="btn sm primary" disabled={!sel.plan} onClick={() => act(() => p('POST', `/platform/tenants/${t.id}/subscriptions`, { planId: sel.plan, months: Number(sel.months), kind: 'MANUAL' }, { 'idempotency-key': uuidv7() }), 'Subscription activated')}>Activate / renew</button>
          <button className="btn sm danger" onClick={() => act(() => p('POST', `/platform/tenants/${t.id}/status`, { status: t.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE' }), 'Status changed')}>{t.status === 'ACTIVE' ? 'Suspend' : 'Reactivate'}</button></td></tr>; })}</tbody></table></div>}
    {tab === 'requests' && <div className="card"><table><tbody>{reqs.length === 0 ? <tr><td className="mute">No requests.</td></tr> : reqs.map((r) => <tr key={r.id}>
      <td><b>{r.tenantName}</b><div className="mute small" dir="ltr">{r.tenantSlug}</div></td><td>{r.planName}<div className="mute small">{r.months} months</div></td><td className="num">{egp(r.priceMinor, r.currency)}</td>
      <td className="mute small" dir="ltr">{r.paymentRef ?? '—'}{r.note ? <div>{r.note}</div> : null}</td><td><Badge tone={r.status === 'APPROVED' ? 'ok' : r.status === 'PENDING' ? 'warn' : 'bad'}>{r.status}</Badge></td>
      <td className="row">{r.status === 'PENDING' && <><button className="btn sm primary" onClick={() => act(() => p('POST', `/platform/license-requests/${r.id}/approve`, {}), 'Approved and activated')}>Approve (payment received)</button>
        <button className="btn sm danger" onClick={() => { const note = prompt('Reason shown to the customer (optional)') ?? undefined; void act(() => p('POST', `/platform/license-requests/${r.id}/reject`, note ? { note } : {}), 'Rejected'); }}>Reject</button></>}</td></tr>)}</tbody></table></div>}
    {tab === 'plans' && <>
      <div className="card"><table><tbody>{plans.map((x) => <tr key={x.id}><td><b>{x.name}</b> <span className="mute small" dir="ltr">{x.code}</span><div className="mute small">{x.maxUsers} users{x.features?.masterNode ? ' · Master Node' : ''}{x.features?.storageGb ? ` · ${x.features.storageGb} GB` : ''}</div></td>
        <td className="num">{[x.prices.m3, x.prices.m6, x.prices.m12, x.prices.m24, x.prices.m36].filter((v) => v != null).map((v) => egp(v, x.currency)).join(' / ')}</td><td><Badge tone={x.active ? 'ok' : 'bad'}>{x.active ? 'Active' : 'Hidden'}</Badge></td>
        <td className="row"><button className="btn sm" onClick={() => setEd({ id: x.id, name: x.name, maxUsers: String(x.maxUsers), storageGb: String(x.features?.storageGb ?? 0), masterNode: !!x.features?.masterNode, sortOrder: String(x.sortOrder ?? 0), features: x.features ?? {}, currency: x.currency, ...Object.fromEntries(['m3', 'm6', 'm12', 'm24', 'm36'].map((k) => [k, x.prices[k] == null ? '' : String(x.prices[k] / 100)])) })}>Edit</button><button className="btn sm" onClick={() => act(() => p('PATCH', `/platform/plans/${x.id}`, { active: !x.active }), 'Plan updated')}>{x.active ? 'Hide' : 'Show'}</button></td></tr>)}</tbody></table>
        <p className="mute small">Changing a price affects new subscriptions only; existing ones keep the price they were sold at.</p></div>
      {ed && <form className="card stack" onSubmit={(e) => { e.preventDefault(); void act(async () => { await p('PATCH', `/platform/plans/${ed.id}`, { name: ed.name, prices: { m3: cents(ed.m3), m6: cents(ed.m6), m12: cents(ed.m12), ...(ed.m24 ? { m24: cents(ed.m24) } : {}), ...(ed.m36 ? { m36: cents(ed.m36) } : {}) }, maxUsers: Number(ed.maxUsers), sortOrder: Number(ed.sortOrder), features: { ...ed.features, storageGb: Number(ed.storageGb), masterNode: ed.masterNode, ...(ed.masterNode ? { masterNodes: ed.features.masterNodes ?? 1 } : {}) } }); setEd(null); }, 'Plan saved'); }}>
        <h3>Edit plan</h3><div className="grid2">
          <Field label="Name"><input value={ed.name} onChange={(e) => setEd({ ...ed, name: e.target.value })} required minLength={2} /></Field>
          {(['m3', 'm6', 'm12', 'm24', 'm36'] as const).map((k) => <Field key={k} label={`Price ${k.slice(1)} months (${ed.currency})${k === 'm24' || k === 'm36' ? ' – optional' : ''}`}><input type="number" min="0" step="0.01" value={ed[k]} onChange={(e) => setEd({ ...ed, [k]: e.target.value })} required={k !== 'm24' && k !== 'm36'} /></Field>)}
          <Field label="Max users"><input type="number" min="1" value={ed.maxUsers} onChange={(e) => setEd({ ...ed, maxUsers: e.target.value })} required /></Field>
          <Field label="Storage (GB)"><input type="number" min="0" step="0.1" value={ed.storageGb} onChange={(e) => setEd({ ...ed, storageGb: e.target.value })} /></Field>
          <Field label="Sort order"><input type="number" min="0" value={ed.sortOrder} onChange={(e) => setEd({ ...ed, sortOrder: e.target.value })} /></Field>
          <Field label="Master Node included"><input type="checkbox" checked={ed.masterNode} onChange={(e) => setEd({ ...ed, masterNode: e.target.checked })} /></Field></div>
        <div className="row"><button className="btn primary">Save plan</button><button type="button" className="btn" onClick={() => setEd(null)}>Cancel</button></div></form>}
      <form className="card stack" onSubmit={(e) => { e.preventDefault(); void act(() => p('POST', '/platform/plans', { code: np.code, name: np.name, currency: 'EGP', prices: { m3: cents(np.m3), m6: cents(np.m6), m12: cents(np.m12), ...(np.m24 ? { m24: cents(np.m24) } : {}), ...(np.m36 ? { m36: cents(np.m36) } : {}) }, maxUsers: Number(np.maxUsers),
        features: { dashboard: true, ...(np.masterNode ? { masterNode: true, masterNodes: 1 } : {}), storageGb: Number(np.storageGb) } }), 'Plan created'); }}>
        <h3>New plan</h3><div className="grid2">
          <Field label="Code (a-z, 0-9, -)"><input dir="ltr" value={np.code} onChange={(e) => setNp({ ...np, code: e.target.value })} required pattern="[a-z0-9_\-]{2,40}" /></Field>
          <Field label="Name"><input value={np.name} onChange={(e) => setNp({ ...np, name: e.target.value })} required minLength={2} /></Field>
          <Field label="Price 3 months (EGP)"><input type="number" min="0" step="0.01" value={np.m3} onChange={(e) => setNp({ ...np, m3: e.target.value })} required /></Field>
          <Field label="Price 6 months (EGP)"><input type="number" min="0" step="0.01" value={np.m6} onChange={(e) => setNp({ ...np, m6: e.target.value })} required /></Field>
          <Field label="Price 12 months (EGP)"><input type="number" min="0" step="0.01" value={np.m12} onChange={(e) => setNp({ ...np, m12: e.target.value })} required /></Field>
          <Field label="Price 24 months (EGP, optional)"><input type="number" min="0" step="0.01" value={np.m24} onChange={(e) => setNp({ ...np, m24: e.target.value })} /></Field>
          <Field label="Price 36 months (EGP, optional)"><input type="number" min="0" step="0.01" value={np.m36} onChange={(e) => setNp({ ...np, m36: e.target.value })} /></Field>
          <Field label="Max users"><input type="number" min="1" value={np.maxUsers} onChange={(e) => setNp({ ...np, maxUsers: e.target.value })} required /></Field>
          <Field label="Storage (GB)"><input type="number" min="0" step="0.1" value={np.storageGb} onChange={(e) => setNp({ ...np, storageGb: e.target.value })} required /></Field>
          <Field label="Master Node included"><input type="checkbox" checked={np.masterNode} onChange={(e) => setNp({ ...np, masterNode: e.target.checked })} /></Field></div>
        <div><button className="btn primary">Create plan</button></div></form></>}
    {tab === 'developer' && <IntegrationsTab call={p} />}
    {tab === 'developer' && settings && <form className="card stack" onSubmit={(e) => { e.preventDefault(); void act(() => p('PATCH', '/platform/settings', { announcementText: settings.announcement?.text ?? '', announcementLevel: settings.announcement?.level ?? 'info', maintenanceOn: !!settings.maintenance?.on, maintenanceMessage: settings.maintenance?.message ?? '', flags: settings.flags ?? {} }), 'Pushed to every company (visible within ~30 seconds)'); }}>
      <h3>Developer controls</h3><div className="mute small">Changes here reach every company's open app automatically within about 30 seconds. They never touch customer data.</div>
      <div className="grid2"><Field label="Announcement banner (empty = none)"><textarea rows={3} maxLength={500} value={settings.announcement?.text ?? ''} onChange={(e) => setSettings({ ...settings, announcement: { text: e.target.value, level: settings.announcement?.level ?? 'info' } })} /></Field>
        <Field label="Banner style"><select value={settings.announcement?.level ?? 'info'} onChange={(e) => setSettings({ ...settings, announcement: { text: settings.announcement?.text ?? '', level: e.target.value } })}><option value="info">Information</option><option value="warn">Warning</option><option value="bad">Critical</option></select></Field>
        <Field label="Maintenance mode (reading works, all changes paused)"><input type="checkbox" checked={!!settings.maintenance?.on} onChange={(e) => setSettings({ ...settings, maintenance: { on: e.target.checked, message: settings.maintenance?.message ?? '' } })} /></Field>
        <Field label="Maintenance message"><input maxLength={300} value={settings.maintenance?.message ?? ''} onChange={(e) => setSettings({ ...settings, maintenance: { on: !!settings.maintenance?.on, message: e.target.value } })} /></Field></div>
      <h4>Modules (untick to hide a screen from every company's menu; a rollout aid, not a security control)</h4>
      <div className="row wrap">{['tasks', 'workload', 'attendance', 'documents', 'payments', 'finance', 'payroll'].map((k) => <label key={k} className="row"><input type="checkbox" checked={(settings.flags ?? {})[k] !== false} onChange={(e) => setSettings({ ...settings, flags: { ...(settings.flags ?? {}), [k]: e.target.checked } })} /> {k}</label>)}</div>
      <div><button className="btn primary">Push to all companies</button></div></form>}
    {tab === 'settings' && settings && <form className="card stack" onSubmit={(e) => { e.preventDefault(); void act(() => p('PATCH', '/platform/settings', { trialDays: Number(settings.trialDays), readonlyGraceDays: Number(settings.readonlyGraceDays), reminderDays: String(settings.reminderDays).split(',').map((x) => Number(x.trim())).filter(Boolean), paymentInstructions: settings.paymentInstructions ?? '', supportContact: settings.supportContact ?? '', registrationOpen: !!settings.registrationOpen }), 'Settings saved'); }}>
      <div className="grid2"><Field label="Free trial days (0 = none)"><input type="number" min="0" value={settings.trialDays} onChange={(e) => setSettings({ ...settings, trialDays: e.target.value })} /></Field>
        <Field label="Payment instructions shown to customers (bank, InstaPay, wallet...)"><textarea rows={4} value={settings.paymentInstructions ?? ''} onChange={(e) => setSettings({ ...settings, paymentInstructions: e.target.value })} maxLength={2000} /></Field>
        <Field label="Support contact shown to customers (phone / WhatsApp / e-mail)"><input value={settings.supportContact ?? ''} onChange={(e) => setSettings({ ...settings, supportContact: e.target.value })} maxLength={200} /></Field>
        <Field label="New companies may register"><input type="checkbox" checked={!!settings.registrationOpen} onChange={(e) => setSettings({ ...settings, registrationOpen: e.target.checked })} /></Field>
        <Field label="Read-only days after expiry"><input type="number" min="0" value={settings.readonlyGraceDays} onChange={(e) => setSettings({ ...settings, readonlyGraceDays: e.target.value })} /></Field>
        <Field label="Reminder days before expiry (comma separated)"><input dir="ltr" value={String(settings.reminderDays)} onChange={(e) => setSettings({ ...settings, reminderDays: e.target.value })} /></Field></div>
      <div><button className="btn primary">Save</button></div></form>}
  </div>;
}
