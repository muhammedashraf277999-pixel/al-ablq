import type React from 'react';
// The home screen: live clock and greeting, my day, and the office numbers each person is allowed to see. Layout and widgets are the user's choice.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, patch } from '../api';
import { useAuth } from '../auth';
import { useBrand } from '../brand';
import { useI18n } from '../i18n';
import { SetupChecklist } from '../saas';
import { useLists } from '../lists';
import { Badge, Skeleton, compactMoney, fmtDate, money, useAction, useLoad } from '../ui';
import { Icon } from '../icons';
import { Progress } from './projects';

const D = {
  ar: { dashboard: 'لوحة التحكم', morning: 'صباح الخير', afternoon: 'مساء الخير', evening: 'مساء النور', newProject: 'مشروع جديد', newClient: 'عميل جديد', newPayment: 'دفعة جديدة', qr: 'رمز QR', customize: 'تخصيص اللوحة', layout: 'التصميم', widgets: 'العناصر المعروضة', clock: 'الساعة', autoLayout: 'اختيار التخطيط تلقائياً حسب صلاحياتي', showSeconds: 'إظهار الثواني', h24: '24 ساعة', h12: '12 ساعة', hijri: 'عرض التاريخ الهجري', done: 'تم',
    collectionRate: 'نسبة التحصيل', collectedLbl: 'المحصّل', contractsTotal: 'إجمالي الدفعات', activeProjects: 'مشاريع قيد التنفيذ', monthRevenue: 'تحصيلات الشهر الحالي', vsPrev: 'مقارنة بالشهر السابق', receivable: 'مستحقات قيد التحصيل', overdue: 'دفعات متأخرة', utilization: 'معدل إشغال الفريق', members: 'عضو', myHours: 'ساعاتي هذا الأسبوع', myTasks: 'مهامي المفتوحة', pendingApprovals: 'بانتظار اعتمادك', attendance: 'الحضور',
    alertOverdue: 'تنبيه: دفعات متأخرة', alertSoon: 'دفعات تُستحق خلال 7 أيام', viewAll: 'عرض الكل', tasks: 'مهامي', noTasks: 'لا مهام مفتوحة. يوم هادئ!', overdueTag: 'متأخرة', week: 'ساعاتي آخر 7 أيام', revenue: 'التحصيلات والمصروفات', last6: 'آخر 6 أشهر', income: 'التحصيلات', expenses: 'المصروفات', portfolio: 'توزيع المحفظة حسب التخصص', portfolioSub: 'قيمة العقود للمشاريع الجارية', upcoming: 'الاستحقاقات القادمة', empty: 'لا بيانات بعد', clockedIn: 'حاضر منذ', notIn: 'لم تسجّل حضورك', goAttendance: 'الحضور والانصراف', open: 'فتح',
    daysAgo: 'قبل {n} يوم', inDays: 'خلال {n} يوم', today: 'اليوم', other: 'أخرى', lExec: 'تنفيذي', lExecD: 'الأرقام المالية أولاً: التحصيل والمستحقات والرسوم', lMan: 'مدير', lManD: 'الاعتمادات والمشاريع والفريق', lPers: 'شخصي', lPersD: 'يومي: مهامي وساعاتي والحضور', lComp: 'مضغوط', lCompD: 'قوائم مختصرة في عمود واحد',
    cardStyle: 'شكل البطاقات', glassCards: 'بطاقات زجاجية شفافة', clockStyle: 'نوع الساعة', cs_digital: 'رقمية', cs_analog: 'عقارب', cs_ring: 'حلقة', cs_minimal: 'مبسّطة', w_today: 'ملخص اليوم', todaySummary: 'ملخص اليوم', tTasks: 'مهام اليوم', tHours: 'ساعاتي اليوم', tPay: 'دفعات مستحقة اليوم', tApprovals: 'بانتظار اعتمادك', tAttendance: 'الحضور', w_kpis: 'بطاقات الأرقام', w_alerts: 'تنبيهات الدفعات', w_tasks: 'مهامي', w_week: 'ساعاتي', w_revenue: 'مخطط التحصيلات والمصروفات', w_portfolio: 'توزيع المحفظة', w_upcoming: 'الاستحقاقات القادمة', w_attendance: 'الحضور' },
  en: { dashboard: 'Dashboard', morning: 'Good morning', afternoon: 'Good afternoon', evening: 'Good evening', newProject: 'New project', newClient: 'New client', newPayment: 'New payment', qr: 'QR code', customize: 'Customize', layout: 'Layout', widgets: 'Widgets', clock: 'Clock', autoLayout: 'Pick the layout automatically from my role', showSeconds: 'Show seconds', h24: '24-hour', h12: '12-hour', hijri: 'Show Hijri date', done: 'Done',
    collectionRate: 'Collection rate', collectedLbl: 'Collected', contractsTotal: 'Total scheduled', activeProjects: 'Active projects', monthRevenue: 'Collected this month', vsPrev: 'vs previous month', receivable: 'Receivables', overdue: 'Overdue payments', utilization: 'Team utilization', members: 'members', myHours: 'My hours this week', myTasks: 'My open tasks', pendingApprovals: 'Awaiting your approval', attendance: 'Attendance',
    alertOverdue: 'Alert: overdue payments', alertSoon: 'Due within 7 days', viewAll: 'View all', tasks: 'My tasks', noTasks: 'No open tasks. A calm day!', overdueTag: 'Overdue', week: 'My hours, last 7 days', revenue: 'Collections and expenses', last6: 'Last 6 months', income: 'Collections', expenses: 'Expenses', portfolio: 'Portfolio by specialty', portfolioSub: 'Contract value of running projects', upcoming: 'Upcoming dues', empty: 'No data yet', clockedIn: 'Clocked in since', notIn: 'You have not clocked in', goAttendance: 'Attendance', open: 'Open',
    daysAgo: '{n} days ago', inDays: 'in {n} days', today: 'Today', other: 'Other', lExec: 'Executive', lExecD: 'Money first: collections, receivables, charts', lMan: 'Manager', lManD: 'Approvals, projects and team', lPers: 'Personal', lPersD: 'My day: tasks, hours, attendance', lComp: 'Compact', lCompD: 'Short lists in one column',
    cardStyle: 'Card style', glassCards: 'Frosted glass cards', clockStyle: 'Clock type', cs_digital: 'Digital', cs_analog: 'Analog', cs_ring: 'Ring', cs_minimal: 'Minimal', w_today: 'Today summary', todaySummary: 'Today at a glance', tTasks: 'Tasks due today', tHours: 'My hours today', tPay: 'Payments due today', tApprovals: 'Waiting for your approval', tAttendance: 'Attendance', w_kpis: 'Number cards', w_alerts: 'Payment alerts', w_tasks: 'My tasks', w_week: 'My hours', w_revenue: 'Collections vs expenses chart', w_portfolio: 'Portfolio', w_upcoming: 'Upcoming dues', w_attendance: 'Attendance' },
};
type Layout = 'executive' | 'manager' | 'personal' | 'compact';
const ORDER: Record<Layout, string[]> = {
  executive: ['today', 'kpis', 'alerts', 'revenue', 'portfolio', 'upcoming', 'tasks', 'week', 'attendance'],
  manager: ['today', 'kpis', 'tasks', 'portfolio', 'upcoming', 'alerts', 'week', 'revenue', 'attendance'],
  personal: ['today', 'tasks', 'week', 'attendance', 'kpis', 'upcoming'],
  compact: ['today', 'kpis', 'tasks', 'alerts', 'upcoming'],
};
const WIDE = new Set(['today', 'kpis', 'alerts', 'upcoming']);
export type ClockStyle = 'digital' | 'analog' | 'ring' | 'minimal';
export interface Pref { layout?: Layout; hidden: string[]; h12: boolean; hijri: boolean; seconds: boolean; glass: boolean; clock: ClockStyle }
const KEY = 'folio.dash';
const DEF: Pref = { hidden: [], h12: false, hijri: false, seconds: true, glass: true, clock: 'digital' };
const readPref = (): Pref => { try { return { ...DEF, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return DEF; } };
/** Dashboard + clock preferences live in this browser (per device). The dashboard sheet and Settings edit the same values. */
export function useDashPref() {
  const [pref, setPrefState] = useState<Pref>(readPref);
  const setPref = (p: Partial<Pref>) => setPrefState((o) => { const n = { ...o, ...p }; try { localStorage.setItem(KEY, JSON.stringify(n)); } catch { /* private mode */ } return n; });
  return [pref, setPref] as const;
}

function useNow() { const [n, setN] = useState(() => new Date()); useEffect(() => { const id = setInterval(() => setN(new Date()), 1000); return () => clearInterval(id); }, []); return n; }
const loc = (lang: string) => (lang === 'ar' ? (document.documentElement.dataset.digits === 'arabic' ? 'ar-EG-u-nu-arab' : 'ar-EG-u-nu-latn') : 'en-GB');

function Clock({ pref, lang }: { pref: Pref; lang: string }) {
  const now = useNow(); const time = now.toLocaleTimeString(loc(lang), { hour: '2-digit', minute: '2-digit', ...(pref.seconds ? { second: '2-digit' as const } : {}), hour12: pref.h12 });
  const date = now.toLocaleDateString(loc(lang), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const hijri = pref.hijri ? now.toLocaleDateString(lang === 'ar' ? 'ar-SA-u-ca-islamic-umalqura-nu-latn' : 'en-u-ca-islamic-umalqura', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
  const dates = <><div className="clock-date">{date}</div>{hijri && <div className="clock-date" style={{ opacity: .8 }}>{hijri}</div>}</>;
  const sec = now.getSeconds(), min = now.getMinutes() + sec / 60, hr = (now.getHours() % 12) + min / 60;
  if (pref.clock === 'analog') { const hand = (deg: number, len: number, w: number, c = 'currentColor') => <line x1="60" y1="60" x2="60" y2={60 - len} stroke={c} strokeWidth={w} strokeLinecap="round" transform={`rotate(${deg} 60 60)`} />;
    return <div className="clock clock-analog" role="timer" aria-label={time} data-testid="clock"><svg viewBox="0 0 120 120" width="150" height="150" aria-hidden="true"><circle cx="60" cy="60" r="56" fill="none" stroke="currentColor" strokeOpacity=".35" strokeWidth="2" />
      {Array.from({ length: 12 }, (_, i) => <line key={i} x1="60" y1="8" x2="60" y2={i % 3 === 0 ? 16 : 12} stroke="currentColor" strokeOpacity=".7" strokeWidth={i % 3 === 0 ? 2.5 : 1.5} transform={`rotate(${i * 30} 60 60)`} />)}
      {hand(hr * 30, 30, 4)}{hand(min * 6, 44, 3)}{pref.seconds && hand(sec * 6, 50, 1.5, 'var(--accent)')}<circle cx="60" cy="60" r="3.5" fill="var(--accent)" /></svg>{dates}</div>; }
  if (pref.clock === 'ring') { const R = 64, C = 2 * Math.PI * R;
    return <div className="clock clock-ring" role="timer" aria-label={time} data-testid="clock"><div className="ringwrap"><svg viewBox="0 0 150 150" width="190" height="190" aria-hidden="true"><circle cx="75" cy="75" r={R} fill="none" stroke="currentColor" strokeOpacity=".2" strokeWidth="7" />
      <circle cx="75" cy="75" r={R} fill="none" stroke="var(--accent)" strokeWidth="7" strokeLinecap="round" strokeDasharray={`${(sec / 60) * C} ${C}`} transform="rotate(-90 75 75)" /></svg><div className="clock-time num">{time}</div></div>{dates}</div>; }
  if (pref.clock === 'minimal') return <div className="clock clock-minimal" role="timer" aria-label={time} data-testid="clock"><span className="num">{time}</span> <span className="clock-date">· {date}</span></div>;
  return <div className="clock" role="timer" aria-label={time} data-testid="clock"><div className="clock-time num">{time}</div>{dates}</div>;
}
function Spark({ values }: { values: number[] }) {
  const max = Math.max(1, ...values); const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * 100},${28 - (v / max) * 24}`).join(' ');
  return <svg viewBox="0 0 100 30" preserveAspectRatio="none" width="100%" height="30" aria-hidden="true"><polyline points={pts} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" /></svg>;
}
function Donut({ parts, total, label, lang }: { parts: { name: string; value: number }[]; total: string; label: string; lang: string }) {
  const sum = parts.reduce((s, p) => s + p.value, 0) || 1; const R = 54, C = 2 * Math.PI * R; let off = 0; const colors = ['var(--accent)', 'var(--info)', 'var(--ok)', 'var(--warn)', 'var(--bad)', 'var(--mute)'];
  return <div className="row" style={{ gap: 20, alignItems: 'center', flexWrap: 'wrap' }}><svg viewBox="0 0 140 140" width={150} height={150} role="img" aria-label={label}><circle cx="70" cy="70" r={R} fill="none" stroke="var(--bg3)" strokeWidth="18" />
    {parts.map((p, i) => { const len = (p.value / sum) * C; const el = <circle key={i} cx="70" cy="70" r={R} fill="none" stroke={colors[i % colors.length]} strokeWidth="18" strokeDasharray={`${len} ${C - len}`} strokeDashoffset={-off} transform="rotate(-90 70 70)"><title>{`${p.name}: ${Math.round((p.value / sum) * 100)}%`}</title></circle>; off += len; return el; })}
    <text x="70" y="66" textAnchor="middle" fontSize="11" fill="var(--mute)">{label}</text><text x="70" y="84" textAnchor="middle" fontSize="15" fontWeight="600" fill="var(--text)">{total}</text></svg>
    <ul className="legend">{parts.map((p, i) => <li key={i}><i style={{ background: colors[i % colors.length] }} />{p.name} <b className="num">{Math.round((p.value / sum) * 100)}%</b></li>)}</ul></div>;
}
function Bars({ series, lang, x, showExp }: { series: any[]; lang: string; x: any; showExp: boolean }) {
  const max = Math.max(1, ...series.flatMap((s) => [s.revenueMinor, s.expensesMinor ?? 0])); const W = 600, H = 170, g = W / series.length;
  return <svg viewBox={`0 0 ${W} ${H + 22}`} width="100%" role="img" aria-label={x.revenue}>{[0, 0.5, 1].map((f) => <line key={f} x1="0" x2={W} y1={H - f * H} y2={H - f * H} stroke="var(--line)" strokeDasharray="3 4" />)}
    {series.map((s, i) => { const cx = i * g + g / 2, h1 = (s.revenueMinor / max) * H, h2 = ((s.expensesMinor ?? 0) / max) * H; return <g key={s.month}><title>{`${s.month}: ${compactMoney(s.revenueMinor, lang)}${showExp ? ` / ${compactMoney(s.expensesMinor ?? 0, lang)}` : ''}`}</title>
      <rect x={cx - (showExp ? 22 : 12)} y={H - h1} width={22} height={Math.max(h1, 1)} rx={4} fill="var(--accent)" />{showExp && <rect x={cx + 2} y={H - h2} width={22} height={Math.max(h2, 1)} rx={4} fill="var(--warn)" />}
      <text x={cx} y={H + 16} textAnchor="middle" fontSize="11" fill="var(--mute)">{new Date(s.month + '-01T00:00:00Z').toLocaleString(loc(lang), { month: 'short', timeZone: 'UTC' })}</text></g>; })}</svg>;
}

/** Layout, visible widgets and clock options. Used by the dashboard's side sheet and by Settings. */
export function DashOptions({ pref, setPref, layout }: { pref: Pref; setPref: (p: Partial<Pref>) => void; layout?: Layout }) {
  const { lang } = useI18n(); const x = D[lang]; const cur: Layout = layout ?? pref.layout ?? 'executive';
  const LAYOUTS: [Layout, string, string][] = [['executive', x.lExec, x.lExecD], ['manager', x.lMan, x.lManD], ['personal', x.lPers, x.lPersD], ['compact', x.lComp, x.lCompD]];
  const sw = (on: boolean, label: string, flip: () => void) => <button role="switch" aria-checked={on} className="setrow" onClick={flip}><span>{label}</span><i className="sw" /></button>;
  return <>
    <section><h4>{x.layout}</h4><div className="layoutpick">{LAYOUTS.map(([k, n, desc]) => <button key={k} aria-pressed={pref.layout === k} onClick={() => setPref({ layout: k, hidden: [] })}><b>{n}</b><small>{desc}</small></button>)}</div>
      <div className="setlist"><button role="switch" aria-checked={pref.layout === undefined} className="setrow" onClick={() => setPref({ layout: pref.layout === undefined ? cur : undefined, hidden: [] })}><span>{x.autoLayout}</span><i className="sw" /></button></div></section>
    <section><h4>{x.widgets}</h4><div className="setlist">{ORDER[cur].map((k) => sw(!pref.hidden.includes(k), (x as any)['w_' + k], () => setPref({ hidden: pref.hidden.includes(k) ? pref.hidden.filter((h) => h !== k) : [...pref.hidden, k] })))}</div></section>
    <section><h4>{x.cardStyle}</h4><div className="setlist">{sw(pref.glass, x.glassCards, () => setPref({ glass: !pref.glass }))}</div></section>
    <section><h4>{x.clockStyle}</h4><div className="seg">{(['digital', 'analog', 'ring', 'minimal'] as ClockStyle[]).map((k) => <button key={k} aria-pressed={pref.clock === k} onClick={() => setPref({ clock: k })}>{(x as any)['cs_' + k]}</button>)}</div></section>
    <section><h4>{x.clock}</h4><div className="seg"><button aria-pressed={!pref.h12} onClick={() => setPref({ h12: false })}>{x.h24}</button><button aria-pressed={pref.h12} onClick={() => setPref({ h12: true })}>{x.h12}</button></div>
      <div className="setlist">{sw(pref.seconds, x.showSeconds, () => setPref({ seconds: !pref.seconds }))}{sw(pref.hijri, x.hijri, () => setPref({ hijri: !pref.hijri }))}</div></section></>;
}

export function Dashboard() {
  const { lang } = useI18n(); const x = D[lang]; const { me, can } = useAuth(); const { profile } = useBrand(); const L = useLists(); const a = useAction();
  const d = useLoad(() => get('/dashboard'), []); const [pref, setPref] = useDashPref(); const [panel, setPanel] = useState(false);
  useEffect(() => { const id = setInterval(() => d.reload(), 120_000); return () => clearInterval(id); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const data = d.data; const hour = new Date().getHours(); const greet = hour >= 5 && hour < 12 ? x.morning : hour >= 12 && hour < 18 ? x.afternoon : x.evening;
  const layout: Layout = pref.layout ?? (data?.payments ? 'executive' : (data?.approvals ?? 0) > 0 ? 'manager' : 'personal');
  const primary = useMemo(() => { const c = data?.payments?.currencies ?? {}; return Object.keys(c).sort((p, q) => c[q].contract - c[p].contract)[0] as string | undefined; }, [data]);
  if (d.loading || !me) return <><h1>{x.dashboard}</h1><Skeleton rows={5} /></>;
  if (!data) return <div className="banner bad">!</div>;
  const cur = primary ? data.payments.currencies[primary] : null; const rate = cur && cur.contract > 0 ? Math.round((cur.collected / cur.contract) * 100) : 0;
  const rel = (m: any) => (m.daysToDue < 0 ? x.daysAgo.replace('{n}', String(-m.daysToDue)) : m.daysToDue === 0 ? x.today : x.inDays.replace('{n}', String(m.daysToDue)));
  const trend = cur && cur.month.previous > 0 ? Math.round(((cur.month.collected - cur.month.previous) / cur.month.previous) * 100) : null;
  const totalMin = data.week.reduce((s: number, w: any) => s + w.minutes, 0); const maxDay = Math.max(60, ...data.week.map((w: any) => w.minutes));
  const widgets: Record<string, React.ReactElement | null> = {
    today: (() => { const iso = new Date().toISOString().slice(0, 10); const dueToday = data.tasks.filter((t: any) => !t.done && t.dueOn === iso).length; const late = data.tasks.filter((t: any) => t.overdue).length;
      const payToday = (data.payments?.upcoming ?? []).filter((m: any) => m.dueOn === iso).length; const late$ = data.payments?.overdue?.length ?? 0; const hrs = (data.week[data.week.length - 1]?.minutes ?? 0) / 60;
      const rows: [string, string, boolean][] = [[x.tTasks, `${dueToday}${late ? ` (+${late} ${x.overdueTag})` : ''}`, late > 0], [x.tHours, hrs.toFixed(1), false], ...(data.payments ? [[x.tPay, `${payToday}${late$ ? ` (+${late$} ${x.overdueTag})` : ''}`, late$ > 0] as [string, string, boolean]] : []), ...(data.approvals != null ? [[x.tApprovals, String(data.approvals), data.approvals > 0] as [string, string, boolean]] : []), [x.tAttendance, data.attendance ? x.clockedIn : '—', false]];
      return <div className="card stack" data-testid="today-summary"><h3>{x.todaySummary}</h3><div className="todaygrid">{rows.map(([l, v, hot]) => <div key={l} className={hot ? 'hot' : ''}><span className="mute small">{l}</span><b className="num">{v}</b></div>)}</div></div>; })(),
    kpis: <div className="kpis">
      {data.projects && <div className="card kpi k-info"><span className="l"><Icon name="projects" size={15} /> {x.activeProjects}</span><span className="v num">{data.projects.active}</span></div>}
      {cur && <div className="card kpi k-ok" title={money(cur.month.collected, primary!, lang)}><span className="l"><Icon name="payments" size={15} /> {x.monthRevenue}</span><span className="v num">{compactMoney(cur.month.collected, lang)}<small>{primary}</small></span>
        <span className="s">{trend != null && <Badge tone={trend >= 0 ? 'ok' : 'bad'}>{trend >= 0 ? '+' : ''}{trend}%</Badge>} {trend != null && x.vsPrev}</span><span style={{ color: 'var(--ok)' }}><Spark values={cur.series.map((s: any) => s.revenueMinor)} /></span></div>}
      {cur && <div className="card kpi k-warn" title={money(cur.receivable, primary!, lang)}><span className="l"><Icon name="finance" size={15} /> {x.receivable}</span><span className="v num">{compactMoney(cur.receivable, lang)}<small>{primary}</small></span></div>}
      {cur && <div className="card kpi k-bad" title={money(cur.overdue.sum, primary!, lang)}><span className="l"><Icon name="attendance" size={15} /> {x.overdue}</span><span className="v num">{cur.overdue.count}</span><span className="s bad">{compactMoney(cur.overdue.sum, lang)} {primary}</span></div>}
      {data.team && <div className="card kpi k-info"><span className="l"><Icon name="workload" size={15} /> {x.utilization}</span><span className="v num">{data.team.utilizationPct}%</span><span className="s">{data.team.members} {x.members}</span></div>}
      {data.approvals != null && <div className="card kpi k-warn"><span className="l"><Icon name="tasks" size={15} /> {x.pendingApprovals}</span><span className="v num">{data.approvals}</span><Link to="/time" className="small">{x.open}</Link></div>}
      <div className="card kpi k-info"><span className="l"><Icon name="time" size={15} /> {x.myHours}</span><span className="v num">{(totalMin / 60).toFixed(1)}</span></div>
      <div className="card kpi k-info"><span className="l"><Icon name="tasks" size={15} /> {x.myTasks}</span><span className="v num">{data.tasks.filter((t: any) => !t.done).length}</span></div></div>,
    alerts: data.payments && (data.payments.overdue.length > 0 || cur?.dueSoon.count > 0) ? <div className="stack">
      {data.payments.overdue.length > 0 && <div className="card alert-bad"><div className="row"><h3 style={{ flex: 1 }}>{x.alertOverdue} <Badge tone="bad">{cur?.overdue.count}</Badge></h3><Link className="btn sm" to="/payments">{x.viewAll}</Link></div>
        {data.payments.overdue.map((m: any) => <div className="row alert-row" key={m.id}><div style={{ flex: 1 }}><b>{m.title}</b><div className="mute small">{m.projectName} · {m.clientName}</div></div><div style={{ textAlign: 'end' }}><b className="money">{money(m.amountMinor, m.currency, lang)}</b><div className="mute small">{fmtDate(m.dueOn, lang)} · {rel(m)}</div></div></div>)}</div>}
      {cur?.dueSoon.count > 0 && <div className="card alert-warn"><div className="row"><h3 style={{ flex: 1 }}>{x.alertSoon} <Badge tone="warn">{cur.dueSoon.count}</Badge></h3><b className="money">{money(cur.dueSoon.sum, primary!, lang)}</b></div></div>}</div> : null,
    tasks: <div className="card stack"><div className="row"><h3 style={{ flex: 1 }}>{x.tasks}</h3><Link className="btn sm" to="/tasks">{x.viewAll}</Link></div>
      {data.tasks.length === 0 ? <div className="mute">{x.noTasks}</div> : data.tasks.map((t: any) => <label className="row taskrow" key={t.id}><input type="checkbox" aria-label={t.title} checked={!!t.done} disabled={a.busy} onChange={() => a.run(async () => { await patch(`/tasks/${t.id}`, { status: t.done ? 'OPEN' : 'DONE' }); d.reload(); })} /><span style={{ flex: 1, textDecoration: t.done ? 'line-through' : undefined, opacity: t.done ? 0.55 : 1 }}>{t.title}</span>
        {t.dueOn && <span className={`small ${t.overdue ? 'bad' : 'mute'}`} style={{ color: t.overdue ? 'var(--bad)' : undefined }}>{t.overdue ? `${x.overdueTag} · ` : ''}<span className="num">{fmtDate(t.dueOn, lang)}</span></span>}</label>)}</div>,
    week: <div className="card stack"><h3>{x.week}</h3><div className="weekbars" role="img" aria-label={x.week}>{data.week.map((w: any) => <div key={w.day} title={`${w.day}: ${(w.minutes / 60).toFixed(1)}`}><i style={{ height: `${Math.max(4, (w.minutes / maxDay) * 100)}%` }} /><span>{new Date(w.day + 'T00:00:00Z').toLocaleDateString(loc(lang), { weekday: 'short', timeZone: 'UTC' })}</span></div>)}</div><div className="mute small" data-testid="kpi-hours">{(totalMin / 60).toFixed(1)} h</div></div>,
    revenue: cur ? <div className="card stack"><div className="row"><h3 style={{ flex: 1 }}>{x.revenue}</h3><span className="mute small">{x.last6} · {primary}</span></div><Bars series={cur.series} lang={lang} x={x} showExp={cur.series[0]?.expensesMinor != null} />
      <div className="row small mute" style={{ gap: 14 }}><span><i className="dot" style={{ background: 'var(--accent)' }} /> {x.income}</span>{cur.series[0]?.expensesMinor != null && <span><i className="dot" style={{ background: 'var(--warn)' }} /> {x.expenses}</span>}</div></div> : null,
    portfolio: data.projects && data.projects.bySpecialty.length > 0 ? (() => { const rows = data.projects.bySpecialty.filter((r: any) => r.currency === (primary ?? data.projects.bySpecialty[0].currency)); const tot = rows.reduce((s: number, r: any) => s + r.contractMinor, 0);
      return <div className="card stack"><h3>{x.portfolio}</h3><div className="mute small">{x.portfolioSub}</div><Donut lang={lang} label={x.portfolio.split(' ')[0]} total={compactMoney(tot, lang)} parts={rows.map((r: any) => ({ name: r.key ? L.label('project_specialty', r.key) : x.other, value: r.contractMinor || r.count }))} /></div>; })() : null,
    upcoming: data.payments && data.payments.upcoming.length > 0 ? <div className="card stack"><div className="row"><h3 style={{ flex: 1 }}>{x.upcoming}</h3><Link className="btn sm" to="/payments">{x.viewAll}</Link></div><div style={{ overflowX: 'auto' }}><table><tbody>{data.payments.upcoming.map((m: any) => <tr key={m.id}><td><b>{m.title}</b><div className="mute small">{m.projectName}</div></td><td className="money">{money(m.amountMinor, m.currency, lang)}</td><td><div className="num">{fmtDate(m.dueOn, lang)}</div><div className="mute small">{rel(m)}</div></td><td><Badge tone={m.status === 'OVERDUE' ? 'bad' : m.status === 'DUE_SOON' ? 'warn' : 'info'}>{m.status}</Badge></td></tr>)}</tbody></table></div></div> : null,
    attendance: <div className="card stack"><h3>{x.attendance}</h3>{data.attendance ? <div><Badge tone="ok">{x.clockedIn} {new Date(data.attendance.since).toLocaleTimeString(loc(lang), { hour: '2-digit', minute: '2-digit', hour12: pref.h12 })}</Badge></div> : <div className="mute">{x.notIn}</div>}<div><Link className="btn sm" to="/attendance">{x.goAttendance}</Link></div></div>,
  };
  const order = ORDER[layout].filter((k) => !pref.hidden.includes(k) && widgets[k]);
  const LAYOUTS: [Layout, string, string][] = [['executive', x.lExec, x.lExecD], ['manager', x.lMan, x.lManD], ['personal', x.lPers, x.lPersD], ['compact', x.lComp, x.lCompD]];
  return <div className={`dash${pref.glass ? ' glass' : ''}`}>
    <section className="hero">
      <div className="hero-main"><div className="small" style={{ opacity: .85 }}>{profile?.displayName ?? ''}</div><h1 style={{ margin: '2px 0 6px', color: 'inherit' }}>{greet}{lang === 'ar' ? '،' : ','} {me.user.fullName.split(' ')[0]}</h1>
        <span className="chip">{me.user.isOwner ? (lang === 'ar' ? 'المالك' : 'Owner') : me.user.jobTitle ?? ''}</span><Clock pref={pref} lang={lang} />
        <div className="row wrap" style={{ marginTop: 12 }}>{can('clients', 'create') && <button className="btn sm hero-btn" data-testid="new-client" onClick={() => window.dispatchEvent(new CustomEvent('folio:quick', { detail: 'client' }))}>+ {x.newClient}</button>}{can('projects', 'create') && <button className="btn sm hero-btn" data-testid="new-project-dash" onClick={() => window.dispatchEvent(new CustomEvent('folio:quick', { detail: 'project' }))}>+ {x.newProject}</button>}
          {can('payments', 'create') && <Link className="btn sm hero-btn" to="/payments">+ {x.newPayment}</Link>}<button className="btn sm hero-btn" onClick={() => window.dispatchEvent(new Event('folio:qr'))}><Icon name="qr" size={14} /> {x.qr}</button>
          <button className="btn sm hero-btn" onClick={() => setPanel(true)} data-testid="customize">⚙ {x.customize}</button></div></div>
      {cur && <div className="hero-side"><div className="row"><span style={{ flex: 1 }}>{x.collectionRate}</span><b className="num" style={{ fontSize: 22 }}>{rate}%</b></div><div className="hero-bar"><i style={{ width: `${rate}%` }} /></div>
        <div className="row small" style={{ marginTop: 6 }}><span>{x.collectedLbl}: <b className="money">{compactMoney(cur.collected, lang)}</b> {primary}</span><span style={{ flex: 1 }} /><span>{x.contractsTotal}: <b className="money">{compactMoney(cur.contract, lang)}</b></span></div></div>}
    </section>
    <SetupChecklist />
    <div className={`dgrid ${layout === 'compact' || layout === 'personal' ? 'single' : ''}`}>{order.map((k) => <div key={k} className={WIDE.has(k) || layout === 'compact' ? 'span2' : ''} data-widget={k}>{widgets[k]}</div>)}</div>
    {panel && <div className="sheet-back" onClick={() => setPanel(false)}><aside className="sheet" role="dialog" aria-modal="true" aria-label={x.customize} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && setPanel(false)}>
      <header><h3>{x.customize}</h3><button className="iconbtn" aria-label={x.done} onClick={() => setPanel(false)} autoFocus>✕</button></header>
      <div className="sheet-body">
        <DashOptions pref={pref} setPref={setPref} layout={layout} /></div>
      <footer><button className="btn primary" onClick={() => setPanel(false)}>{x.done}</button></footer></aside></div>}
  </div>;
}
