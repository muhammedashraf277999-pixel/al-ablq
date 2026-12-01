// Price quotes: list, build from line items, send / accept / reject, turn into a project, print to PDF.
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { del, get, patch, post } from '../api';
import { useAuth } from '../auth';
import { useBrand } from '../brand';
import { useI18n } from '../i18n';
import { Badge, Field, Skeleton, fmtDate, money, useAction, useLoad, useToast, Empty } from '../ui';
import { live, pull } from './app';

const X = {
  ar: { title: 'عروض الأسعار', newQuote: 'عرض سعر جديد', empty: 'لا توجد عروض أسعار بعد', number: 'الرقم', client: 'العميل', total: 'الإجمالي', status: 'الحالة', DRAFT: 'مسودة', SENT: 'مُرسل', ACCEPTED: 'مقبول', REJECTED: 'مرفوض', currency: 'العملة', tax: 'الضريبة %', valid: 'صالح حتى', notes: 'ملاحظات وشروط', lines: 'البنود', desc: 'الوصف', qty: 'الكمية', unit: 'سعر الوحدة', amount: 'المبلغ', addLine: '+ بند', sub: 'قبل الضريبة', taxAmt: 'الضريبة', save: 'حفظ', back: 'رجوع', send: 'تعليمه كمُرسل', accept: 'العميل وافق', reject: 'العميل رفض', convert: 'تحويل إلى مشروع', code: 'رمز المشروع (مثل P-010)', del: 'حذف', print: 'طباعة / حفظ PDF', locked: 'العرض المُرسل لا يُعدَّل: انسخه كعرض جديد.', project: 'المشروع', pickClient: 'اختر العميل', needClient: 'أضف عميلاً أولاً من «جديد».', converted: 'تم إنشاء المشروع', contract: 'العقد', edit: 'تعديل', quoteFor: 'عرض سعر إلى', validity: 'صالح حتى' },
  en: { title: 'Price quotes', newQuote: 'New quote', empty: 'No quotes yet', number: 'Number', client: 'Client', total: 'Total', status: 'Status', DRAFT: 'Draft', SENT: 'Sent', ACCEPTED: 'Accepted', REJECTED: 'Rejected', currency: 'Currency', tax: 'Tax %', valid: 'Valid until', notes: 'Notes & terms', lines: 'Line items', desc: 'Description', qty: 'Qty', unit: 'Unit price', amount: 'Amount', addLine: '+ Line', sub: 'Subtotal', taxAmt: 'Tax', save: 'Save', back: 'Back', send: 'Mark as sent', accept: 'Client accepted', reject: 'Client declined', convert: 'Turn into a project', code: 'Project code (e.g. P-010)', del: 'Delete', print: 'Print / save PDF', locked: 'A sent quote is not edited: copy it as a new quote.', project: 'Project', pickClient: 'Choose a client', needClient: 'Add a client first from “New”.', converted: 'Project created', contract: 'Contract', edit: 'Edit', quoteFor: 'Quote for', validity: 'Valid until' },
} as const;
const tone = (s: string) => (s === 'ACCEPTED' ? 'ok' : s === 'REJECTED' ? 'bad' : s === 'SENT' ? 'warn' : undefined);
const cents = (v: string) => Math.round(Number(v || 0) * 100);
type Ln = { description: string; qty: string; unit: string };

export function QuotesPage() {
  const { lang } = useI18n(); const x = X[lang]; const { can } = useAuth(); const nav = useNavigate(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(() => get('/quotes'), []); const cl = useLoad(async () => live(((await pull()) as any)?.clients ?? []), []);
  const [open, setOpen] = useState(false); const [f, setF] = useState({ clientId: '', currency: 'EGP', tax: '14', validUntil: '', notes: '' }); const [lines, setLines] = useState<Ln[]>([{ description: '', qty: '1', unit: '' }]);
  const sub = lines.reduce((s, l) => s + Math.round(Number(l.qty || 0) * cents(l.unit)), 0); const tax = Math.round((sub * Math.round(Number(f.tax || 0) * 100)) / 10000);
  const save = a.form(async () => { const r = await post('/quotes', { clientId: f.clientId || cl.data?.[0]?.id, currency: f.currency, taxBp: Math.round(Number(f.tax || 0) * 100), ...(f.validUntil ? { validUntil: f.validUntil } : {}), ...(f.notes ? { notes: f.notes } : {}), lines: lines.map((l) => ({ description: l.description, qty: Number(l.qty), unitMinor: cents(l.unit) })) }); say(x.save); nav(`/quotes/${r.id}`); });
  return <>{toast}<div className="row"><h1 style={{ flex: 1 }}>{x.title}</h1>{can('billing', 'create') && <button className="btn primary" onClick={() => setOpen(!open)}>+ {x.newQuote}</button>}</div>
    {open && <form className="card stack" onSubmit={save}>{cl.data && cl.data.length === 0 && <div className="banner warn">{x.needClient}</div>}
      <div className="grid2"><Field label={x.client}><select value={f.clientId || cl.data?.[0]?.id || ''} onChange={(e) => setF({ ...f, clientId: e.target.value })} required>{(cl.data ?? []).map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label={x.currency}><select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>{['EGP', 'USD', 'EUR', 'SAR', 'AED'].map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field label={x.tax}><input type="number" min="0" max="100" step="0.01" dir="ltr" value={f.tax} onChange={(e) => setF({ ...f, tax: e.target.value })} /></Field><Field label={x.valid}><input type="date" value={f.validUntil} onChange={(e) => setF({ ...f, validUntil: e.target.value })} /></Field></div>
      <h3>{x.lines}</h3>{lines.map((l, i) => <div className="row" key={i} style={{ alignItems: 'flex-end' }}><Field label={i === 0 ? x.desc : ''}><input value={l.description} onChange={(e) => setLines(lines.map((q, j) => (j === i ? { ...q, description: e.target.value } : q)))} required maxLength={300} /></Field>
        <Field label={i === 0 ? x.qty : ''}><input type="number" min="0.01" step="0.01" dir="ltr" style={{ width: 90 }} value={l.qty} onChange={(e) => setLines(lines.map((q, j) => (j === i ? { ...q, qty: e.target.value } : q)))} required /></Field>
        <Field label={i === 0 ? x.unit : ''}><input type="number" min="0" step="0.01" dir="ltr" style={{ width: 130 }} value={l.unit} onChange={(e) => setLines(lines.map((q, j) => (j === i ? { ...q, unit: e.target.value } : q)))} required /></Field>
        {lines.length > 1 && <button type="button" className="btn sm" aria-label={x.del} onClick={() => setLines(lines.filter((_, j) => j !== i))}>×</button>}</div>)}
      <div><button type="button" className="btn sm" onClick={() => setLines([...lines, { description: '', qty: '1', unit: '' }])}>{x.addLine}</button></div>
      <Field label={x.notes}><textarea rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} maxLength={2000} /></Field>
      <div className="row" style={{ justifyContent: 'flex-end', gap: 18 }}><span className="mute">{x.sub}: <b className="money">{money(sub, f.currency, lang)}</b></span><span className="mute">{x.taxAmt}: <b className="money">{money(tax, f.currency, lang)}</b></span><b className="money" style={{ fontSize: 20 }}>{money(sub + tax, f.currency, lang)}</b></div>
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}<div><button className="btn primary" disabled={a.busy || !cl.data?.length}>{x.save}</button></div></form>}
    {d.loading ? <Skeleton rows={3} /> : <div className="card"><table><tbody>{(d.data?.quotes ?? []).length === 0 ? <tr><td><Empty>{x.empty}</Empty></td></tr> : d.data.quotes.map((q: any) => <tr key={q.id}><td><Link to={`/quotes/${q.id}`}><b>{q.number}</b></Link></td><td>{q.clientName}</td><td className="money">{money(q.totalMinor, q.currency, lang)}</td><td><Badge tone={tone(q.status)}>{x[q.status as 'DRAFT']}</Badge></td></tr>)}</tbody></table></div>}</>;
}

export function QuoteDetail() {
  const { id } = useParams(); const { lang } = useI18n(); const x = X[lang]; const { can } = useAuth(); const { profile } = useBrand(); const nav = useNavigate(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(() => get(`/quotes/${id}`), [id]); const [code, setCode] = useState('');
  if (d.loading) return <Skeleton rows={5} />; if (!d.data) return null; const q = d.data; const st = (s: string) => a.run(async () => { await post(`/quotes/${id}/status`, { status: s }); d.reload(); });
  return <>{toast}<div className="row no-print"><Link className="btn sm" to="/quotes">{x.back}</Link><span style={{ flex: 1 }} />
    {can('billing', 'edit') && q.status === 'DRAFT' && <><button className="btn sm" disabled={a.busy} onClick={() => st('SENT')}>{x.send}</button><button className="btn sm danger" disabled={a.busy} onClick={() => a.run(async () => { await del(`/quotes/${id}`); nav('/quotes'); })}>{x.del}</button></>}
    {can('billing', 'edit') && q.status === 'SENT' && <><button className="btn sm primary" disabled={a.busy} onClick={() => st('ACCEPTED')}>{x.accept}</button><button className="btn sm" disabled={a.busy} onClick={() => st('REJECTED')}>{x.reject}</button></>}
    {q.status === 'ACCEPTED' && <Link className="btn sm" to={`/quotes/${id}/contract`}>{x.contract}</Link>}<button className="btn sm" onClick={() => window.print()}>🖨 {x.print}</button></div>
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}{q.status !== 'DRAFT' && <div className="mute small no-print">{x.locked}</div>}
    {q.status === 'ACCEPTED' && can('billing', 'create') && (q.projectId ? <div className="banner info no-print">{x.converted}: <Link to={`/projects/${q.projectId}`}>{x.project}</Link></div> : <form className="row no-print" onSubmit={(e) => { e.preventDefault(); void a.run(async () => { const r = await post(`/quotes/${id}/convert`, { code: code.trim() }); say(x.converted); nav(`/projects/${r.projectId}`); }); }}>
      <input placeholder={x.code} value={code} onChange={(e) => setCode(e.target.value)} dir="ltr" pattern="[A-Za-z0-9._\-]{2,30}" required /><button className="btn primary" disabled={a.busy}>{x.convert}</button></form>)}
    <div className="card stack print-area statement">
      <div className="row" style={{ alignItems: 'center' }}>{profile?.hasLogo && <img alt="" src={`/api/brand/logo?v=${profile.logoVersion}`} style={{ height: 48 }} />}<div style={{ flex: 1 }}><h2 style={{ margin: 0 }}>{profile?.displayName ?? ''}</h2><div className="mute small">{x.title} · {q.number}</div></div><Badge tone={tone(q.status)}>{x[q.status as 'DRAFT']}</Badge></div>
      <div><b>{x.quoteFor}:</b> {q.clientName}{q.validUntil ? <span className="mute"> · {x.validity}: {fmtDate(q.validUntil, lang)}</span> : null}</div>
      <table><thead><tr><th>{x.desc}</th><th className="num">{x.qty}</th><th className="num">{x.unit}</th><th className="num">{x.amount}</th></tr></thead><tbody>{q.lines.map((l: any, i: number) => <tr key={i}><td>{l.description}</td><td className="num">{l.qty}</td><td className="money">{money(l.unitMinor, q.currency, lang)}</td><td className="money">{money(Math.round(l.qty * l.unitMinor), q.currency, lang)}</td></tr>)}</tbody></table>
      <div className="stack" style={{ alignItems: 'flex-end', gap: 4 }}><span className="mute">{x.sub}: <b className="money">{money(q.subtotalMinor, q.currency, lang)}</b></span><span className="mute">{x.taxAmt} ({q.taxBp / 100}%): <b className="money">{money(q.taxMinor, q.currency, lang)}</b></span><b className="money" style={{ fontSize: 22 }}>{money(q.totalMinor, q.currency, lang)}</b></div>
      {q.notes && <div className="mute" style={{ whiteSpace: 'pre-wrap' }}>{q.notes}</div>}</div></>;
}

const DEFAULT_TPL = {
  ar: 'عقد تقديم خدمات\n\nتم الاتفاق بتاريخ {{date}} بين {{company}} (الطرف الأول) و{{client}} (الطرف الثاني).\n\n1. نطاق العمل: وفق بنود عرض السعر رقم {{quote}} المرفق وجزء لا يتجزأ من هذا العقد.\n2. قيمة العقد: {{subtotal}} قبل الضريبة، وبإجمالي {{total}} شاملاً الضريبة.\n3. الدفعات: تُسدَّد وفق جدول الدفعات المتفق عليه.\n4. المدة: يبدأ العمل بعد سداد الدفعة الأولى.\n5. التعديلات: أي تعديل على النطاق يتم بموافقة كتابية من الطرفين.\n6. القانون الواجب التطبيق وحل النزاعات: يُحدَّد حسب اتفاق الطرفين.\n\nمسودة قياسية تحتاج مراجعة قانونية قبل الاعتماد.',
  en: 'Services agreement\n\nMade on {{date}} between {{company}} (the Provider) and {{client}} (the Client).\n\n1. Scope: as set out in quote {{quote}}, which forms part of this agreement.\n2. Fee: {{subtotal}} before tax, {{total}} including tax.\n3. Payment: according to the agreed payment schedule.\n4. Start: work begins after the first instalment is paid.\n5. Changes: any change of scope needs written consent from both parties.\n6. Governing law and disputes: as agreed by the parties.\n\nStandard draft: have it reviewed by a lawyer before use.',
};
/** The contract is the company's own template text with the quote's facts filled in. Print or save as PDF; nothing is stored. */
export function ContractPage() {
  const { id } = useParams(); const { lang } = useI18n(); const { profile } = useBrand(); const d = useLoad(() => get(`/quotes/${id}`), [id]);
  if (d.loading) return <Skeleton rows={5} />; if (!d.data) return null; const q = d.data;
  const vars: Record<string, string> = { company: profile?.displayName ?? '', client: q.clientName, quote: q.number, total: money(q.totalMinor, q.currency, lang), subtotal: money(q.subtotalMinor, q.currency, lang), date: fmtDate(new Date().toISOString().slice(0, 10), lang), validUntil: q.validUntil ? fmtDate(q.validUntil, lang) : '' };
  const text = String(profile?.settings?.contractTemplate || DEFAULT_TPL[lang]).replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');
  return <><div className="row no-print"><Link className="btn sm" to={`/quotes/${id}`}>←</Link><span style={{ flex: 1 }} /><button className="btn primary" onClick={() => window.print()}>🖨 {X[lang].print}</button></div>
    <div className="card print-area statement"><div className="row" style={{ alignItems: 'center' }}>{profile?.hasLogo && <img alt="" src={`/api/brand/logo?v=${profile.logoVersion}`} style={{ height: 48 }} />}<h2 style={{ margin: 0 }}>{profile?.displayName ?? ''}</h2></div>
      <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.9, marginTop: 16 }} data-testid="contract-text">{text}</div>
      <div className="row" style={{ justifyContent: 'space-between', marginTop: 48 }}><div style={{ borderTop: '1px solid currentColor', paddingTop: 6, minWidth: 180 }}>{profile?.displayName ?? ''}</div><div style={{ borderTop: '1px solid currentColor', paddingTop: 6, minWidth: 180 }}>{q.clientName}</div></div></div></>;
}
