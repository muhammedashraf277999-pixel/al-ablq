// Finance overview: pick any period, see it against the previous one, who owes you (ageing) and what the next 13 weeks look like.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { get } from '../api';
import { useI18n } from '../i18n';
import { CountUp, Skeleton, compactMoney, money, useLoad } from '../ui';

const X = {
  ar: { period: 'الفترة', thisMonth: 'هذا الشهر', lastMonth: 'الشهر الماضي', quarter: 'هذا الربع', year: 'هذه السنة', last12: 'آخر 12 شهراً', custom: 'مخصص', from: 'من', to: 'إلى', vsPrev: 'مقارنة بالفترة السابقة',
    revenue: 'إيراد الفواتير', otherIncome: 'إيرادات أخرى', expenses: 'المصروفات', profit: 'صافي الربح', margin: 'هامش الربح', collected: 'المحصّل', new: 'جديد', empty: 'لا توجد بيانات في هذه الفترة', hint: 'الإيراد من الفواتير الصادرة (بدون ضريبة القيمة المضافة). المصروفات المعتمدة + المصروفات العامة + الرواتب المعتمدة.',
    trend: 'الاتجاه الشهري', income: 'دخل', byCat: 'أكبر بنود المصروفات', byProject: 'ربحية المشاريع', cost: 'تكلفة', receivables: 'المستحقات عند العملاء', statement: 'كشف حساب العميل', notDue: 'غير مستحقة بعد', d1_30: '1–30 يوم', d31_60: '31–60 يوم', d61_90: '61–90 يوم', d90p: 'أكثر من 90 يوماً',
    totalOpen: 'إجمالي المستحق', overdue: 'فواتير متأخرة', daysLate: 'يوم تأخير', topClients: 'أكثر العملاء مديونية', nothingOwed: 'لا توجد مبالغ مستحقة. ممتاز!', forecast: 'توقع الحركة النقدية: 13 أسبوعاً',
    forecastHint: 'تقدير للتحصيلات (فواتير مستحقة + دفعات العقود) والمدفوعات (اشتراكات متكررة + الرواتب). لا يعرف النظام رصيد حسابك البنكي، فهذا حركة وليس رصيداً. إذا سجّلت عقداً كجدول دفعات وكفاتورة معاً فقد يُحتسب مرتين.',
    inflow: 'متوقع قبضه', outflow: 'متوقع دفعه', net: 'صافي الحركة', lowest: 'أدنى نقطة تراكمية', week: 'أسبوع', payrollHidden: 'الرواتب غير ظاهرة لك.', print: 'طباعة', exportCsv: 'تصدير القيود CSV', openInvoice: 'فتح' },
  en: { period: 'Period', thisMonth: 'This month', lastMonth: 'Last month', quarter: 'This quarter', year: 'This year', last12: 'Last 12 months', custom: 'Custom', from: 'From', to: 'To', vsPrev: 'vs previous period',
    revenue: 'Invoiced revenue', otherIncome: 'Other income', expenses: 'Expenses', profit: 'Net profit', margin: 'Profit margin', collected: 'Collected', new: 'new', empty: 'No data in this period', hint: 'Revenue is from issued invoices (excl. VAT). Expenses are approved project expenses + general expenses + approved payroll.',
    trend: 'Monthly trend', income: 'Income', byCat: 'Largest expense categories', byProject: 'Project profitability', cost: 'Cost', receivables: 'Receivables', statement: 'Client statement', notDue: 'Not due yet', d1_30: '1–30 days', d31_60: '31–60 days', d61_90: '61–90 days', d90p: '90+ days',
    totalOpen: 'Total outstanding', overdue: 'Overdue invoices', daysLate: 'days late', topClients: 'Largest balances', nothingOwed: 'Nothing is owed to you. Excellent!', forecast: 'Cash movement forecast: 13 weeks',
    forecastHint: 'Estimate of money in (due invoices + contract instalments) and out (recurring costs + payroll). The system does not know your bank balance, so this shows movement, not balance. A contract tracked as both an instalment schedule and an invoice may be counted twice.',
    inflow: 'Expected in', outflow: 'Expected out', net: 'Net movement', lowest: 'Lowest cumulative point', week: 'Week', payrollHidden: 'Payroll is not shown to you.', print: 'Print', exportCsv: 'Export entries CSV', openInvoice: 'Open' },
} as const;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));
function preset(k: string): [string, string] {
  const n = new Date(); const y = n.getUTCFullYear(), m = n.getUTCMonth();
  if (k === 'thisMonth') return [iso(utc(y, m, 1)), iso(utc(y, m + 1, 0))]; if (k === 'lastMonth') return [iso(utc(y, m - 1, 1)), iso(utc(y, m, 0))];
  if (k === 'quarter') { const q = Math.floor(m / 3) * 3; return [iso(utc(y, q, 1)), iso(utc(y, q + 3, 0))]; } if (k === 'year') return [iso(utc(y, 0, 1)), iso(utc(y, 11, 31))];
  return [iso(utc(y, m - 11, 1)), iso(utc(y, m + 1, 0))];
}
const mon = (ym: string, lang: string) => new Date(ym + '-01T00:00:00Z').toLocaleString(lang === 'ar' ? 'ar-EG-u-nu-latn' : 'en', { month: 'short', timeZone: 'UTC' });

function Delta({ cur, prev, good, x }: { cur: number; prev: number; good: 'up' | 'down'; x: any }) {
  if (prev === 0 && cur === 0) return null; if (prev === 0) return <span className="delta">{x.new}</span>;
  const p = Math.round(((cur - prev) / Math.abs(prev)) * 100); const up = p >= 0; const ok = (good === 'up') === up;
  return <span className="delta" style={{ color: p === 0 ? 'var(--mute)' : ok ? 'var(--ok)' : 'var(--bad)' }} title={x.vsPrev}>{up ? '▲' : '▼'} {Math.abs(p)}%</span>;
}

function Trend({ months, cur, lang, x }: { months: any[]; cur: string; lang: string; x: any }) {
  const max = Math.max(1, ...months.flatMap((m) => [m.revenue + m.otherIncome, m.expenses])); const W = 720, H = 170, g = W / Math.max(6, months.length), bw = Math.min(26, g / 2.6), off = (W - g * months.length) / 2;
  return <svg viewBox={`0 0 ${W} ${H + 24}`} role="img" aria-label={x.trend} style={{ width: '100%', height: 'auto' }}>{[0, .5, 1].map((f) => <line key={f} x1="0" x2={W} y1={H - f * H} y2={H - f * H} stroke="var(--line)" strokeDasharray="3 4" />)}
    {months.map((m, i) => { const a = ((m.revenue + m.otherIncome) / max) * H, b = (m.expenses / max) * H, cx = off + i * g + g / 2;
      return <g key={m.ym}><title>{`${mon(m.ym, lang)}: ${money(m.revenue + m.otherIncome, cur, lang)} / ${money(m.expenses, cur, lang)} → ${money(m.profit, cur, lang)}`}</title>
        <rect className="bar-grow" x={cx - bw - 1} y={H - a} width={bw} height={Math.max(a, 1)} rx={4} fill="var(--ok)" /><rect className="bar-grow" x={cx + 1} y={H - b} width={bw} height={Math.max(b, 1)} rx={4} fill="var(--bad)" />
        <text x={cx} y={H + 16} textAnchor="middle" fontSize="11" fill="var(--mute)">{mon(m.ym, lang)}</text></g>; })}</svg>;
}

function Forecast({ v, cur, lang, x }: { v: any; cur: string; lang: string; x: any }) {
  const W = 720, H = 150, n = v.cumulative.length; const lo = Math.min(0, ...v.cumulative), hi = Math.max(1, ...v.cumulative); const y = (val: number) => H - ((val - lo) / (hi - lo || 1)) * H; const gw = W / n;
  return <div className="stack"><svg viewBox={`0 0 ${W} ${H + 22}`} role="img" aria-label={x.forecast} style={{ width: '100%', height: 'auto' }}><line x1="0" x2={W} y1={y(0)} y2={y(0)} stroke="var(--mute)" strokeDasharray="4 4" />
    {v.cumulative.map((val: number, i: number) => <g key={i}><title>{`${x.week} ${i + 1}: ${x.inflow} ${money(v.inflow[i], cur, lang)} · ${x.outflow} ${money(v.outflow[i], cur, lang)} · ${money(val, cur, lang)}`}</title>
      <rect className="bar-grow" x={i * gw + 6} y={Math.min(y(val), y(0))} width={gw - 12} height={Math.max(2, Math.abs(y(val) - y(0)))} rx={4} fill={val >= 0 ? 'var(--ok)' : 'var(--bad)'} opacity=".85" /><text x={i * gw + gw / 2} y={H + 15} textAnchor="middle" fontSize="10" fill="var(--mute)">{i + 1}</text></g>)}</svg>
    <div className="row wrap small" style={{ gap: 18 }}><span>{x.inflow}: <b className="money">{money(v.totalIn, cur, lang)}</b></span><span>{x.outflow}: <b className="money">{money(v.totalOut, cur, lang)}</b></span><span>{x.net}: <b className="money" style={{ color: v.totalIn - v.totalOut < 0 ? 'var(--bad)' : 'var(--ok)' }}>{money(v.totalIn - v.totalOut, cur, lang)}</b></span>
      {v.lowestMinor < 0 && <span style={{ color: 'var(--bad)' }}>⚠ {x.lowest}: <b className="money">{money(v.lowestMinor, cur, lang)}</b></span>}</div></div>;
}

export function FinanceOverview() {
  const { lang } = useI18n(); const x = X[lang]; const [pk, setPk] = useState('thisMonth'); const [[from, to], setRange] = useState<[string, string]>(preset('thisMonth'));
  const sm = useLoad(() => get(`/finance/summary?from=${from}&to=${to}`), [from, to]); const rc = useLoad(() => get('/finance/receivables'), []); const fc = useLoad(() => get('/finance/forecast'), []);
  const pick = (k: string) => { setPk(k); if (k !== 'custom') setRange(preset(k)); };
  const currencies = Object.keys({ ...(sm.data?.currencies ?? {}), ...(rc.data?.currencies ?? {}), ...(fc.data?.currencies ?? {}) }); const [cursel, setCur] = useState(''); const c = currencies.includes(cursel) ? cursel : currencies[0];
  return <div className="stack">
    <div className="row wrap" style={{ gap: 10 }}><div className="seg" role="group" aria-label={x.period}>{['thisMonth', 'lastMonth', 'quarter', 'year', 'last12', 'custom'].map((k) => <button key={k} aria-pressed={pk === k} onClick={() => pick(k)}>{(x as any)[k]}</button>)}</div>
      {pk === 'custom' && <><label className="small">{x.from} <input type="date" value={from} max={to} onChange={(e) => setRange([e.target.value, to])} /></label><label className="small">{x.to} <input type="date" value={to} min={from} onChange={(e) => setRange([from, e.target.value])} /></label></>}
      <span style={{ flex: 1 }} />{currencies.length > 1 && <div className="seg">{currencies.map((k) => <button key={k} aria-pressed={c === k} onClick={() => setCur(k)}>{k}</button>)}</div>}<button className="btn sm" onClick={() => window.print()}>🖨 {x.print}</button></div>
    <div className="mute small">{x.hint}</div>
    {sm.loading ? <Skeleton rows={4} /> : !c ? <div className="card mute">{x.empty}</div> : (() => {
      const v = sm.data?.currencies?.[c]; const r = rc.data?.currencies?.[c]; const f = fc.data?.currencies?.[c]; const t = v?.totals; const p = v?.previous; const inc = t ? t.revenue + t.otherIncome : 0; const margin = t && inc > 0 ? Math.round((t.profit / inc) * 100) : null;
      return <>{v && <><div className="grid2 fin-kpis">
        <div className="card kpi" title={money(t.revenue, c, lang)}><span className="l">{x.revenue}</span><span className="v num"><CountUp value={t.revenue} format={(n) => compactMoney(Math.round(n), lang)} /><small>{c}</small></span><span className="s"><Delta cur={t.revenue} prev={p.revenue} good="up" x={x} /> {x.collected}: {compactMoney(t.collected, lang)}</span></div>
        <div className="card kpi" title={money(t.otherIncome, c, lang)}><span className="l">{x.otherIncome}</span><span className="v num"><CountUp value={t.otherIncome} format={(n) => compactMoney(Math.round(n), lang)} /><small>{c}</small></span><span className="s"><Delta cur={t.otherIncome} prev={p.otherIncome} good="up" x={x} /></span></div>
        <div className="card kpi" title={money(t.expenses, c, lang)}><span className="l">{x.expenses}</span><span className="v num"><CountUp value={t.expenses} format={(n) => compactMoney(Math.round(n), lang)} /><small>{c}</small></span><span className="s"><Delta cur={t.expenses} prev={p.expenses} good="down" x={x} /></span></div>
        <div className="card kpi" title={money(t.profit, c, lang)}><span className="l">{x.profit}</span><span className="v num" style={{ color: t.profit < 0 ? 'var(--bad)' : 'var(--ok)' }}><CountUp value={t.profit} format={(n) => compactMoney(Math.round(n), lang)} /><small>{c}</small></span><span className="s"><Delta cur={t.profit} prev={p.profit} good="up" x={x} /> {margin !== null && `${x.margin}: ${margin}%`}</span></div></div>
        {v.months.length > 0 ? <div className="card stack"><h3>{x.trend}</h3><Trend months={v.months} cur={c} lang={lang} x={x} /><div className="row small mute" style={{ gap: 14 }}><span><i className="dot" style={{ background: 'var(--ok)' }} /> {x.income}</span><span><i className="dot" style={{ background: 'var(--bad)' }} /> {x.expenses}</span></div></div> : <div className="card mute">{x.empty}</div>}
        <div className="grid2">{v.byCategory.length > 0 && <div className="card stack"><h3>{x.byCat}</h3>{v.byCategory.map((k: any) => { const pct = t.expenses > 0 ? Math.round((k.amountMinor / t.expenses) * 100) : 0; return <div key={k.category}><div className="row small"><span style={{ flex: 1 }}>{k.category}</span><b className="money">{money(k.amountMinor, c, lang)}</b></div><div className="meter"><i style={{ width: `${Math.min(100, pct)}%` }} /></div></div>; })}</div>}
          {v.projects.length > 0 && <div className="card stack"><h3>{x.byProject}</h3><table><tbody>{v.projects.map((q: any) => { const pr = q.revenueMinor - q.costMinor; const mg = q.revenueMinor > 0 ? Math.round((pr / q.revenueMinor) * 100) : null; return <tr key={q.code}><td><b>{q.code}</b> <span className="mute">{q.name}</span></td><td className="money small">{compactMoney(q.revenueMinor, lang)} / {compactMoney(q.costMinor, lang)}</td><td className="money" style={{ color: pr < 0 ? 'var(--bad)' : 'var(--ok)' }}>{mg !== null ? `${mg}%` : '—'}</td></tr>; })}</tbody></table></div>}</div></>}
        <div className="card stack"><h3>{x.receivables}</h3>{!r || r.totalMinor === 0 ? <div className="mute">{x.nothingOwed}</div> : <>
          <div className="row" style={{ gap: 8, alignItems: 'baseline' }}><span className="mute small">{x.totalOpen}</span><b className="money" style={{ fontSize: 22 }}><CountUp value={r.totalMinor} format={(n) => money(Math.round(n), c, lang)} /></b></div>
          <div className="agebar" role="img" aria-label={x.receivables}>{(['notDue', 'd1_30', 'd31_60', 'd61_90', 'd90p'] as const).map((k) => r.buckets[k] > 0 && <i key={k} className={`age-${k}`} style={{ flex: r.buckets[k] }} title={`${x[k]}: ${money(r.buckets[k], c, lang)}`} />)}</div>
          <div className="row wrap small" style={{ gap: 16 }}>{(['notDue', 'd1_30', 'd31_60', 'd61_90', 'd90p'] as const).map((k) => <span key={k}><i className={`dot age-${k}`} /> {x[k]}: <b className="money">{compactMoney(r.buckets[k], lang)}</b></span>)}</div>
          <div className="grid2">{r.overdue.length > 0 && <div><h4>{x.overdue}</h4><table><tbody>{r.overdue.map((i: any) => <tr key={i.id}><td><Link to={`/billing/${i.id}`}><b>{i.number}</b></Link> <span className="mute small">{i.client}</span></td><td className="small mute">{i.daysLate} {x.daysLate}</td><td className="money">{money(i.openMinor, c, lang)}</td></tr>)}</tbody></table></div>}
            <div><h4>{x.topClients}</h4><table><tbody>{r.clients.map((k: any) => <tr key={k.client}><td><Link to={`/statement/${k.clientId}`} title={x.statement}>{k.client}</Link></td><td className="money">{money(k.openMinor, c, lang)}</td></tr>)}</tbody></table></div></div></>}</div>
        {f && <div className="card stack"><h3>{x.forecast}</h3><Forecast v={f} cur={c} lang={lang} x={x} /><div className="mute small">{x.forecastHint}{fc.data?.payrollHidden ? ' ' + x.payrollHidden : ''}</div></div>}</>;
    })()}</div>;
}
