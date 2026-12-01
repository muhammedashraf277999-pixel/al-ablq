// The contract payment schedule: what each client owes and when, what is overdue, and what has been collected.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { del, get, patch, post } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Badge, Field, Skeleton, fmtDate, money, useAction, useLoad, useToast, Empty } from '../ui';
import { live, pull } from './app';

const D = {
  ar: { title: 'الدفعات', all: 'الكل', OVERDUE: 'متأخرة', DUE_SOON: 'قريبة', SCHEDULED: 'قادمة', COLLECTED: 'محصّلة', list: 'قائمة', days: 'بالأيام', months: 'بالشهور', newPayment: 'دفعة جديدة', item: 'البند / المرحلة', amount: 'المبلغ', due: 'الاستحقاق', status: 'الحالة', actions: 'إجراء', collect: 'تسجيل التحصيل', edit: 'تعديل', undo: 'تراجع', del: 'حذف', empty: 'لا توجد دفعات', project: 'المشروع', titleLbl: 'البند', date: 'التاريخ', method: 'طريقة الدفع', ref: 'المرجع', save: 'حفظ', cancel: 'إلغاء', note: 'ملاحظة',
    CASH: 'نقداً', BANK: 'تحويل بنكي', CARD: 'بطاقة', WALLET: 'محفظة', CHEQUE: 'شيك', OTHER: 'أخرى', daysAgo: 'قبل {n} يوم', inDays: 'خلال {n} يوم', today: 'اليوم', total: 'إجمالي الدفعات', saved: 'تم الحفظ', confirmUndo: 'التراجع عن التحصيل؟', noProject: 'أنشئ مشروعاً أولاً', collectedOn: 'حُصّلت' },
  en: { title: 'Payments', all: 'All', OVERDUE: 'Overdue', DUE_SOON: 'Due soon', SCHEDULED: 'Scheduled', COLLECTED: 'Collected', list: 'List', days: 'By day', months: 'By month', newPayment: 'New payment', item: 'Item / phase', amount: 'Amount', due: 'Due', status: 'Status', actions: 'Actions', collect: 'Record collection', edit: 'Edit', undo: 'Undo', del: 'Delete', empty: 'No payments', project: 'Project', titleLbl: 'Item', date: 'Date', method: 'Method', ref: 'Reference', save: 'Save', cancel: 'Cancel', note: 'Note',
    CASH: 'Cash', BANK: 'Bank transfer', CARD: 'Card', WALLET: 'Wallet', CHEQUE: 'Cheque', OTHER: 'Other', daysAgo: '{n} days ago', inDays: 'in {n} days', today: 'Today', total: 'Total scheduled', saved: 'Saved', confirmUndo: 'Undo this collection?', noProject: 'Create a project first', collectedOn: 'Collected' },
};
const tone = (s: string) => (s === 'COLLECTED' ? 'ok' : s === 'OVERDUE' ? 'bad' : s === 'DUE_SOON' ? 'warn' : 'info') as 'ok' | 'bad' | 'warn' | 'info';
const today = () => new Date().toISOString().slice(0, 10);

export function PaymentsPage() {
  const { lang } = useI18n(); const x = D[lang]; const { can } = useAuth(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(() => get('/payments'), []); const projects = useLoad(async () => live((await pull()).projects), []);
  const [flt, setFlt] = useState('ALL'); const [view, setView] = useState<'list' | 'days' | 'months'>('list');
  const [dlg, setDlg] = useState<null | { kind: 'collect' | 'edit' | 'new'; row?: any }>(null);
  const [f, setF] = useState({ projectId: '', title: '', amount: '', dueOn: today(), collectedOn: today(), method: 'BANK', reference: '', note: '' });
  const rows: any[] = useMemo(() => (d.data?.payments ?? []).filter((r: any) => flt === 'ALL' || r.status === flt), [d.data, flt]);
  const rel = (r: any) => r.status === 'COLLECTED' ? `${x.collectedOn} ${fmtDate(r.collectedOn, lang)}` : r.daysToDue < 0 ? x.daysAgo.replace('{n}', String(-r.daysToDue)) : r.daysToDue === 0 ? x.today : x.inDays.replace('{n}', String(r.daysToDue));
  const close = () => { setDlg(null); a.setError(null); }; const done = () => { close(); d.reload(); say(x.saved); };
  const open = (kind: 'collect' | 'edit' | 'new', row?: any) => { setF({ projectId: projects.data?.[0]?.id ?? '', title: row?.title ?? '', amount: row ? String(row.amountMinor / 100) : '', dueOn: row?.dueOn ?? today(), collectedOn: today(), method: 'BANK', reference: '', note: row?.note ?? '' }); setDlg({ kind, row }); };
  useEffect(() => { if (new URLSearchParams(location.search).get('new') && projects.data) open('new'); }, [projects.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = a.form(async () => {
    if (dlg!.kind === 'collect') await post(`/payments/${dlg!.row.id}/collect`, { collectedOn: f.collectedOn, method: f.method, ...(f.reference ? { reference: f.reference } : {}) });
    else if (dlg!.kind === 'edit') await patch(`/payments/${dlg!.row.id}`, { title: f.title, amountMinor: Math.round(Number(f.amount) * 100), dueOn: f.dueOn, note: f.note || null });
    else await post('/payments', { projectId: f.projectId, title: f.title, amountMinor: Math.round(Number(f.amount) * 100), dueOn: f.dueOn });
    done();
  });
  const groups = useMemo(() => { if (view === 'list') return null; const m = new Map<string, any[]>(); for (const r of rows) { const k = view === 'days' ? r.dueOn : r.dueOn.slice(0, 7); (m.get(k) ?? m.set(k, []).get(k)!).push(r); } return [...m.entries()].sort(([p], [q]) => p.localeCompare(q)); }, [rows, view]);
  if (d.loading) return <><h1>{x.title}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">!</div>;
  const Row = ({ r }: { r: any }) => <tr key={r.id} style={{ boxShadow: r.status === 'OVERDUE' ? 'inset 3px 0 0 var(--bad)' : undefined }}>
    <td><b>{r.title}</b><div className="mute small"><Link to={`/projects/${r.projectId}`}>{r.projectName}</Link> · {r.clientName} · #{r.seq}</div></td><td className="money">{money(r.amountMinor, r.currency, lang)}</td>
    <td><div className="num">{fmtDate(r.dueOn, lang)}</div><div className="mute small">{rel(r)}</div></td><td><Badge tone={tone(r.status)}>{x[r.status as 'OVERDUE']}</Badge></td>
    <td className="row">{can('payments', 'edit') && (r.status === 'COLLECTED' ? <button className="btn sm" disabled={a.busy} onClick={() => confirm(x.confirmUndo) && a.run(async () => { await post(`/payments/${r.id}/undo`); d.reload(); })}>{x.undo}</button> : <><button className="btn sm primary" onClick={() => open('collect', r)}>{x.collect}</button><button className="btn sm" onClick={() => open('edit', r)}>{x.edit}</button></>)}
      {can('payments', 'delete') && r.status !== 'COLLECTED' && <button className="btn sm danger" disabled={a.busy} onClick={() => a.run(async () => { await del(`/payments/${r.id}`); d.reload(); })}>{x.del}</button>}</td></tr>;
  const table = (list: any[]) => <table><thead><tr><th>{x.item}</th><th>{x.amount}</th><th>{x.due}</th><th>{x.status}</th><th>{x.actions}</th></tr></thead><tbody>{list.map((r) => <Row key={r.id} r={r} />)}</tbody></table>;
  return <>{toast}
    <div className="row"><h1 style={{ flex: 1 }}>{x.title}</h1><button className="btn" onClick={() => window.print()}>🖨 {lang === 'ar' ? 'طباعة / PDF' : 'Print / PDF'}</button>{can('payments', 'create') && <button className="btn primary" data-testid="new-payment" onClick={() => open('new')} disabled={!projects.data?.length}>+ {x.newPayment}</button>}</div>
    {Object.entries(d.data.totals as Record<string, any>).map(([c, t]) => <div key={c} className="grid2">
      <div className="card kpi"><span className="l">{x.total} ({c})</span><span className="v money">{money(t.total, c, lang)}</span></div><div className="card kpi" style={{ boxShadow: 'inset 0 -3px 0 var(--ok)' }}><span className="l">{x.COLLECTED}</span><span className="v money">{money(t.collected, c, lang)}</span></div>
      <div className="card kpi" style={{ boxShadow: 'inset 0 -3px 0 var(--bad)' }}><span className="l">{x.OVERDUE}</span><span className="v money">{money(t.overdue, c, lang)}</span></div><div className="card kpi" style={{ boxShadow: 'inset 0 -3px 0 var(--warn)' }}><span className="l">{x.DUE_SOON}</span><span className="v money">{money(t.dueSoon, c, lang)}</span></div></div>)}
    <div className="row wrap"><div className="row wrap" role="group">{['ALL', 'OVERDUE', 'DUE_SOON', 'SCHEDULED', 'COLLECTED'].map((k) => <button key={k} className={`btn sm${flt === k ? ' primary' : ''}`} aria-pressed={flt === k} onClick={() => setFlt(k)}>{k === 'ALL' ? x.all : x[k as 'OVERDUE']}</button>)}</div><span style={{ flex: 1 }} />
      <div className="row" role="group">{(['list', 'days', 'months'] as const).map((k) => <button key={k} className={`btn sm${view === k ? ' primary' : ''}`} aria-pressed={view === k} onClick={() => setView(k)}>{x[k]}</button>)}</div></div>
    {a.error && !dlg && <div className="banner bad" role="alert">{a.error}</div>}
    {rows.length === 0 ? <div className="card"><Empty>{x.empty}</Empty></div> : groups ? groups.map(([k, list]) => <div className="card stack" key={k}><h3>{view === 'months' ? new Date(k + '-01T00:00:00Z').toLocaleString(lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : fmtDate(k, lang)}</h3>{table(list)}</div>) : <div className="card" style={{ overflowX: 'auto' }}>{table(rows)}</div>}
    {dlg && <div className="modal-back" onClick={close}><form className="card modal stack" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
      <h3>{dlg.kind === 'collect' ? x.collect : dlg.kind === 'edit' ? x.edit : x.newPayment}</h3>{dlg.row && <div className="mute small">{dlg.row.title} · {money(dlg.row.amountMinor, dlg.row.currency, lang)}</div>}
      {dlg.kind === 'collect' ? <div className="grid2"><Field label={x.date}><input type="date" value={f.collectedOn} max={today()} onChange={(e) => setF({ ...f, collectedOn: e.target.value })} required /></Field>
        <Field label={x.method}><select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>{['BANK', 'CASH', 'CHEQUE', 'CARD', 'WALLET', 'OTHER'].map((m) => <option key={m} value={m}>{x[m as 'CASH']}</option>)}</select></Field>
        <Field label={x.ref}><input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={120} dir="ltr" /></Field></div>
      : <div className="grid2">{dlg.kind === 'new' && <Field label={x.project}><select value={f.projectId} onChange={(e) => setF({ ...f, projectId: e.target.value })} required>{(projects.data ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}</select></Field>}
        <Field label={x.titleLbl}><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} required minLength={2} maxLength={160} /></Field><Field label={x.amount}><input type="number" min="0.01" step="0.01" dir="ltr" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required /></Field>
        <Field label={x.due}><input type="date" value={f.dueOn} onChange={(e) => setF({ ...f, dueOn: e.target.value })} required /></Field>{dlg.kind === 'edit' && <Field label={x.note}><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={500} /></Field>}</div>}
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}<div className="row"><button className="btn primary" disabled={a.busy}>{x.save}</button><button type="button" className="btn" onClick={close}>{x.cancel}</button></div></form></div>}
  </>;
}
