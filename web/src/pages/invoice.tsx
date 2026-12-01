import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { get, patch } from '../api';
import { useAuth } from '../auth';
import { useBrand } from '../brand';
import { useI18n } from '../i18n';
import { Badge, Field, Skeleton, fmtDate, money, statusTone, useAction, useLoad, useToast } from '../ui';

interface Line { description: string; quantityMilli: number; unitMinor: number }
const lineAmount = (l: Line) => Math.floor((l.quantityMilli * l.unitMinor + 500) / 1000); // same rounding the database enforces
const qty = (milli: number) => (milli / 1000).toString();

export function InvoicePage() {
  const { id } = useParams(); const { t, lang } = useI18n(); const { can } = useAuth(); const { profile } = useBrand(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(async () => {
    const [inv, cl] = await Promise.all([get(`/billing/invoices/${id}`), get('/sync/changes').catch(() => null)]);
    return { inv, clients: (cl?.changes?.clients ?? []) as any[] };
  }, [id]);
  const [edit, setEdit] = useState<{ lines: Line[]; memo: string; dueDate: string; taxPct: string } | null>(null);
  if (d.loading) return <><h1>{t('invoices')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const { invoice: i, lines, payments, creditNotes } = d.data.inv; const client = d.data.clients.find((c) => c.id === i.clientId)?.name ?? '';
  const draft = i.status === 'DRAFT'; const canEdit = draft && can('billing', 'edit');
  const startEdit = () => setEdit({ lines: lines.map((l: any) => ({ description: l.description, quantityMilli: l.quantityMilli, unitMinor: l.unitMinor })), memo: i.memo ?? '', dueDate: i.dueDate ? String(i.dueDate).slice(0, 10) : '', taxPct: String(i.taxBp / 100) });
  const live = edit ? edit.lines : null;
  const preview = live ? { sub: live.reduce((s, l) => s + lineAmount(l), 0) } : null;
  const setLine = (n: number, p: Partial<Line>) => setEdit((e) => e && { ...e, lines: e.lines.map((l, k) => (k === n ? { ...l, ...p } : l)) });
  const save = a.form(async () => { await patch(`/billing/invoices/${id}`, { baseVersion: i.version, memo: edit!.memo || null, dueDate: edit!.dueDate || null, taxBp: Math.round(Number(edit!.taxPct) * 100), lines: edit!.lines }); setEdit(null); d.reload(); say(t('savedOk')); });
  return (
    <>
      {toast}<div className="row no-print"><Link to="/billing" className="btn sm">{t('backTo')}</Link><div style={{ flex: 1 }} />
        {canEdit && !edit && <button className="btn sm" onClick={startEdit}>{t('edit')}</button>}<button className="btn sm primary" onClick={() => window.print()}>{t('print')}</button></div>
      {a.error && <div className="banner bad no-print" role="alert">{a.error}</div>}
      <div className="card print-area stack invoice">
        <div className="row">{profile?.hasLogo ? <img className="logo" alt="" src={`/api/brand/logo?v=${profile.logoVersion}`} /> : <b style={{ fontSize: 20 }}>{profile?.displayName ?? t('app')}</b>}<div style={{ flex: 1 }} />
          <div className="stack" style={{ textAlign: 'end' }}><h2 style={{ margin: 0 }}>{i.kind === 'CREDIT_NOTE' ? t('creditNoteTitle') : t('invoiceTitle')} <span className="num">{i.number ?? ''}</span></h2>
            <div><Badge tone={statusTone(i.status)}>{i.status}</Badge></div>{draft && <div className="mute small">{t('draftNote')}</div>}</div></div>
        <div className="grid2"><div><div className="mute small">{t('billTo')}</div><b>{client}</b></div>
          <div><div className="mute small">{t('issuedOn')}</div><span className="num">{fmtDate(i.issueDate, lang)}</span><div className="mute small">{t('dueDate')}</div><span className="num">{fmtDate(i.dueDate, lang)}</span></div></div>
        {edit ? <form className="stack no-print" onSubmit={save}>
          <table><thead><tr><th>{t('descriptionLbl')}</th><th>{t('qtyLbl')}</th><th>{t('unitPriceLbl')}</th><th className="num">{t('amountLbl')}</th><th /></tr></thead><tbody>{edit.lines.map((l, n) => (
            <tr key={n}><td><input value={l.description} onChange={(e) => setLine(n, { description: e.target.value })} required maxLength={300} /></td>
              <td><input type="number" step="0.001" min="0.001" dir="ltr" value={qty(l.quantityMilli)} onChange={(e) => setLine(n, { quantityMilli: Math.round(Number(e.target.value) * 1000) })} required style={{ width: 90 }} /></td>
              <td><input type="number" step="0.01" min="0" dir="ltr" value={(l.unitMinor / 100).toString()} onChange={(e) => setLine(n, { unitMinor: Math.round(Number(e.target.value) * 100) })} required style={{ width: 120 }} /></td>
              <td className="money">{money(lineAmount(l), i.currency, lang)}</td><td>{edit.lines.length > 1 && <button type="button" className="btn sm danger" onClick={() => setEdit({ ...edit, lines: edit.lines.filter((_, k) => k !== n) })}>×</button>}</td></tr>))}</tbody></table>
          <div><button type="button" className="btn sm" onClick={() => setEdit({ ...edit, lines: [...edit.lines, { description: '', quantityMilli: 1000, unitMinor: 0 }] })}>{t('addLine')}</button></div>
          <div className="grid2"><Field label={t('dueDate')}><input type="date" value={edit.dueDate} onChange={(e) => setEdit({ ...edit, dueDate: e.target.value })} /></Field>
            <Field label={`${t('taxLbl')} %`}><input type="number" step="0.01" min="0" max="100" dir="ltr" value={edit.taxPct} onChange={(e) => setEdit({ ...edit, taxPct: e.target.value })} /></Field></div>
          <Field label={t('memoLbl')}><textarea rows={2} value={edit.memo} onChange={(e) => setEdit({ ...edit, memo: e.target.value })} maxLength={1000} /></Field>
          <div className="mute small">{t('subtotalLbl')}: <b className="money">{money(preview!.sub, i.currency, lang)}</b></div>
          <div className="row"><button className="btn primary" disabled={a.busy}>{t('saveDraft')}</button><button type="button" className="btn" onClick={() => setEdit(null)}>{t('cancel')}</button></div></form>
        : <table><thead><tr><th>{t('descriptionLbl')}</th><th className="num">{t('qtyLbl')}</th><th className="num">{t('unitPriceLbl')}</th><th className="num">{t('amountLbl')}</th></tr></thead><tbody>{lines.map((l: any) => (
            <tr key={l.position}><td>{l.description}</td><td className="num">{qty(l.quantityMilli)}</td><td className="money">{money(l.unitMinor, i.currency, lang)}</td><td className="money">{money(l.amountMinor, i.currency, lang)}</td></tr>))}</tbody></table>}
        <div className="totals"><div><span>{t('subtotalLbl')}</span><b className="money">{money(i.subtotalMinor, i.currency, lang)}</b></div>
          <div><span>{t('taxLbl')} ({i.taxBp / 100}%)</span><b className="money">{money(i.taxMinor, i.currency, lang)}</b></div>
          <div className="grand"><span>{t('total')}</span><b className="money">{money(i.totalMinor, i.currency, lang)}</b></div>
          {i.paidMinor > 0 && <div><span>{t('paidLbl')}</span><b className="money">{money(i.paidMinor, i.currency, lang)}</b></div>}
          {i.status === 'ISSUED' && <div><span>{t('balanceDue')}</span><b className="money">{money(i.outstandingMinor, i.currency, lang)}</b></div>}</div>
        {i.memo && <div className="mute" style={{ whiteSpace: 'pre-wrap' }}>{i.memo}</div>}
        {(payments.length > 0 || creditNotes.length > 0) && <div className="no-print"><h3>{t('paymentsLbl')}</h3><table><tbody>{payments.map((p: any) => <tr key={p.id}><td className="num">{fmtDate(p.paidOn, lang)}</td><td>{p.method}</td><td className="mute">{p.reference}</td><td className="money">{money(p.amountMinor, i.currency, lang)}</td></tr>)}
          {creditNotes.map((c: any) => <tr key={c.id}><td className="num">{c.number}</td><td>{t('creditNoteTitle')}</td><td /><td className="money">−{money(c.totalMinor, i.currency, lang)}</td></tr>)}</tbody></table></div>}
      </div>
    </>
  );
}
