// Projects as cards (phase, specialty, manager, progress, contract value), a detail page with the payment schedule, and the clients list.
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { get, post, uuidv7 } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { useLists } from '../lists';
import { Badge, Field, Skeleton, compactMoney, fmtDate, money, statusTone, useAction, useLoad, useToast, Empty } from '../ui';
import { live, op, pull, sync } from './app';

const D = {
  ar: { projects: 'المشاريع', clients: 'العملاء', search: 'ابحث بالاسم أو العميل أو الرقم', all: 'الكل', details: 'التفاصيل', newProject: 'مشروع جديد', newClient: 'عميل جديد', empty: 'لا توجد مشاريع بعد', manager: 'المدير', specialty: 'التخصص', phase: 'المرحلة', type: 'النوع', progress: 'نسبة الإنجاز', contract: 'قيمة العقد', budget: 'ميزانية التكلفة', start: 'البداية', end: 'النهاية', save: 'حفظ', saved: 'تم الحفظ', none: '—',
    client: 'العميل', payments: 'جدول الدفعات', noPay: 'لا توجد دفعات مجدولة', addSchedule: 'إنشاء جدول دفعات', count: 'عدد الدفعات', first: 'تاريخ أول دفعة', every: 'كل (شهر)', generate: 'إنشاء', collected: 'محصّلة', due: 'الاستحقاق', amount: 'المبلغ', qr: 'رمز QR للمشروع', back: 'رجوع', hours: 'ساعات معتمدة', expenses: 'مصروفات معتمدة', status: 'الحالة', ACTIVE: 'جارٍ', PLANNED: 'مخطط', ON_HOLD: 'متوقف', DONE: 'مكتمل', CANCELLED: 'ملغي', name: 'الاسم', email: 'البريد', phone: 'الهاتف', print: 'طباعة', filter: 'التصفية',
    start_: 'بدء', hold: 'إيقاف', resume: 'استئناف', complete: 'إنجاز', cancel: 'إلغاء', unitTitle: 'دفعة' },
  en: { projects: 'Projects', clients: 'Clients', search: 'Search by name, client or code', all: 'All', details: 'Details', newProject: 'New project', newClient: 'New client', empty: 'No projects yet', manager: 'Manager', specialty: 'Specialty', phase: 'Phase', type: 'Type', progress: 'Progress', contract: 'Contract value', budget: 'Cost budget', start: 'Start', end: 'End', save: 'Save', saved: 'Saved', none: '—',
    client: 'Client', payments: 'Payment schedule', noPay: 'No payments scheduled', addSchedule: 'Create a payment schedule', count: 'Installments', first: 'First due date', every: 'Every (months)', generate: 'Create', collected: 'Collected', due: 'Due', amount: 'Amount', qr: 'Project QR code', back: 'Back', hours: 'Approved hours', expenses: 'Approved expenses', status: 'Status', ACTIVE: 'Active', PLANNED: 'Planned', ON_HOLD: 'On hold', DONE: 'Done', CANCELLED: 'Cancelled', name: 'Name', email: 'E-mail', phone: 'Phone', print: 'Print', filter: 'Filter',
    start_: 'Start', hold: 'Hold', resume: 'Resume', complete: 'Complete', cancel: 'Cancel', unitTitle: 'Installment' },
};
const useD = () => { const { lang } = useI18n(); return { x: D[lang] as typeof D.ar, lang }; };
const FLOW: Record<string, [string, string][]> = { PLANNED: [['start', 'start_'], ['cancel', 'cancel']], ACTIVE: [['hold', 'hold'], ['complete', 'complete']], ON_HOLD: [['resume', 'resume'], ['cancel', 'cancel']] };
export const Progress = ({ pct }: { pct: number }) => <div role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} style={{ height: 7, borderRadius: 4, background: 'var(--bg3)', overflow: 'hidden' }}><div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)', borderRadius: 4 }} /></div>;

export function QrDialog({ title, url, onClose }: { title: string; url: string; onClose: () => void }) {
  const { x } = useD(); const [img, setImg] = useState<string | null>(null);
  useEffect(() => { void QRCode.toDataURL(url, { margin: 2, width: 320, errorCorrectionLevel: 'M' }).then(setImg); }, [url]);
  return <div className="modal-back" onClick={onClose}><div className="card modal stack" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} style={{ textAlign: 'center' }}>
    {img && <div className="qr-poster print-area" style={{ margin: '0 auto' }}><b>{title}</b><img src={img} alt="QR" width={240} height={240} /><div className="small mute" dir="ltr" style={{ overflowWrap: 'anywhere' }}>{url}</div></div>}
    <div className="row" style={{ justifyContent: 'center' }}><button className="btn sm" onClick={() => window.print()}>{x.print}</button><button className="btn sm" onClick={onClose}>×</button></div></div></div>;
}

export function ProjectsPage() {
  const { x, lang } = useD(); const { can } = useAuth(); const L = useLists(); const [tab, setTab] = useState<'projects' | 'clients'>('projects');
  const d = useLoad(async () => ({ c: await pull(), dir: await get('/directory').catch(() => ({ users: [] })) }), []);
  const [q, setQ] = useState(''); const [st, setSt] = useState('ALL'); const [sp, setSp] = useState(''); const [qr, setQr] = useState<{ title: string; url: string } | null>(null);
  const rows = useMemo(() => { if (!d.data) return []; const clients = live(d.data.c.clients); const cn = (id: string) => clients.find((c) => c.id === id)?.name ?? '';
    return live(d.data.c.projects).filter((p) => (st === 'ALL' || p.status === st) && (!sp || p.specialty === sp) && `${p.code} ${p.name} ${cn(p.clientId)}`.toLowerCase().includes(q.toLowerCase())).map((p) => ({ ...p, clientName: cn(p.clientId) })); }, [d.data, q, st, sp]);
  if (d.loading) return <><h1>{x.projects}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">!</div>;
  const names = Object.fromEntries((d.data.dir as any).users.map((u: any) => [u.id, u.fullName])); const clients = live(d.data.c.clients);
  return <>
    <div className="row"><h1 style={{ flex: 1 }}>{x.projects}</h1>{can('projects', 'create') && <button className="btn primary" data-testid="new-project" onClick={() => window.dispatchEvent(new CustomEvent('folio:quick', { detail: 'project' }))}>+ {x.newProject}</button>}</div>
    <div className="tabs" role="tablist">{(['projects', 'clients'] as const).map((k) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{x[k]}</button>)}</div>
    {tab === 'projects' && <>
      <div className="row wrap"><input type="search" placeholder={x.search} value={q} onChange={(e) => setQ(e.target.value)} aria-label={x.search} style={{ flex: 1, minWidth: 220 }} />
        <select aria-label={x.status} value={st} onChange={(e) => setSt(e.target.value)}><option value="ALL">{x.all}</option>{['ACTIVE', 'PLANNED', 'ON_HOLD', 'DONE', 'CANCELLED'].map((k) => <option key={k} value={k}>{x[k as 'ACTIVE']}</option>)}</select>
        <select aria-label={x.specialty} value={sp} onChange={(e) => setSp(e.target.value)}><option value="">{x.specialty}: {x.all}</option>{L.items('project_specialty').map((i) => <option key={i.id} value={i.id}>{L.text(i)}</option>)}</select></div>
      {rows.length === 0 ? <div className="card"><Empty>{x.empty}</Empty></div> : <div className="cards">{rows.map((p) => (
        <div className="card pcard" key={p.id} data-testid="project-card">
          <div className="row"><Badge tone="info">{L.label('project_phase', p.phase) || x[p.status as 'ACTIVE']}</Badge><span style={{ flex: 1 }} /><code className="mute" dir="ltr">{p.code}</code></div>
          <Link to={`/projects/${p.id}`}><b style={{ fontSize: 17 }}>{p.name}</b></Link>
          <div className="mute small">{p.clientName}{p.specialty ? ` · ${L.label('project_specialty', p.specialty)}` : ''}</div>
          <div className="row small"><span className="mute">{p.managerId ? names[p.managerId] ?? '' : ''}</span><span style={{ flex: 1 }} /><b className="num">{p.progressPct ?? 0}%</b></div><Progress pct={p.progressPct ?? 0} />
          <div className="row"><b className="money" title={p.contractMinor != null ? money(p.contractMinor, p.currency, lang) : undefined}>{p.contractMinor != null ? money(p.contractMinor, p.currency, lang) : ''}</b><span style={{ flex: 1 }} />
            <button className="btn sm" aria-label={x.qr} title={x.qr} onClick={() => setQr({ title: `${p.code} · ${p.name}`, url: `${location.origin}/projects/${p.id}` })}>QR</button><Link className="btn sm" to={`/projects/${p.id}`}>{x.details}</Link></div></div>))}</div>}</>}
    {tab === 'clients' && <><div>{can('clients', 'create') && <button className="btn primary" onClick={() => window.dispatchEvent(new CustomEvent('folio:quick', { detail: 'client' }))}>+ {x.newClient}</button>}</div>
      <div className="card"><table><tbody>{clients.length === 0 ? <tr><td className="mute">{x.empty}</td></tr> : clients.map((c) => <tr key={c.id}><td><b>{c.name}</b></td><td className="mute" dir="ltr">{c.email}</td><td className="mute" dir="ltr">{c.phone}</td></tr>)}</tbody></table></div></>}
    {qr && <QrDialog {...qr} onClose={() => setQr(null)} />}
  </>;
}

export function ProjectDetail() {
  const { id } = useParams(); const nav = useNavigate(); const { x, lang } = useD(); const { can } = useAuth(); const L = useLists(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(async () => { const [c, dir, pay] = await Promise.all([pull(), get('/directory').catch(() => ({ users: [] })), can('payments', 'view') ? get(`/payments?projectId=${id}`).catch(() => null) : null]); return { c, dir, pay }; }, [id]);
  const [f, setF] = useState<any>(null); const [sch, setSch] = useState({ count: '4', first: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10), every: '1' }); const [qr, setQr] = useState(false);
  if (d.loading) return <Skeleton rows={4} />; if (!d.data) return <div className="banner bad">!</div>;
  const p = live(d.data.c.projects).find((q) => q.id === id); if (!p) return <div className="card mute">{x.empty}<div><Link to="/projects">{x.back}</Link></div></div>;
  const client = live(d.data.c.clients).find((c) => c.id === p.clientId); const users = (d.data.dir as any).users as { id: string; fullName: string }[];
  const mins = live(d.data.c.timeEntries).filter((e) => e.projectId === id && e.status === 'APPROVED').reduce((s, e) => s + e.minutes, 0); const spent = live(d.data.c.expenses).filter((e) => e.projectId === id && e.status === 'APPROVED').reduce((s, e) => s + e.amountMinor, 0);
  const edit = can('projects', 'edit'); const v = f ?? { phase: p.phase ?? '', specialty: p.specialty ?? '', projectType: p.projectType ?? '', managerId: p.managerId ?? '', progress: p.progressPct ?? 0, contract: p.contractMinor != null ? String(p.contractMinor / 100) : '', budget: p.budgetMinor != null ? String(p.budgetMinor / 100) : '', startOn: p.startOn ? String(p.startOn).slice(0, 10) : '', endOn: p.endOn ? String(p.endOn).slice(0, 10) : '' };
  const save = a.form(async () => { await sync(op('project', 'update', p.id, { baseVersion: p.version, data: { phase: v.phase || null, specialty: v.specialty || null, projectType: v.projectType || null, managerId: v.managerId || null, progressPct: Number(v.progress),
    ...(p.contractMinor != null ? { contractMinor: Math.round(Number(v.contract || 0) * 100), budgetMinor: Math.round(Number(v.budget || 0) * 100) } : {}), startOn: v.startOn || null, endOn: v.endOn || null } })); setF(null); d.reload(); say(x.saved); });
  const move = (act: string) => a.run(async () => { await sync(op('project', 'transition', p.id, { baseVersion: p.version, action: act })); d.reload(); });
  const mk = a.form(async () => { const n = Number(sch.count); const total = p.contractMinor ?? 0; const each = Math.floor(total / n); const items = Array.from({ length: n }, (_, i) => { const dt = new Date(sch.first + 'T00:00:00Z'); dt.setUTCMonth(dt.getUTCMonth() + i * Number(sch.every)); return { title: `${x.unitTitle} ${i + 1}/${n}`, amountMinor: i === n - 1 ? total - each * (n - 1) : each, dueOn: dt.toISOString().slice(0, 10) }; });
    await post('/payments/schedule', { projectId: p.id, installments: items }); d.reload(); say(x.saved); });
  const sel = (key: string, val: string, set: (s: string) => void) => <select value={val} onChange={(e) => set(e.target.value)} disabled={!edit}><option value="">{x.none}</option>{L.items(key).map((i) => <option key={i.id} value={i.id}>{L.text(i)}</option>)}</select>;
  return <>{toast}
    <div className="row"><button className="btn sm" onClick={() => nav('/projects')}>{x.back}</button><h1 style={{ flex: 1, margin: 0 }}>{p.name} <code className="mute" dir="ltr">{p.code}</code></h1><Badge tone={statusTone(p.status)}>{x[p.status as 'ACTIVE']}</Badge>
      {edit && (FLOW[p.status] ?? []).map(([act, label]) => <button key={act} className="btn sm" disabled={a.busy} onClick={() => move(act)}>{x[label as 'hold']}</button>)}<button className="btn sm" onClick={() => setQr(true)}>QR</button></div>
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    <div className="grid2"><div className="card kpi"><span className="l">{x.client}</span><span className="v" style={{ fontSize: 20 }}>{client?.name ?? x.none}</span></div>
      <div className="card kpi"><span className="l">{x.progress}</span><span className="v num">{v.progress}%</span><Progress pct={Number(v.progress)} /></div>
      <div className="card kpi"><span className="l">{x.hours}</span><span className="v num">{(mins / 60).toFixed(1)}</span></div>
      {p.budgetMinor != null && <div className="card kpi"><span className="l">{x.expenses}</span><span className="v num">{compactMoney(spent, lang)}<small>{p.currency}</small></span><span className="s">{x.budget}: {compactMoney(p.budgetMinor, lang)}</span></div>}</div>
    <form className="card stack" onSubmit={save}><div className="grid2">
      <Field label={x.phase}>{sel('project_phase', v.phase, (s) => setF({ ...v, phase: s }))}</Field><Field label={x.specialty}>{sel('project_specialty', v.specialty, (s) => setF({ ...v, specialty: s }))}</Field>
      <Field label={x.type}>{sel('project_type', v.projectType, (s) => setF({ ...v, projectType: s }))}</Field>
      <Field label={x.manager}><select value={v.managerId} onChange={(e) => setF({ ...v, managerId: e.target.value })} disabled={!edit}><option value="">{x.none}</option>{users.map((u) => <option key={u.id} value={u.id}>{u.fullName}</option>)}</select></Field>
      <Field label={`${x.progress} (${v.progress}%)`}><input type="range" min={0} max={100} step={5} value={v.progress} onChange={(e) => setF({ ...v, progress: Number(e.target.value) })} disabled={!edit} /></Field>
      {p.contractMinor != null && <><Field label={x.contract}><input type="number" min="0" step="0.01" dir="ltr" value={v.contract} onChange={(e) => setF({ ...v, contract: e.target.value })} disabled={!edit} /></Field><Field label={x.budget}><input type="number" min="0" step="0.01" dir="ltr" value={v.budget} onChange={(e) => setF({ ...v, budget: e.target.value })} disabled={!edit} /></Field></>}
      <Field label={x.start}><input type="date" value={v.startOn} onChange={(e) => setF({ ...v, startOn: e.target.value })} disabled={!edit} /></Field><Field label={x.end}><input type="date" value={v.endOn} onChange={(e) => setF({ ...v, endOn: e.target.value })} disabled={!edit} /></Field></div>
      {edit && <div><button className="btn primary" disabled={a.busy}>{x.save}</button></div>}</form>
    {d.data.pay && <div className="card stack"><h3>{x.payments}</h3>{d.data.pay.payments.length === 0 ? <div className="mute">{x.noPay}</div> : <table><tbody>{d.data.pay.payments.map((m: any) => <tr key={m.id}><td>{m.title}</td><td className="num">{fmtDate(m.dueOn, lang)}</td><td className="money">{money(m.amountMinor, m.currency, lang)}</td><td><Badge tone={m.status === 'COLLECTED' ? 'ok' : m.status === 'OVERDUE' ? 'bad' : m.status === 'DUE_SOON' ? 'warn' : undefined}>{m.status}</Badge></td></tr>)}</tbody></table>}
      {can('payments', 'create') && d.data.pay.payments.length === 0 && (p.contractMinor ?? 0) > 0 && <form className="row wrap" onSubmit={mk}><Field label={x.count}><input type="number" min={1} max={60} value={sch.count} onChange={(e) => setSch({ ...sch, count: e.target.value })} required style={{ width: 90 }} /></Field><Field label={x.first}><input type="date" value={sch.first} onChange={(e) => setSch({ ...sch, first: e.target.value })} required /></Field><Field label={x.every}><input type="number" min={1} max={12} value={sch.every} onChange={(e) => setSch({ ...sch, every: e.target.value })} style={{ width: 90 }} /></Field><button className="btn primary" disabled={a.busy}>{x.addSchedule}</button></form>}</div>}
    {qr && <QrDialog title={`${p.code} · ${p.name}`} url={`${location.origin}/projects/${p.id}`} onClose={() => setQr(false)} />}
  </>;
}
void uuidv7;
