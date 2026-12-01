// Company finance and payroll screens. Only people holding the finance / payroll permissions ever get here (the server enforces it too).
import { useState } from 'react';
import { del, get, patch, post, put } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Badge, Field, Skeleton, compactMoney, money, num, useAction, useLoad, useToast } from '../ui';
import { FinanceOverview } from './financeview';
import { useLists } from '../lists';

const L = {
  ar: { finance: 'المالية', overview: 'نظرة عامة', entries: 'الإيرادات والمصروفات', recurring: 'الاشتراكات المتكررة', search: 'بحث في البنود', all: 'الكل', exportCsv: 'تصدير CSV', year: 'السنة', revenue: 'إيراد الفواتير (بدون ضريبة)', otherIncome: 'إيرادات أخرى', expenses: 'إجمالي المصروفات', payroll: 'الرواتب', profit: 'صافي الربح', collected: 'المحصّل', projExp: 'مصروفات المشاريع', genExp: 'مصروفات عامة',
    byCat: 'أكبر بنود المصروفات', byProject: 'ربحية المشاريع', cost: 'تكلفة', income: 'إيراد', empty: 'لا توجد بيانات بعد', add: 'إضافة', kind: 'النوع', INCOME: 'إيراد', EXPENSE: 'مصروف', category: 'البند', amount: 'المبلغ', currency: 'العملة', date: 'التاريخ', desc: 'الوصف', del: 'حذف', save: 'حفظ',
    name: 'الاسم', every: 'التكرار', MONTHLY: 'شهري', QUARTERLY: 'ربع سنوي', YEARLY: 'سنوي', startOn: 'يبدأ في', endOn: 'ينتهي في (اختياري)', nextDue: 'الاستحقاق القادم', active: 'فعّال', pause: 'إيقاف', resume: 'تفعيل', runNow: 'توليد المستحق الآن', generated: 'تم توليد {n} قيداً',
    subsHint: 'اشتراكات البرامج والإيجار وعقود التوريد المتكررة: تُسجَّل تلقائياً في تاريخ استحقاقها وتدخل في الأرباح.', month: 'الشهر', hint: 'الإيراد يُحسب من الفواتير الصادرة بتاريخ إصدارها، وتُطرح إشعارات الدائن. العملات لا تُجمع معاً.',
    runs: 'مسيرات الرواتب', people: 'الموظفون', settings: 'الإعدادات', newRun: 'إنشاء مسيّر لشهر', period: 'الشهر', status: 'الحالة', DRAFT: 'مسودة', APPROVED: 'معتمد', PAID: 'مصروف', gross: 'الإجمالي', net: 'الصافي', open: 'فتح', back: 'رجوع', approve: 'اعتماد', markPaid: 'تأكيد الصرف', deleteRun: 'حذف المسيّر',
    basis: 'الأساس', allowances: 'البدلات', bonus: 'مكافأة', extraDed: 'خصم إضافي', deductions: 'الاستقطاعات', hours: 'ساعات', type: 'النوع', MONTHLY_T: 'راتب شهري', HOURLY: 'بالساعة', base: 'الراتب الأساسي', hourly: 'سعر الساعة', effective: 'ساري من', setTerms: 'تعيين', noTerms: 'لم يُحدَّد',
    dedHint: 'نسب تُخصم من الإجمالي (مثل التأمينات والضريبة) كما تحددها شركتك. النظام لا يطبّق قوانين التأمينات أو الضرائب تلقائياً: راجع محاسبك.', addDed: 'إضافة استقطاع', pct: '٪', allowName: 'اسم البدل', addAllow: 'إضافة بدل',
    sensitive: 'بيانات الرواتب سرّية: مشفّرة، وكل اطلاع عليها يُسجَّل.', payslips: 'قسائم الراتب', noPayslips: 'لا توجد قسائم معتمدة بعد.', print: 'طباعة', saved: 'تم الحفظ', needComp: 'حدّد رواتب الموظفين أولاً من تبويب الموظفين.', note: 'ملاحظة' },
  en: { finance: 'Finance', overview: 'Overview', entries: 'Income & expenses', recurring: 'Recurring & subscriptions', search: 'Search entries', all: 'All', exportCsv: 'Export CSV', year: 'Year', revenue: 'Invoiced revenue (excl. VAT)', otherIncome: 'Other income', expenses: 'Total expenses', payroll: 'Payroll', profit: 'Net profit', collected: 'Collected', projExp: 'Project expenses', genExp: 'General expenses',
    byCat: 'Largest expense categories', byProject: 'Project profitability', cost: 'Cost', income: 'Revenue', empty: 'No data yet', add: 'Add', kind: 'Type', INCOME: 'Income', EXPENSE: 'Expense', category: 'Category', amount: 'Amount', currency: 'Currency', date: 'Date', desc: 'Description', del: 'Delete', save: 'Save',
    name: 'Name', every: 'Repeats', MONTHLY: 'Monthly', QUARTERLY: 'Quarterly', YEARLY: 'Yearly', startOn: 'Starts on', endOn: 'Ends on (optional)', nextDue: 'Next due', active: 'Active', pause: 'Pause', resume: 'Resume', runNow: 'Generate what is due', generated: '{n} entries generated',
    subsHint: 'Software subscriptions, rent and standing contracts are recorded automatically on their due dates and count toward profit.', month: 'Month', hint: 'Revenue is counted from issued invoices on their issue date, minus credit notes. Currencies are never added together.',
    runs: 'Payroll runs', people: 'Staff', settings: 'Settings', newRun: 'Create a run for', period: 'Month', status: 'Status', DRAFT: 'Draft', APPROVED: 'Approved', PAID: 'Paid', gross: 'Gross', net: 'Net', open: 'Open', back: 'Back', approve: 'Approve', markPaid: 'Confirm payment', deleteRun: 'Delete run',
    basis: 'Basis', allowances: 'Allowances', bonus: 'Bonus', extraDed: 'Extra deduction', deductions: 'Deductions', hours: 'hours', type: 'Type', MONTHLY_T: 'Monthly salary', HOURLY: 'Hourly', base: 'Base salary', hourly: 'Hourly rate', effective: 'Effective from', setTerms: 'Set', noTerms: 'Not set',
    dedHint: 'Percentages taken from gross pay (e.g. insurance, tax) as your company defines them. The system does not apply insurance or tax law automatically: check with your accountant.', addDed: 'Add deduction', pct: '%', allowName: 'Allowance name', addAllow: 'Add allowance',
    sensitive: 'Payroll data is confidential: encrypted, and every view is logged.', payslips: 'Payslips', noPayslips: 'No approved payslips yet.', print: 'Print', saved: 'Saved', needComp: 'Set staff pay first in the Staff tab.', note: 'Note' },
};
type Dict = typeof L.ar; const useL = () => { const { lang } = useI18n(); return { x: L[lang] as Dict, lang }; };
const monthName = (m: number, lang: string) => new Date(2000, m - 1, 1).toLocaleString(lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en', { month: 'short' });
const today = () => new Date().toISOString().slice(0, 10);
const CATS = ['Rent', 'Software', 'Utilities', 'Marketing', 'Travel', 'Equipment', 'Professional fees', 'Training', 'Taxes & fees', 'Other'];

function Tabs<T extends string>({ value, set, items }: { value: T; set: (v: T) => void; items: [T, string][] }) {
  return <div className="tabs" role="tablist">{items.map(([k, l]) => <button key={k} role="tab" aria-selected={value === k} className="tab" onClick={() => set(k)}>{l}</button>)}</div>;
}

/** Grouped bars per month: money in (revenue + other income) against money out. A table below carries the exact figures. */
function Chart({ months, cur, lang, x }: { months: any[]; cur: string; lang: string; x: Dict }) {
  const max = Math.max(1, ...months.flatMap((m) => [m.revenue + m.otherIncome, m.expenses])); const W = 720, H = 190, bw = 18, gap = W / 12;
  return <figure style={{ margin: 0 }}><svg viewBox={`0 0 ${W} ${H + 24}`} role="img" aria-label={`${x.revenue} / ${x.expenses}`} style={{ width: '100%', height: 'auto' }}>
    {months.map((m, i) => { const inH = ((m.revenue + m.otherIncome) / max) * H, outH = (m.expenses / max) * H, cx = i * gap + gap / 2;
      return <g key={i}><title>{`${monthName(m.month, lang)}: ${money(m.revenue + m.otherIncome, cur, lang)} / ${money(m.expenses, cur, lang)}`}</title>
        <rect x={cx - bw - 1} y={H - inH} width={bw} height={Math.max(inH, 0)} rx={3} fill="var(--ok)" /><rect x={cx + 1} y={H - outH} width={bw} height={Math.max(outH, 0)} rx={3} fill="var(--bad)" />
        <text x={cx} y={H + 16} textAnchor="middle" fontSize="11" fill="var(--mute)">{monthName(m.month, lang)}</text></g>; })}
  </svg><figcaption className="small mute row" style={{ gap: 14 }}><span><i style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--ok)', borderRadius: 2 }} /> {x.income}</span><span><i style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--bad)', borderRadius: 2 }} /> {x.expenses}</span></figcaption></figure>;
}

export function FinancePage() {
  const { x, lang } = useL(); const { can } = useAuth(); const a = useAction(); const [toast, say] = useToast(); const [tab, setTab] = useState<'overview' | 'entries' | 'recurring'>('overview');
  const lists = useLists(); const [q, setQ] = useState(''); const [kf, setKf] = useState('ALL');
  const en = useLoad(() => get('/finance/entries'), []); const rc = useLoad(async () => { if (can('finance', 'create')) await post('/finance/recurring/run', {}).catch(() => null); return get('/finance/recurring'); }, []);
  const [f, setF] = useState({ kind: 'EXPENSE', category: 'Rent', amount: '', currency: 'EGP', date: today(), description: '' });
  const [r, setR] = useState({ kind: 'EXPENSE', name: '', category: 'Software', amount: '', currency: 'EGP', every: 'MONTHLY', startOn: today(), endOn: '' });
  const reloadAll = () => { en.reload(); rc.reload(); };
  const addEntry = a.form(async () => { await post('/finance/entries', { kind: f.kind, category: f.category, amountMinor: Math.round(Number(f.amount) * 100), currency: f.currency, date: f.date, ...(f.description ? { description: f.description } : {}) }); setF({ ...f, amount: '', description: '' }); reloadAll(); say(x.saved); });
  const addRec = a.form(async () => { await post('/finance/recurring', { kind: r.kind, name: r.name, category: r.category, amountMinor: Math.round(Number(r.amount) * 100), currency: r.currency, every: r.every, startOn: r.startOn, ...(r.endOn ? { endOn: r.endOn } : {}) }); setR({ ...r, name: '', amount: '' }); await post('/finance/recurring/run', {}); reloadAll(); say(x.saved); });
  const cur = ['EGP', 'USD', 'EUR', 'SAR', 'AED'];
  return <>{toast}<h1>{x.finance}</h1>
    <Tabs value={tab} set={setTab} items={[['overview', x.overview], ['entries', x.entries], ['recurring', x.recurring]]} />
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    {tab === 'overview' && <FinanceOverview />}
    {tab === 'entries' && <>
      {can('finance', 'create') && <form className="card stack" onSubmit={addEntry}><div className="grid2">
        <Field label={x.kind}><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="INCOME">{x.INCOME}</option><option value="EXPENSE">{x.EXPENSE}</option></select></Field>
        <Field label={x.category}><input list="cats" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} required minLength={2} maxLength={60} /><datalist id="cats">{[...new Set([...lists.items('expense_category').map((i) => lists.text(i)), ...CATS])].map((c) => <option key={c} value={c} />)}</datalist></Field>
        <Field label={x.amount}><input type="number" min="0.01" step="0.01" dir="ltr" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required /></Field>
        <Field label={x.currency}><select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>{cur.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field label={x.date}><input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} required /></Field>
        <Field label={x.desc}><input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} maxLength={500} /></Field></div><div><button className="btn primary" disabled={a.busy}>{x.add}</button></div></form>}
      <div className="row wrap"><input aria-label={x.search} placeholder={x.search} value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 260 }} />
        <div className="seg">{(['ALL', 'INCOME', 'EXPENSE'] as const).map((k) => <button key={k} aria-pressed={kf === k} onClick={() => setKf(k)}>{k === 'ALL' ? x.all : x[k]}</button>)}</div><span style={{ flex: 1 }} />
        {can('finance', 'export') && <a className="btn sm" href="/api/export/finance" download>{x.exportCsv}</a>}</div>
      <div className="card"><table><tbody>{!en.data || en.data.entries.length === 0 ? <tr><td className="mute">{x.empty}</td></tr> : en.data.entries.filter((e: any) => (kf === 'ALL' || e.kind === kf) && (!q.trim() || `${e.category} ${e.description ?? ''}`.toLowerCase().includes(q.trim().toLowerCase()))).map((e: any) => <tr key={e.id}><td className="num">{e.date}</td><td><Badge tone={e.kind === 'INCOME' ? 'ok' : 'bad'}>{x[e.kind as 'INCOME']}</Badge></td><td>{e.category}{e.recurring && <span className="mute small"> ↻</span>}<div className="mute small">{e.description}</div></td>
        <td className="money">{money(e.amountMinor, e.currency, lang)}</td><td>{can('finance', 'edit') && <button className="btn sm danger" disabled={a.busy} onClick={() => a.run(async () => { await del(`/finance/entries/${e.id}`); reloadAll(); })}>{x.del}</button>}</td></tr>)}</tbody></table></div></>}
    {tab === 'recurring' && <>
      <div className="mute">{x.subsHint}</div>
      {can('finance', 'create') && <form className="card stack" onSubmit={addRec}><div className="grid2">
        <Field label={x.kind}><select value={r.kind} onChange={(e) => setR({ ...r, kind: e.target.value })}><option value="EXPENSE">{x.EXPENSE}</option><option value="INCOME">{x.INCOME}</option></select></Field>
        <Field label={x.name}><input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} required minLength={2} maxLength={120} /></Field>
        <Field label={x.category}><input list="cats" value={r.category} onChange={(e) => setR({ ...r, category: e.target.value })} required minLength={2} /></Field>
        <Field label={x.amount}><input type="number" min="0.01" step="0.01" dir="ltr" value={r.amount} onChange={(e) => setR({ ...r, amount: e.target.value })} required /></Field>
        <Field label={x.currency}><select value={r.currency} onChange={(e) => setR({ ...r, currency: e.target.value })}>{cur.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field label={x.every}><select value={r.every} onChange={(e) => setR({ ...r, every: e.target.value })}>{(['MONTHLY', 'QUARTERLY', 'YEARLY'] as const).map((k) => <option key={k} value={k}>{x[k]}</option>)}</select></Field>
        <Field label={x.startOn}><input type="date" value={r.startOn} onChange={(e) => setR({ ...r, startOn: e.target.value })} required /></Field>
        <Field label={x.endOn}><input type="date" value={r.endOn} onChange={(e) => setR({ ...r, endOn: e.target.value })} /></Field></div><div><button className="btn primary" disabled={a.busy}>{x.add}</button></div></form>}
      <div className="card"><table><tbody>{!rc.data || rc.data.items.length === 0 ? <tr><td className="mute">{x.empty}</td></tr> : rc.data.items.map((i: any) => <tr key={i.id}><td><b>{i.name}</b><div className="mute small">{i.category} · {x[i.every as 'MONTHLY']}</div></td><td><Badge tone={i.kind === 'INCOME' ? 'ok' : 'bad'}>{x[i.kind as 'INCOME']}</Badge></td><td className="money">{money(i.amountMinor, i.currency, lang)}</td>
        <td className="mute small">{x.nextDue}: <span className="num">{i.nextDue ?? '—'}</span></td><td>{can('finance', 'edit') && <button className="btn sm" disabled={a.busy} onClick={() => a.run(async () => { await patch(`/finance/recurring/${i.id}`, { active: !i.active }); reloadAll(); })}>{i.active ? x.pause : x.resume}</button>}</td></tr>)}</tbody></table>
        {can('finance', 'create') && <div style={{ marginTop: 10 }}><button className="btn sm" disabled={a.busy} onClick={() => a.run(async () => { const o = await post('/finance/recurring/run', {}); reloadAll(); say(x.generated.replace('{n}', String(o.created))); })}>{x.runNow}</button></div>}</div></>}
  </>;
}

// ===================== payroll =====================
const periodNow = () => new Date().toISOString().slice(0, 7);
export function PayrollPage() {
  const { x, lang } = useL(); const { can } = useAuth(); const a = useAction(); const [toast, say] = useToast(); const [tab, setTab] = useState<'runs' | 'people' | 'settings'>('runs');
  const [open, setOpen] = useState<string | null>(null); const [period, setPeriod] = useState(periodNow());
  const runs = useLoad(() => get('/payroll/runs'), []); const det = useLoad(async () => (open ? get(`/payroll/runs/${open}`) : null), [open]);
  const people = useLoad(() => get('/payroll/compensation'), []); const st = useLoad(() => get('/payroll/settings'), []);
  const [edit, setEdit] = useState<{ userId: string; type: 'MONTHLY' | 'HOURLY'; base: string; hourly: string; from: string; allow: { name: string; amount: string }[] } | null>(null);
  const [ded, setDed] = useState<{ name: string; pct: string }[] | null>(null); const [adj, setAdj] = useState<Record<string, { bonus: string; extra: string }>>({});
  const canEdit = can('payroll', 'edit'); const D = ded ?? (st.data?.deductions ?? []).map((d: any) => ({ name: d.name, pct: String(d.bp / 100) }));
  const create = a.form(async () => { const r = await post('/payroll/runs', { period }); runs.reload(); setOpen(r.id); });
  const act = (fn: () => Promise<unknown>) => a.run(async () => { await fn(); runs.reload(); det.reload(); say(x.saved); });
  const saveTerms = a.form(async () => { const e = edit!; await put(`/payroll/compensation/${e.userId}`, { effectiveFrom: e.from, terms: { type: e.type, ...(e.type === 'MONTHLY' ? { baseMinor: Math.round(Number(e.base) * 100) } : { hourlyMinor: Math.round(Number(e.hourly) * 100) }), allowances: e.allow.filter((q) => q.name && Number(q.amount) > 0).map((q) => ({ name: q.name, amountMinor: Math.round(Number(q.amount) * 100) })) } }); setEdit(null); people.reload(); say(x.saved); });
  const saveSettings = a.form(async () => { await put('/payroll/settings', { currency: st.data.currency, deductions: D.filter((d: any) => d.name && Number(d.pct) > 0).map((d: any) => ({ name: d.name, bp: Math.round(Number(d.pct) * 100) })) }); setDed(null); st.reload(); say(x.saved); });
  const cur = det.data?.run?.currency ?? 'EGP';
  return <>{toast}<h1>{x.payroll}</h1><div className="mute small">{x.sensitive}</div>
    {!open && <Tabs value={tab} set={setTab} items={[['runs', x.runs], ['people', x.people], ['settings', x.settings]]} />}
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    {tab === 'runs' && !open && <>
      {can('payroll', 'create') && <form className="card row" onSubmit={create}><Field label={x.newRun}><input type="month" value={period} max={periodNow()} onChange={(e) => setPeriod(e.target.value)} required /></Field><button className="btn primary" disabled={a.busy}>{x.add}</button></form>}
      <div className="card"><table><tbody>{!runs.data || runs.data.runs.length === 0 ? <tr><td className="mute">{x.needComp}</td></tr> : runs.data.runs.map((r: any) => <tr key={r.id}><td className="num"><b>{r.period}</b></td><td><Badge tone={r.status === 'DRAFT' ? undefined : 'ok'}>{x[r.status as 'DRAFT']}</Badge></td><td className="mute">{r.people}</td><td className="money">{money(r.grossMinor, r.currency, lang)}</td><td className="money">{money(r.netMinor, r.currency, lang)}</td><td><button className="btn sm" onClick={() => setOpen(r.id)}>{x.open}</button></td></tr>)}</tbody></table></div></>}
    {open && <>
      <div className="row"><button className="btn sm" onClick={() => setOpen(null)}>{x.back}</button></div>
      {!det.data ? <Skeleton rows={4} /> : <div className="card stack"><div className="row"><h3 style={{ flex: 1 }}>{det.data.run.period} <Badge tone={det.data.run.status === 'DRAFT' ? undefined : 'ok'}>{x[det.data.run.status as 'DRAFT']}</Badge></h3>
        <span className="mute">{x.gross}: <b className="money">{money(det.data.run.grossMinor, cur, lang)}</b> · {x.net}: <b className="money">{money(det.data.run.netMinor, cur, lang)}</b></span></div>
        <div style={{ overflowX: 'auto' }}><table><thead><tr><th>{x.name}</th><th className="num">{x.basis}</th><th className="num">{x.allowances}</th><th className="num">{x.bonus}</th><th className="num">{x.deductions}</th><th className="num">{x.extraDed}</th><th className="num">{x.net}</th><th /></tr></thead><tbody>{det.data.lines.map((l: any) => { const v = adj[l.id] ?? { bonus: String(l.bonusMinor / 100), extra: String(l.extraDeductionMinor / 100) }; const draft = det.data.run.status === 'DRAFT' && canEdit;
          return <tr key={l.id}><td>{l.name}{l.type === 'HOURLY' && <div className="mute small">{(l.minutes / 60).toFixed(2)} {x.hours}</div>}</td><td className="money">{money(l.basisMinor, cur, lang)}</td><td className="money">{money(l.allowances.reduce((s: number, q: any) => s + q.amountMinor, 0), cur, lang)}</td>
            <td className="money">{draft ? <input type="number" min="0" step="0.01" dir="ltr" style={{ width: 100 }} value={v.bonus} onChange={(e) => setAdj({ ...adj, [l.id]: { ...v, bonus: e.target.value } })} aria-label={x.bonus} /> : money(l.bonusMinor, cur, lang)}</td>
            <td className="money">{money(l.deductions.reduce((s: number, q: any) => s + q.amountMinor, 0), cur, lang)}</td>
            <td className="money">{draft ? <input type="number" min="0" step="0.01" dir="ltr" style={{ width: 100 }} value={v.extra} onChange={(e) => setAdj({ ...adj, [l.id]: { ...v, extra: e.target.value } })} aria-label={x.extraDed} /> : money(l.extraDeductionMinor, cur, lang)}</td>
            <td className="money"><b>{money(l.netMinor, cur, lang)}</b></td><td>{draft && adj[l.id] && <button className="btn sm primary" disabled={a.busy} onClick={() => act(async () => { await patch(`/payroll/runs/${open}/lines/${l.id}`, { bonusMinor: Math.round(Number(v.bonus || 0) * 100), extraDeductionMinor: Math.round(Number(v.extra || 0) * 100) }); setAdj((o) => { const { [l.id]: _, ...rest } = o; return rest; }); })}>{x.save}</button>}</td></tr>; })}</tbody></table></div>
        {canEdit && <div className="row">{det.data.run.status === 'DRAFT' && <><button className="btn primary" disabled={a.busy} onClick={() => act(() => post(`/payroll/runs/${open}/approve`))}>{x.approve}</button><button className="btn danger" disabled={a.busy} onClick={() => act(async () => { await del(`/payroll/runs/${open}`); setOpen(null); })}>{x.deleteRun}</button></>}
          {det.data.run.status === 'APPROVED' && <button className="btn primary" disabled={a.busy} onClick={() => act(() => post(`/payroll/runs/${open}/pay`))}>{x.markPaid}</button>}</div>}</div>}</>}
    {tab === 'people' && !open && <div className="card stack"><table><tbody>{!people.data ? <tr><td><Skeleton rows={2} /></td></tr> : people.data.people.map((p: any) => <tr key={p.userId}><td><b>{p.name}</b>{p.effectiveFrom && <div className="mute small">{x.effective}: <span className="num">{p.effectiveFrom}</span></div>}</td>
      <td className="money">{p.terms ? (p.terms.type === 'MONTHLY' ? `${money(p.terms.baseMinor, st.data?.currency ?? 'EGP', lang)}` : `${money(p.terms.hourlyMinor, st.data?.currency ?? 'EGP', lang)} / h`) : <span className="mute">{x.noTerms}</span>}{p.terms?.allowances?.length > 0 && <div className="mute small">+ {p.terms.allowances.map((q: any) => q.name).join(', ')}</div>}</td>
      <td>{canEdit && <button className="btn sm" onClick={() => setEdit({ userId: p.userId, type: p.terms?.type ?? 'MONTHLY', base: p.terms ? String(p.terms.baseMinor / 100) : '', hourly: p.terms ? String(p.terms.hourlyMinor / 100) : '', from: today(), allow: (p.terms?.allowances ?? []).map((q: any) => ({ name: q.name, amount: String(q.amountMinor / 100) })) })}>{x.setTerms}</button>}</td></tr>)}</tbody></table>
      {edit && <form className="card stack" onSubmit={saveTerms}><div className="grid2"><Field label={x.type}><select value={edit.type} onChange={(e) => setEdit({ ...edit, type: e.target.value as any })}><option value="MONTHLY">{x.MONTHLY_T}</option><option value="HOURLY">{x.HOURLY}</option></select></Field>
        {edit.type === 'MONTHLY' ? <Field label={x.base}><input type="number" min="0.01" step="0.01" dir="ltr" value={edit.base} onChange={(e) => setEdit({ ...edit, base: e.target.value })} required /></Field> : <Field label={x.hourly}><input type="number" min="0.01" step="0.01" dir="ltr" value={edit.hourly} onChange={(e) => setEdit({ ...edit, hourly: e.target.value })} required /></Field>}
        <Field label={x.effective}><input type="date" value={edit.from} onChange={(e) => setEdit({ ...edit, from: e.target.value })} required /></Field></div>
        {edit.allow.map((q, i) => <div className="grid2" key={i}><Field label={x.allowName}><input value={q.name} onChange={(e) => setEdit({ ...edit, allow: edit.allow.map((z, k) => (k === i ? { ...z, name: e.target.value } : z)) })} maxLength={60} /></Field><Field label={x.amount}><input type="number" min="0" step="0.01" dir="ltr" value={q.amount} onChange={(e) => setEdit({ ...edit, allow: edit.allow.map((z, k) => (k === i ? { ...z, amount: e.target.value } : z)) })} /></Field></div>)}
        <div className="row"><button type="button" className="btn sm" onClick={() => setEdit({ ...edit, allow: [...edit.allow, { name: '', amount: '' }] })}>{x.addAllow}</button><button className="btn primary" disabled={a.busy}>{x.save}</button><button type="button" className="btn" onClick={() => setEdit(null)}>×</button></div></form>}</div>}
    {tab === 'settings' && !open && st.data && <form className="card stack" onSubmit={saveSettings}><div className="mute small">{x.dedHint}</div>
      {D.map((d: any, i: number) => <div className="grid2" key={i}><Field label={x.name}><input value={d.name} onChange={(e) => setDed(D.map((z: any, k: number) => (k === i ? { ...z, name: e.target.value } : z)))} maxLength={60} /></Field><Field label={x.pct}><input type="number" min="0" max="50" step="0.01" dir="ltr" value={d.pct} onChange={(e) => setDed(D.map((z: any, k: number) => (k === i ? { ...z, pct: e.target.value } : z)))} /></Field></div>)}
      <div className="row"><button type="button" className="btn sm" onClick={() => setDed([...D, { name: '', pct: '' }])}>{x.addDed}</button>{canEdit && <button className="btn primary" disabled={a.busy}>{x.save}</button>}</div></form>}
  </>;
}

export function PayslipsPage() {
  const { x, lang } = useL(); const d = useLoad(() => get('/me/payslips'), []);
  if (!d.data) return <><h1>{x.payslips}</h1><Skeleton rows={3} /></>;
  return <><div className="row no-print"><h1 style={{ flex: 1 }}>{x.payslips}</h1><button className="btn sm" onClick={() => window.print()}>{x.print}</button></div>
    {d.data.payslips.length === 0 ? <div className="card mute">{x.noPayslips}</div> : d.data.payslips.map((p: any) => <div className="card stack print-area" key={p.period}><div className="row"><h3 style={{ flex: 1 }}>{p.period}</h3><Badge tone="ok">{x[p.status as 'APPROVED']}</Badge></div>
      <table><tbody><tr><td>{x.basis}</td><td className="money">{money(p.basisMinor, p.currency, lang)}</td></tr>{p.allowances.map((q: any) => <tr key={q.name}><td>{q.name}</td><td className="money">{money(q.amountMinor, p.currency, lang)}</td></tr>)}
        {p.bonusMinor > 0 && <tr><td>{x.bonus}</td><td className="money">{money(p.bonusMinor, p.currency, lang)}</td></tr>}<tr><td><b>{x.gross}</b></td><td className="money"><b>{money(p.grossMinor, p.currency, lang)}</b></td></tr>
        {p.deductions.map((q: any) => <tr key={q.name}><td>− {q.name} ({num(q.bp / 100, lang)}%)</td><td className="money">{money(q.amountMinor, p.currency, lang)}</td></tr>)}{p.extraDeductionMinor > 0 && <tr><td>− {x.extraDed}</td><td className="money">{money(p.extraDeductionMinor, p.currency, lang)}</td></tr>}
        <tr><td><b>{x.net}</b></td><td className="money"><b>{money(p.netMinor, p.currency, lang)}</b></td></tr></tbody></table></div>)}</>;
}
