// Studio → Developer → Integrations: mail provider, sending domains and DNS, webhooks, releases, maintenance windows, usage and costs. Secrets are typed here once and never shown again.
import { useEffect, useState } from 'react';
import { Badge, Skeleton } from '../ui';

type Call = (m: string, path: string, body?: unknown) => Promise<any>;
const when = (s?: string | null) => (s ? new Date(s).toLocaleString() : '—');
const useLoad = (call: Call, path: string) => { const [d, setD] = useState<any>(null); const [err, setErr] = useState(''); const load = async () => { try { setD(await call('GET', path)); setErr(''); } catch (e: any) { setErr(e?.message ?? 'Could not load'); } }; useEffect(() => { void load(); }, [path]); return { d, err, load }; }; // eslint-disable-line react-hooks/exhaustive-deps
const Msg = ({ m, bad }: { m: string; bad?: boolean }) => (m ? <div className={`banner${bad ? ' bad' : ''}`} role={bad ? 'alert' : 'status'}>{m}</div> : null);

function Status({ call, go }: { call: Call; go: (t: string) => void }) {
  const { d, err } = useLoad(call, '/platform/integrations'); if (!d) return err ? <Msg m={err} bad /> : <Skeleton rows={3} />;
  const st: Record<string, [boolean, string]> = {
    mail: [d.mail.configured, d.mail.configured ? `${d.mail.source === 'db' ? 'saved in Studio' : 'server environment'} · from ${d.mail.from}` : ''],
    domains: [d.domains.verified > 0, `${d.domains.verified} verified of ${d.domains.domains}`],
    push: [d.push.configured, d.push.configured ? `${d.push.source === 'studio' ? 'saved in Studio' : 'server environment'} · project ${d.push.projectId}` : ''],
    mail_webhooks: [d.mailWebhook.configured, d.mailWebhook.configured ? 'signing secret created' : ''],
    offsite_backup: [d.offsiteBackup.configured, ''], hosting: [true, `per-company databases: ${d.tenantDatabases.mode}`] };
  return <div className="card stack"><h3>Services that need an outside account</h3><div className="mute small">Each one is connected here by the developer. Nothing shows "connected" unless it was really tested.</div><table><tbody>{d.services.map((x: any) => { const [ok, note] = st[x.key] ?? [false, '']; return <tr key={x.key}>
    <td><b>{x.name}</b><div className="mute small">{x.neededFor}</div></td><td>{x.paid ? <Badge tone="warn">paid / provider account</Badge> : <Badge tone="ok">free tier</Badge>}</td>
    <td>{x.key === 'hosting' ? <Badge tone="ok">your hosting</Badge> : <Badge tone={ok ? 'ok' : 'warn'}>{ok ? 'connected' : 'not connected'}</Badge>}<div className="mute small">{note}</div></td>
    <td>{x.where === 'studio' ? <button className="btn sm" onClick={() => go(x.tab)}>{ok ? 'Manage' : 'Connect'}</button> : <span className="mute small">{x.how}</span>}</td></tr>; })}</tbody></table></div>;
}

function Push({ call }: { call: Call }) {
  const { d, load } = useLoad(call, '/platform/integrations'); const [j, setJ] = useState(''); const [msg, setMsg] = useState(''); const [bad, setBad] = useState(false); const say = (m: string, b = false) => { setMsg(m); setBad(b); };
  return <div className="card stack"><h3>Mobile push (Firebase)</h3><Msg m={msg} bad={bad} />
    <div className="mute small">Create a Firebase project, then Project settings → Service accounts → Generate new private key, and paste the downloaded JSON here. The private key is stored encrypted and never shown again. The same Firebase project must be the one the Android app was built with.</div>
    {d?.push.configured && <div className="small">Connected: <b dir="ltr">{d.push.projectId}</b> ({d.push.source === 'studio' ? 'saved in Studio' : 'server environment'})</div>}
    <form className="stack" onSubmit={async (e) => { e.preventDefault(); try { await call('PUT', '/platform/integrations/push', { serviceAccountJson: j, confirm: true }); setJ(''); say('Saved. Press "Test with Google".'); await load(); } catch (x: any) { say(x?.message ?? 'That is not a valid service-account file', true); } }}>
      <textarea className="input" rows={6} dir="ltr" placeholder='{"type":"service_account", ...}' value={j} onChange={(e) => setJ(e.target.value)} required autoComplete="off" spellCheck={false} />
      <div className="row" style={{ gap: 8 }}><button className="btn primary">Save</button><button type="button" className="btn" onClick={async () => { const r = await call('POST', '/platform/integrations/push/test'); r.ok ? say(r.note) : say('Failed: ' + r.error, true); }}>Test with Google</button>
        {d?.push.source === 'studio' && <button type="button" className="btn" onClick={async () => { if (confirm('Remove the saved Firebase account?')) { await call('DELETE', '/platform/integrations/push', { confirm: true }); await load(); } }}>Remove</button>}</div></form></div>;
}

function Mail({ call }: { call: Call }) {
  const { d, load } = useLoad(call, '/platform/integrations'); const [f, setF] = useState<any>({ host: '', port: 587, secure: false, user: '', password: '', from: '', spfInclude: '' }); const [to, setTo] = useState(''); const [msg, setMsg] = useState(''); const [bad, setBad] = useState(false);
  useEffect(() => { if (d?.mail.provider) setF((x: any) => ({ ...x, ...d.mail.provider, password: '' })); }, [d]);
  const say = (m: string, b = false) => { setMsg(m); setBad(b); };
  return <div className="card stack"><h3>E-mail provider</h3><div className="mute small">Any SMTP service (your provider's SMTP host, port, user and password). The password is stored encrypted and is never shown again; leave it empty to keep the saved one.</div><Msg m={msg} bad={bad} />
    <form className="stack" onSubmit={async (e) => { e.preventDefault(); try { await call('PUT', '/platform/integrations/mail', { host: f.host, port: Number(f.port), secure: !!f.secure, user: f.user, password: f.password || undefined, from: f.from, spfInclude: f.spfInclude || undefined, confirm: true }); say('Saved. Press "Test connection".'); setF({ ...f, password: '' }); await load(); } catch (x: any) { say(x?.message ?? 'Rejected: check the values', true); } }}>
      <div className="grid2"><label className="stack small">SMTP host<input className="input" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} required placeholder="smtp.your-provider.com" dir="ltr" /></label><label className="stack small">Port<input className="input" type="number" value={f.port} onChange={(e) => setF({ ...f, port: e.target.value })} required dir="ltr" /></label>
        <label className="stack small">User<input className="input" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} autoComplete="off" dir="ltr" /></label><label className="stack small">Password {d?.mail.passwordSet && <span className="mute">(saved)</span>}<input className="input" type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" dir="ltr" /></label>
        <label className="stack small">From<input className="input" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} required placeholder="Muhandes Manager <no-reply@your-domain.com>" dir="ltr" /></label><label className="stack small">Provider SPF include (optional)<input className="input" value={f.spfInclude} onChange={(e) => setF({ ...f, spfInclude: e.target.value })} placeholder="spf.your-provider.com" dir="ltr" /></label></div>
      <label className="small"><input type="checkbox" checked={f.secure} onChange={(e) => setF({ ...f, secure: e.target.checked })} /> Implicit TLS (port 465). Leave off for STARTTLS on 587.</label>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}><button className="btn primary">Save</button>
        <input className="input" type="email" placeholder="send a test to… (optional)" value={to} onChange={(e) => setTo(e.target.value)} dir="ltr" />
        <button type="button" className="btn" onClick={async () => { const r = await call('POST', '/platform/integrations/mail/test', to ? { to } : {}); r.ok ? say(r.step === 'sent' ? 'Connected and the test message was accepted.' : 'Connected to the mail server.') : say(`Failed at "${r.step}": ${r.error}`, true); }}>Test connection</button>
        {d?.mail.source === 'db' && <button type="button" className="btn" onClick={async () => { if (confirm('Go back to the server environment setting?')) { await call('DELETE', '/platform/integrations/mail', { confirm: true }); await load(); } }}>Remove</button>}</div></form></div>;
}

function Domains({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/mail/domains'); const [domain, setDomain] = useState(''); const [msg, setMsg] = useState('');
  if (!d) return err ? <Msg m={err} bad /> : <Skeleton rows={3} />;
  return <div className="stack"><Msg m={msg} />
    <form className="card row" style={{ gap: 8 }} onSubmit={async (e) => { e.preventDefault(); try { await call('POST', '/platform/mail/domains', { domain: domain.trim().toLowerCase() }); setDomain(''); await load(); } catch (x: any) { setMsg(x?.message ?? 'Could not add'); } }}><input className="input" style={{ flex: 1 }} placeholder="mail.your-company.com" value={domain} onChange={(e) => setDomain(e.target.value)} required dir="ltr" /><button className="btn primary">Add domain</button></form>
    {d.domains.map((x: any) => <div key={x.id} className="card stack"><div className="row" style={{ gap: 8 }}><b dir="ltr" style={{ flex: 1 }}>{x.domain}</b><Badge tone={x.status === 'VERIFIED' ? 'ok' : 'warn'}>{x.status}</Badge>
      <button className="btn sm" onClick={async () => { const r = await call('POST', `/platform/mail/domains/${x.id}/check`); setMsg(`${x.domain}: ${r.status}`); await load(); }}>Check DNS now</button><button className="btn sm" onClick={async () => { if (confirm('Remove this domain?')) { await call('DELETE', `/platform/mail/domains/${x.id}`, { confirm: true }); await load(); } }}>Remove</button></div>
      <div className="mute small">Add these TXT records at your DNS provider, wait for them to propagate, then press "Check DNS now". Required: ownership + DKIM. SPF and DMARC are recommended.</div>
      <table><thead><tr><th>Record</th><th>Name</th><th>Value</th><th>Status</th></tr></thead><tbody>{x.records.map((r: any) => <tr key={r.key}><td>{r.key}{r.required ? ' *' : ''}</td><td dir="ltr" className="small" style={{ wordBreak: 'break-all' }}>{r.name}</td><td dir="ltr" className="small" style={{ wordBreak: 'break-all' }}>{r.value}</td>
        <td>{x.checks?.[r.key] ? <Badge tone={x.checks[r.key].ok ? 'ok' : 'warn'}>{x.checks[r.key].ok ? 'found' : 'missing'}</Badge> : <span className="mute small">not checked</span>}</td></tr>)}</tbody></table>{x.lastCheckedAt && <div className="mute small">Last checked {when(x.lastCheckedAt)}</div>}</div>)}</div>;
}

function Hooks({ call }: { call: Call }) {
  const { d } = useLoad(call, '/platform/integrations'); const sup = useLoad(call, '/platform/mail/suppressions'); const inb = useLoad(call, '/platform/mail/inbound'); const [secret, setSecret] = useState(''); const [em, setEm] = useState('');
  return <div className="stack"><div className="card stack"><h3>Provider webhooks</h3>{d && <><div className="small" dir="ltr">Bounces/complaints: {d.mailWebhook.bounceUrl}</div><div className="small" dir="ltr">Inbound mail: {d.mailWebhook.inboundUrl}</div></>}
    <div className="mute small">Requests must carry <code>x-muhandes-signature: sha256=&lt;HMAC-SHA256 of the raw body&gt;</code>. Bounce body: <code>{'{"events":[{"type":"bounce|complaint","email":"…","permanent":true}]}'}</code>.</div>
    <div><button className="btn" onClick={async () => { if (confirm('Create a new signing secret? The old one stops working.')) setSecret((await call('POST', '/platform/integrations/mail-webhook/rotate', { confirm: true })).secret); }}>Create / rotate signing secret</button></div>{secret && <div className="banner warn" dir="ltr">Copy it now, it is shown once: <b>{secret}</b></div>}</div>
    <div className="card stack"><h3>Suppressed addresses</h3><form className="row" style={{ gap: 8 }} onSubmit={async (e) => { e.preventDefault(); await call('POST', '/platform/mail/suppressions', { email: em }); setEm(''); await sup.load(); }}><input className="input" type="email" value={em} onChange={(e) => setEm(e.target.value)} placeholder="block an address" required dir="ltr" /><button className="btn sm">Block</button></form>
      {(sup.d?.suppressions ?? []).slice(0, 30).map((s: any) => <div key={s.email} className="row small" style={{ gap: 8 }}><span dir="ltr" style={{ flex: 1 }}>{s.email}</span><Badge tone="warn">{s.reason}</Badge><button className="btn sm" onClick={async () => { await call('DELETE', `/platform/mail/suppressions/${encodeURIComponent(s.email)}`); await sup.load(); }}>Allow again</button></div>)}</div>
    <div className="card stack"><h3>Inbound messages</h3>{(inb.d?.messages ?? []).length === 0 ? <div className="mute small">None received.</div> : inb.d.messages.slice(0, 20).map((m: any) => <div key={m.id} className="small" dir="ltr">{when(m.received_at)} · {m.from_addr} → {m.to_addr} · {m.subject}</div>)}</div></div>;
}

function Releases({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/releases'); const [f, setF] = useState({ version: '', environment: 'staging', notes: '' }); const [msg, setMsg] = useState(''); const [rb, setRb] = useState(''); const [chk, setChk] = useState<Record<string, boolean>>({});
  const run = async (fn: () => Promise<any>) => { try { await fn(); setMsg(''); await load(); } catch (e: any) { setMsg(e?.message ?? 'Not allowed'); } };
  if (!d) return err ? <Msg m={err} bad /> : <Skeleton rows={3} />;
  const C = ['testsPassed', 'backupTaken', 'migrationsBackwardCompatible', 'rollbackPlanWritten'];
  return <div className="stack"><Msg m={msg} bad /><div className="mute small">Running now: <b>{d.current}</b>. This screen records approvals and prepares the exact commands; it never deploys by itself.</div>
    <form className="card row" style={{ gap: 8, flexWrap: 'wrap' }} onSubmit={(e) => { e.preventDefault(); void run(() => call('POST', '/platform/releases', f)); }}><input className="input" placeholder="version e.g. 58.1.0" value={f.version} onChange={(e) => setF({ ...f, version: e.target.value })} required dir="ltr" /><select className="input" value={f.environment} onChange={(e) => setF({ ...f, environment: e.target.value })}><option>staging</option><option>production</option></select><input className="input" style={{ flex: 1 }} placeholder="notes" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /><button className="btn primary">New release</button></form>
    {d.releases.map((r: any) => <div key={r.id} className="card stack"><div className="row" style={{ gap: 8, flexWrap: 'wrap' }}><b dir="ltr">{r.version}</b><Badge tone="ok">{r.environment}</Badge><Badge tone={r.status === 'DEPLOYED' ? 'ok' : r.status === 'ROLLED_BACK' ? 'bad' : 'warn'}>{r.status}</Badge><span className="mute small">{when(r.created_at)} · {r.created_by_email ?? ''}</span></div>{r.notes && <div className="small">{r.notes}</div>}
      {r.status === 'DRAFT' && <div className="stack small">{C.map((k) => <label key={k}><input type="checkbox" checked={!!chk[r.id + k]} onChange={(e) => setChk({ ...chk, [r.id + k]: e.target.checked })} /> {({ testsPassed: 'Tests passed (evidence reviewed)', backupTaken: 'Verified backup taken', migrationsBackwardCompatible: 'Migrations are backward compatible', rollbackPlanWritten: 'Rollback plan written' } as any)[k]}</label>)}
        <div><button className="btn sm primary" disabled={!C.every((k) => chk[r.id + k])} onClick={() => run(() => call('POST', `/platform/releases/${r.id}/approve`, { checks: Object.fromEntries(C.map((k) => [k, true])), confirm: true }))}>Approve</button></div></div>}
      <div className="row" style={{ gap: 8 }}><button className="btn sm" onClick={async () => setRb((await call('GET', `/platform/releases/${r.id}/runbook`)).runbook)}>Runbook</button>
        {r.status === 'APPROVED' && <button className="btn sm" onClick={() => confirm('Only press this AFTER you ran the runbook. Mark as deployed?') && run(() => call('POST', `/platform/releases/${r.id}/deployed`, { confirm: true }))}>Mark deployed</button>}
        {r.status === 'DEPLOYED' && <button className="btn sm" onClick={() => { const reason = prompt('Why roll back?'); if (reason) void run(() => call('POST', `/platform/releases/${r.id}/rollback`, { reason, confirm: true })); }}>Record rollback</button>}</div></div>)}
    {rb && <pre className="card" dir="ltr" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{rb}</pre>}</div>;
}

function Maintenance({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/maintenance'); const [f, setF] = useState({ startsAt: '', endsAt: '', messageAr: '', messageEn: '' }); const [msg, setMsg] = useState('');
  if (!d) return err ? <Msg m={err} bad /> : <Skeleton rows={3} />;
  return <div className="stack"><Msg m={msg} bad /><div className="mute small">During a window every change is paused automatically (reading works) and the public status page <span dir="ltr">/status</span> shows it. It switches off by itself at the end; maintenance you switched on by hand is never touched.</div>
    <form className="card stack" onSubmit={async (e) => { e.preventDefault(); try { await call('POST', '/platform/maintenance', { startsAt: new Date(f.startsAt).toISOString(), endsAt: new Date(f.endsAt).toISOString(), messageAr: f.messageAr || undefined, messageEn: f.messageEn || undefined }); setMsg(''); await load(); } catch (x: any) { setMsg(x?.message ?? 'Check the dates and message'); } }}>
      <div className="grid2"><label className="stack small">Starts<input className="input" type="datetime-local" value={f.startsAt} onChange={(e) => setF({ ...f, startsAt: e.target.value })} required /></label><label className="stack small">Ends<input className="input" type="datetime-local" value={f.endsAt} onChange={(e) => setF({ ...f, endsAt: e.target.value })} required /></label>
        <input className="input" dir="rtl" placeholder="الرسالة" value={f.messageAr} onChange={(e) => setF({ ...f, messageAr: e.target.value })} /><input className="input" placeholder="Message" value={f.messageEn} onChange={(e) => setF({ ...f, messageEn: e.target.value })} /></div><div><button className="btn primary">Schedule</button></div></form>
    <div className="card">{d.windows.length === 0 ? <div className="mute">None.</div> : d.windows.map((w: any) => <div key={w.id} className="row small" style={{ gap: 8 }}><span style={{ flex: 1 }}>{when(w.starts_at)} → {when(w.ends_at)} · {w.message_en ?? w.message_ar}</span><Badge tone={w.status === 'ACTIVE' ? 'bad' : 'ok'}>{w.status}</Badge>{['SCHEDULED', 'ACTIVE'].includes(w.status) && <button className="btn sm" onClick={async () => { await call('POST', `/platform/maintenance/${w.id}/cancel`); await load(); }}>Cancel</button>}</div>)}</div></div>;
}

function Usage({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/usage'); const [c, setC] = useState<any>({ currency: 'USD', serverMonthly: '', storagePerGbMonth: '', emailPerThousand: '' });
  useEffect(() => { if (d?.costs) setC({ ...c, ...d.costs }); }, [d]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return err ? <Msg m={err} bad /> : <Skeleton rows={3} />;
  const num = (v: any) => (v === '' || v === undefined ? undefined : Number(v));
  return <div className="stack"><form className="card stack" onSubmit={async (e) => { e.preventDefault(); await call('PUT', '/platform/costs', { currency: c.currency, serverMonthly: num(c.serverMonthly), storagePerGbMonth: num(c.storagePerGbMonth), emailPerThousand: num(c.emailPerThousand) }); await load(); }}>
    <h3>Unit prices (from your own invoices)</h3><div className="mute small">No price is assumed. Costs below appear only for the numbers you enter.</div>
    <div className="grid2"><label className="stack small">Currency<input className="input" maxLength={3} value={c.currency} onChange={(e) => setC({ ...c, currency: e.target.value })} dir="ltr" /></label><label className="stack small">Server + database per month<input className="input" type="number" step="any" value={c.serverMonthly ?? ''} onChange={(e) => setC({ ...c, serverMonthly: e.target.value })} dir="ltr" /></label>
      <label className="stack small">Storage per GB per month<input className="input" type="number" step="any" value={c.storagePerGbMonth ?? ''} onChange={(e) => setC({ ...c, storagePerGbMonth: e.target.value })} dir="ltr" /></label><label className="stack small">E-mail per 1000<input className="input" type="number" step="any" value={c.emailPerThousand ?? ''} onChange={(e) => setC({ ...c, emailPerThousand: e.target.value })} dir="ltr" /></label></div><div><button className="btn">Save</button></div></form>
    <div className="card"><div className="small mute">{d.totals.companies} companies · {d.totals.storageMb} MB files · {d.totals.emailsThisMonth} e-mails this month{d.totals.serverSharePerCompany !== null && ` · server share per company ${d.totals.serverSharePerCompany} ${d.costs.currency}`}</div>
      <table><thead><tr><th>Company</th><th>Users</th><th>Files MB</th><th>E-mails / month</th><th>Database</th><th>Quota (MB / mails)</th><th>Est. cost</th></tr></thead><tbody>{d.companies.map((x: any) => <tr key={x.id}><td>{x.name}</td><td className="num">{x.users}</td><td className="num" style={{ color: x.over.storage ? 'var(--bad)' : undefined }}>{x.storageMb}</td><td className="num" style={{ color: x.over.emails ? 'var(--bad)' : undefined }}>{x.emailsThisMonth}</td><td className="num">{x.databaseBytes === null ? 'shared' : Math.round(x.databaseBytes / 1e6) + ' MB'}</td>
        <td><form className="row" style={{ gap: 4 }} onSubmit={async (e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); await call('PUT', `/platform/tenants/${x.id}/quotas`, { maxStorageMb: num(fd.get('s')) ?? null, maxEmailsMonth: num(fd.get('m')) ?? null }); await load(); }}><input name="s" className="input" style={{ width: 70 }} type="number" defaultValue={x.quota?.maxStorageMb ?? ''} aria-label="storage quota MB" /><input name="m" className="input" style={{ width: 70 }} type="number" defaultValue={x.quota?.maxEmailsMonth ?? ''} aria-label="email quota" /><button className="btn sm">Set</button></form></td>
        <td className="num">{x.estimatedCost === null ? '—' : x.estimatedCost}</td></tr>)}</tbody></table></div></div>;
}

const LEGAL_KINDS = [['terms', 'Terms of use'], ['privacy', 'Privacy policy'], ['pricing', 'Pricing notes']] as const;
function Legal({ call }: { call: Call }) {
  const { d, err, load } = useLoad(call, '/platform/legal'); const [k, setK] = useState<'terms' | 'privacy' | 'pricing'>('terms'); const [f, setF] = useState({ titleAr: '', titleEn: '', bodyAr: '', bodyEn: '', notify: true, requireAck: false }); const [msg, setMsg] = useState(''); const [bad, setBad] = useState(false);
  useEffect(() => { const c = d?.current?.[k]; setF((x) => ({ ...x, titleAr: c?.titleAr ?? '', titleEn: c?.titleEn ?? '', bodyAr: c?.bodyAr ?? '', bodyEn: c?.bodyEn ?? '' })); }, [d, k]);
  if (!d) return err ? <Msg m={err} bad /> : <Skeleton rows={4} />;
  const cur = d.current[k];
  return <div className="stack"><Msg m={msg} bad={bad} /><div className="mute small">Everything written here is shown to every user at once (public pages, Settings → Legal in every account, the apps). Publishing creates a new version; older versions stay in the history. Prices themselves come from the plans (Plans tab); the pricing notes are extra text shown above them.</div>
    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>{LEGAL_KINDS.map(([id, label]) => <button key={id} className={`btn sm${k === id ? ' primary' : ''}`} onClick={() => setK(id)}>{label} {d.current[id] && <Badge tone="ok">v{d.current[id].version}</Badge>}</button>)}</div>
    <form className="card stack" onSubmit={async (e) => { e.preventDefault(); try { const r = await call('POST', `/platform/legal/${k}`, { titleAr: f.titleAr || undefined, titleEn: f.titleEn || undefined, bodyAr: f.bodyAr || undefined, bodyEn: f.bodyEn || undefined, notify: f.notify, requireAck: f.notify && f.requireAck }); setMsg(`Published version ${r.version}${r.announcementId ? ' and every user is being notified' : ''}.`); setBad(false); await load(); } catch (x: any) { setMsg(x?.message ?? 'Write at least one language completely (title and text).'); setBad(true); } }}>
      <h3>{LEGAL_KINDS.find((x) => x[0] === k)![1]} {cur ? <span className="mute small">(current: v{cur.version}, {new Date(cur.publishedAt).toLocaleString()})</span> : <span className="mute small">(not published yet: the built-in draft is shown)</span>}</h3>
      <div className="grid2"><input className="input" dir="rtl" placeholder="العنوان" value={f.titleAr} onChange={(e) => setF({ ...f, titleAr: e.target.value })} /><input className="input" placeholder="Title" value={f.titleEn} onChange={(e) => setF({ ...f, titleEn: e.target.value })} />
        <textarea className="input" dir="rtl" rows={14} placeholder="النص (نص عادي، كل سطر فقرة)" value={f.bodyAr} onChange={(e) => setF({ ...f, bodyAr: e.target.value })} /><textarea className="input" rows={14} placeholder="Text (plain text, one paragraph per line)" value={f.bodyEn} onChange={(e) => setF({ ...f, bodyEn: e.target.value })} /></div>
      <label className="small"><input type="checkbox" checked={f.notify} onChange={(e) => setF({ ...f, notify: e.target.checked })} /> Tell every user (in-app announcement)</label>
      <label className="small"><input type="checkbox" checked={f.notify && f.requireAck} disabled={!f.notify} onChange={(e) => setF({ ...f, requireAck: e.target.checked })} /> Users must press "I understand" (recorded per person)</label>
      <div><button className="btn primary">Publish new version</button></div></form>
    <div className="card"><h3>History</h3>{d.history.length === 0 ? <div className="mute small">Nothing yet.</div> : d.history.slice(0, 15).map((h: any) => <div key={h.kind + h.version} className="small">{h.kind} v{h.version} · {h.title_en || h.title_ar} · {new Date(h.published_at).toLocaleString()}{h.announcement_id ? ' · users notified' : ''}</div>)}</div></div>;
}

export function IntegrationsTab({ call }: { call: Call }) {
  const T = ['connections', 'legal', 'email', 'push', 'domains', 'webhooks', 'releases', 'maintenance', 'usage'] as const; const [t, setT] = useState<(typeof T)[number]>('connections');
  return <div className="stack"><div className="tabs" role="tablist">{T.map((k) => <button key={k} role="tab" aria-selected={t === k} className="tab" onClick={() => setT(k)}>{k[0].toUpperCase() + k.slice(1)}</button>)}</div>
    {t === 'connections' && <Status call={call} go={(x) => setT(x as any)} />}{t === 'push' && <Push call={call} />}{t === 'legal' && <Legal call={call} />}{t === 'email' && <Mail call={call} />}{t === 'domains' && <Domains call={call} />}{t === 'webhooks' && <Hooks call={call} />}{t === 'releases' && <Releases call={call} />}{t === 'maintenance' && <Maintenance call={call} />}{t === 'usage' && <Usage call={call} />}</div>;
}
