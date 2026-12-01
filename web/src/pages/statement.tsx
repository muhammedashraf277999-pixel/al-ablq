// Client statement: invoices, payments and what is still owed. "Print" gives a clean A4 page the browser can save as PDF.
import { Link, useParams } from 'react-router-dom';
import { get } from '../api';
import { useBrand } from '../brand';
import { useI18n } from '../i18n';
import { Skeleton, fmtDate, money, useLoad } from '../ui';

const X = {
  ar: { title: 'كشف حساب عميل', client: 'العميل', taxId: 'الرقم الضريبي', asOf: 'حتى تاريخ', number: 'الرقم', issued: 'الإصدار', due: 'الاستحقاق', total: 'الإجمالي', paid: 'المدفوع', open: 'المتبقي', payments: 'الدفعات المستلمة', date: 'التاريخ', method: 'الطريقة', ref: 'المرجع', invoice: 'الفاتورة', balance: 'الرصيد المستحق', print: 'طباعة / حفظ PDF', back: 'رجوع', none: 'لا توجد فواتير لهذا العميل', credit: 'إشعار دائن' },
  en: { title: 'Client statement', client: 'Client', taxId: 'Tax ID', asOf: 'As of', number: 'Number', issued: 'Issued', due: 'Due', total: 'Total', paid: 'Paid', open: 'Open', payments: 'Payments received', date: 'Date', method: 'Method', ref: 'Reference', invoice: 'Invoice', balance: 'Balance due', print: 'Print / save PDF', back: 'Back', none: 'No invoices for this client', credit: 'Credit note' },
} as const;

export function StatementPage() {
  const { clientId } = useParams(); const { lang } = useI18n(); const x = X[lang]; const { profile } = useBrand();
  const d = useLoad(() => get(`/billing/statement?clientId=${clientId}`), [clientId]);
  if (d.loading) return <Skeleton rows={5} />; if (!d.data) return <div className="banner bad">{x.none}</div>;
  const s = d.data; const cur = Object.keys(s.totals);
  return <><div className="row no-print"><Link className="btn sm" to="/finance">{x.back}</Link><span style={{ flex: 1 }} /><button className="btn primary" onClick={() => window.print()}>🖨 {x.print}</button></div>
    <div className="card stack print-area statement">
      <div className="row" style={{ alignItems: 'center' }}>{profile?.hasLogo && <img alt="" src={`/api/brand/logo?v=${profile.logoVersion}`} style={{ height: 48 }} />}<div style={{ flex: 1 }}><h2 style={{ margin: 0 }}>{profile?.displayName ?? ''}</h2><div className="mute small">{x.title}</div></div><div className="small mute">{x.asOf}: {fmtDate(s.asOf, lang)}</div></div>
      <div><b>{x.client}:</b> {s.client.name}{s.client.taxId ? <span className="mute"> · {x.taxId}: <span dir="ltr">{s.client.taxId}</span></span> : null}</div>
      {s.invoices.length === 0 ? <div className="mute">{x.none}</div> : <table><thead><tr><th>{x.number}</th><th>{x.issued}</th><th>{x.due}</th><th className="num">{x.total}</th><th className="num">{x.paid}</th><th className="num">{x.open}</th></tr></thead>
        <tbody>{s.invoices.map((i: any) => <tr key={i.id}><td><b>{i.number}</b>{i.kind === 'CREDIT_NOTE' ? <span className="mute small"> ({x.credit})</span> : null}</td><td className="num">{fmtDate(i.issued, lang)}</td><td className="num">{i.due ? fmtDate(i.due, lang) : '—'}</td><td className="money">{money(i.totalMinor, i.currency, lang)}</td><td className="money">{money(i.paidMinor, i.currency, lang)}</td><td className="money"><b>{money(i.openMinor, i.currency, lang)}</b></td></tr>)}</tbody></table>}
      {cur.map((c) => <div key={c} className="row" style={{ justifyContent: 'flex-end', gap: 16 }}><span className="mute">{x.balance} ({c})</span><b className="money" style={{ fontSize: 20 }}>{money(s.totals[c].open, c, lang)}</b></div>)}
      {s.payments.length > 0 && <><h3>{x.payments}</h3><table><thead><tr><th>{x.date}</th><th>{x.invoice}</th><th>{x.method}</th><th>{x.ref}</th><th className="num">{x.paid}</th></tr></thead>
        <tbody>{s.payments.map((p: any, k: number) => <tr key={k}><td className="num">{fmtDate(p.paidOn, lang)}</td><td>{p.invoice}</td><td>{p.method}</td><td dir="ltr">{p.reference ?? ''}</td><td className="money">{money(p.amountMinor, p.currency, lang)}</td></tr>)}</tbody></table></>}
    </div></>;
}
