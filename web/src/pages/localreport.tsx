import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { loadChanges } from '../sync';
import { Badge, Skeleton, fmtDate, money, useLoad } from '../ui';

/** Live report computed on this device from the cached company data plus operations still waiting to sync, so it works with no server and updates as you type.
 *  It is a working view, not an accounting record: official invoice numbers and totals come from the server when it is reachable. */
export function LocalReportPage() {
  const { t, lang } = useI18n(); const d = useLoad(() => loadChanges(), []);
  const today = new Date().toISOString().slice(0, 10); const [from, setFrom] = useState(today.slice(0, 8) + '01'); const [to, setTo] = useState(today);
  const rows = useMemo(() => {
    if (!d.data) return null; const ch = d.data; const live = <T extends { deletedAt?: any }>(a: T[]) => a.filter((x) => !x.deletedAt);
    const clients = new Map(live(ch.clients).map((c: any) => [c.id, c.name as string]));
    return live(ch.projects).map((p: any) => {
      const mins = live(ch.timeEntries).filter((e: any) => e.projectId === p.id && e.workDate >= from && e.workDate <= to && e.status !== 'REJECTED').reduce((s: number, e: any) => s + e.minutes, 0);
      const approvedMins = live(ch.timeEntries).filter((e: any) => e.projectId === p.id && e.workDate >= from && e.workDate <= to && e.status === 'APPROVED').reduce((s: number, e: any) => s + e.minutes, 0);
      const exp = live(ch.expenses).filter((e: any) => e.projectId === p.id && e.status === 'APPROVED').reduce((s: number, e: any) => s + Number(e.amountMinor), 0);
      const pending = live(ch.expenses).filter((e: any) => e.projectId === p.id && e.status !== 'APPROVED' && e.status !== 'REJECTED').reduce((s: number, e: any) => s + Number(e.amountMinor), 0);
      return { id: p.id, name: p.name as string, client: clients.get(p.clientId) ?? '', currency: p.currency as string, budget: Number(p.budgetMinor ?? 0), mins, approvedMins, exp, pending };
    }).filter((r) => r.mins > 0 || r.exp > 0 || r.pending > 0);
  }, [d.data, from, to]);
  if (d.loading) return <><h1>{t('localReportNav')}</h1><Skeleton rows={4} /></>;
  if (!rows) return <div className="banner bad">{t('genericError')}</div>;
  const hrs = (m: number) => (m / 60).toFixed(1);
  const key = 'localReport-' + from + to;
  return <>
    <div className="row no-print"><h1 style={{ flex: 1 }}>{t('localReportNav')}</h1><button className="btn sm primary" onClick={() => window.print()}>{t('print')}</button></div>
    <div className="banner warn no-print" role="note">{d.data?.stale ? t('localReportOffline') : t('localReportNote')}</div>
    <div className="card stack print-area" data-testid={key}>
      <div className="row no-print"><label>{t('fromLbl')} <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label><label>{t('toLbl')} <input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label></div>
      <div className="mute small">{fmtDate(from, lang)} – {fmtDate(to, lang)} <Badge tone="warn">{t('draftNote')}</Badge></div>
      {rows.length === 0 ? <div className="mute">{t('noData')}</div> : <table><thead><tr><th>{t('projects')}</th><th>{t('clientLbl')}</th><th className="num">{t('hoursLbl')}</th><th className="num">{t('approvedHoursLbl')}</th><th className="num">{t('expensesApproved')}</th><th className="num">{t('expensesPendingLbl')}</th><th className="num">{t('budgetLbl')}</th><th className="num">%</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}><td>{r.name}</td><td>{r.client}</td><td className="num">{hrs(r.mins)}</td><td className="num">{hrs(r.approvedMins)}</td><td className="money">{money(r.exp, r.currency, lang)}</td><td className="money">{money(r.pending, r.currency, lang)}</td><td className="money">{money(r.budget, r.currency, lang)}</td><td className="num">{r.budget ? Math.round((r.exp / r.budget) * 100) + '%' : '—'}</td></tr>)}</tbody></table>}
    </div>
  </>;
}
