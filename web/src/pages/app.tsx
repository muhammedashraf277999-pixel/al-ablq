import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AckBanner } from './sessions';
import QRCode from 'qrcode';
import { Link, NavLink, Navigate, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, api, onStale, staleNow, get, idem, patch, post, uuidv7 } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import type { Prefs } from '../prefs';
import { dismissRejected, flush, listConflicts, listRejected, loadChanges, resolveConflict, submit, useSyncState, type Conflict, type Rejected } from '../sync';
import { PeriodCard } from './period';
import { Logo } from '../logo';
import { BrandProvider, useBrand } from '../brand';
import { ListsProvider, useLists } from '../lists';
import { Icon } from '../icons';
import { Palette, Tour } from '../palette';
import { AccountMenu, CompanySwitcher, HelpMenu, NotificationsMenu, WorkspaceCard } from '../saas';
import { SettingsPage } from './settings';
import { RolesTab } from './roles';
import { SubscribeCard } from './subscribe';
import { Badge, CountUp, Field, Skeleton, compactMoney, fmtDate, hm, money, num, parseHm, statusTone, useAction, useLoad, useToast } from '../ui';

// ---------- data helpers ----------
interface Changes { changes: { clients: any[]; projects: any[]; timeEntries: any[]; expenses: any[] } }
export const pull = () => loadChanges(); // network first, encrypted local copy (plus queued operations) when offline
export const live = (xs: any[]) => xs.filter((x) => !x.deletedAt);
export const op = (entity: string, kind: string, id: string, extra: object = {}) => ({ opId: uuidv7(), entity, op: kind, id, ...extra });
const COLL: Record<string, string> = { client: 'clients', project: 'projects', time_entry: 'timeEntries', expense: 'expenses' };
async function rawSync(ops: object[]) {
  const results = await submit(ops); // sends now, or queues when offline
  const bad = results.find((x) => x.status === 'REJECTED' || x.status === 'CONFLICT');
  if (bad) throw new ApiError(409, bad.error?.code ?? bad.status);
  return results;
}
export const sync = (...ops: any[]) => rawSync(ops);
const today = () => new Date().toISOString().slice(0, 10);
const weekStart = () => { const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 1) % 7)); return d.toISOString().slice(0, 10); }; // Saturday-based week

function Kpi({ label, value, unit, sub, tone, title, testId }: { label: string; value: string; unit?: string; sub?: string; tone?: 'bad'; title?: string; testId?: string }) {
  return <div className="card kpi" title={title}><span className="l">{label}</span><span className="v num" data-testid={testId}>{value}{unit && <small>{unit}</small>}</span>{sub && <span className={`s ${tone ?? ''}`}>{sub}</span>}</div>;
}

// ---------- quick create: a new client or project from anywhere, without leaving the page ----------
function QuickAdd() {
  const { t } = useI18n(); const { can } = useAuth(); const a = useAction(); const [toast, say] = useToast();
  const [kind, setKind] = useState<'client' | 'project' | null>(null);
  const [c, setC] = useState({ name: '', email: '', phone: '' }); const [p, setP] = useState({ clientId: '', code: '', name: '', currency: 'EGP', budget: '', contract: '', specialty: '', phase: '' }); const L = useLists();
  useEffect(() => { const h = (e: Event) => { setKind((e as CustomEvent).detail); }; window.addEventListener('folio:quick', h); return () => window.removeEventListener('folio:quick', h); }, []);
  const ctx = useLoad(async () => (kind === 'project' ? await pull().catch(() => null) : null), [kind]);
  const clients = live(ctx.data?.clients ?? []); const nextCode = 'P-' + String(live(ctx.data?.projects ?? []).length + 1).padStart(3, '0');
  const close = () => { setKind(null); a.setError(null); };
  const done = () => { window.dispatchEvent(new Event('folio:changed')); say(t('quickCreated')); close(); };
  const saveClient = a.form(async () => { await sync(op('client', 'create', uuidv7(), { data: { name: c.name, ...(c.email ? { email: c.email } : {}), ...(c.phone ? { phone: c.phone } : {}) } })); setC({ name: '', email: '', phone: '' }); done(); });
  const saveProject = a.form(async () => { await sync(op('project', 'create', uuidv7(), { data: { clientId: p.clientId || clients[0]?.id, code: p.code || nextCode, name: p.name, currency: p.currency, budgetMinor: Math.round(Number(p.budget || 0) * 100), contractMinor: Math.round(Number(p.contract || 0) * 100), ...(p.specialty ? { specialty: p.specialty } : {}), ...(p.phase ? { phase: p.phase } : {}) } })); setP({ clientId: '', code: '', name: '', currency: 'EGP', budget: '', contract: '', specialty: '', phase: '' }); done(); });
  return <div className="quick">{toast}
    {kind && <div className="modal-back" onClick={close}><div className="card modal stack" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
      {kind === 'client' ? <form className="stack" onSubmit={saveClient}><h3>{t('newClient')}</h3>
        <Field label={t('fullName')}><input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} required minLength={2} maxLength={160} autoFocus /></Field>
        <div className="grid2"><Field label={t('email')}><input type="email" dir="ltr" value={c.email} onChange={(e) => setC({ ...c, email: e.target.value })} /></Field><Field label={t('phone')}><input dir="ltr" value={c.phone} onChange={(e) => setC({ ...c, phone: e.target.value })} pattern="[0-9+\-\(\) ]{6,25}" /></Field></div>
        {a.error && <div className="banner bad" role="alert">{a.error}</div>}<div className="row"><button className="btn primary" disabled={a.busy}>{t('create')}</button><button type="button" className="btn" onClick={close}>{t('cancel')}</button></div></form>
      : <form className="stack" onSubmit={saveProject}><h3>{t('newProject')}</h3>
        {ctx.data && clients.length === 0 ? <div className="banner warn">{t('needClientFirst')}</div> : <>
          <Field label={t('client')}><select value={p.clientId || clients[0]?.id || ''} onChange={(e) => setP({ ...p, clientId: e.target.value })} required>{clients.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
          <div className="grid2"><Field label={t('codeLbl')}><input dir="ltr" value={p.code} placeholder={nextCode} onChange={(e) => setP({ ...p, code: e.target.value })} pattern="[A-Za-z0-9._\-]{2,30}" /></Field>
            <Field label={t('fullName')}><input value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} required minLength={2} maxLength={160} /></Field>
            <Field label={t('currencyLbl')}><select value={p.currency} onChange={(e) => setP({ ...p, currency: e.target.value })}>{['EGP', 'USD', 'EUR', 'SAR', 'AED'].map((x) => <option key={x}>{x}</option>)}</select></Field>
            <Field label={t('budgetLbl')}><input type="number" min="0" step="0.01" dir="ltr" value={p.budget} onChange={(e) => setP({ ...p, budget: e.target.value })} /></Field>
            <Field label={t('contractLbl')}><input type="number" min="0" step="0.01" dir="ltr" value={p.contract} onChange={(e) => setP({ ...p, contract: e.target.value })} /></Field>
            <Field label={t('specialtyLbl')}><select value={p.specialty} onChange={(e) => setP({ ...p, specialty: e.target.value })}><option value="">—</option>{L.items('project_specialty').map((i) => <option key={i.id} value={i.id}>{L.text(i)}</option>)}</select></Field>
            <Field label={t('phaseLbl')}><select value={p.phase} onChange={(e) => setP({ ...p, phase: e.target.value })}><option value="">—</option>{L.items('project_phase').map((i) => <option key={i.id} value={i.id}>{L.text(i)}</option>)}</select></Field></div></>}
        {a.error && <div className="banner bad" role="alert">{a.error}</div>}<div className="row"><button className="btn primary" disabled={a.busy || (!!ctx.data && clients.length === 0)}>{t('create')}</button><button type="button" className="btn" onClick={close}>{t('cancel')}</button></div></form>}
    </div></div>}
  </div>;
}

// ---------- QR: open the system on a phone, or invite a colleague ----------
function QrModal() {
  const { t } = useI18n(); const { can } = useAuth(); const [open, setOpen] = useState(false); const [mode, setMode] = useState<'phone' | 'join'>('phone'); const [img, setImg] = useState<string | null>(null); const [url, setUrl] = useState(''); const a = useAction();
  useEffect(() => { const h = () => { setOpen(true); setMode('phone'); }; window.addEventListener('folio:qr', h); return () => window.removeEventListener('folio:qr', h); }, []);
  useEffect(() => { if (!open) return; const u = mode === 'phone' ? location.origin : url; if (!u) { setImg(null); return; } void QRCode.toDataURL(u, { margin: 2, width: 320, errorCorrectionLevel: 'M' }).then(setImg); }, [open, mode, url]);
  if (!open) return null;
  const invite = () => a.run(async () => { const r = await post('/admin/join-links', { ttlDays: 7 }); setUrl(`${location.origin}/join?slug=${encodeURIComponent(localStorage.getItem('folio.tenant') ?? '')}&code=${r.code}`); });
  return <div className="modal-back" onClick={() => setOpen(false)}><div className="card modal stack" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} style={{ textAlign: 'center' }}>
    <div className="tabs" role="tablist"><button role="tab" aria-selected={mode === 'phone'} className="tab" onClick={() => setMode('phone')}>{t('qrPhone')}</button>{can('users', 'create') && <button role="tab" aria-selected={mode === 'join'} className="tab" onClick={() => setMode('join')}>{t('qrJoin')}</button>}</div>
    {mode === 'join' && !url && <div><p className="mute">{t('inviteHint')}</p><button className="btn primary" disabled={a.busy} onClick={invite}>{t('createInvite')}</button></div>}
    {img && <div className="qr-poster print-area" style={{ margin: '0 auto' }}><img src={img} alt="QR" width={240} height={240} data-testid="qr-img" /><div className="small mute" dir="ltr" style={{ overflowWrap: 'anywhere' }}>{mode === 'phone' ? location.origin : url}</div></div>}
    <div className="row" style={{ justifyContent: 'center' }}>{img && <a className="btn sm" href={img} download="qr.png">{t('downloadQr')}</a>}{img && <button className="btn sm" onClick={() => window.print()}>{t('print')}</button>}<button className="btn sm" onClick={() => setOpen(false)}>{t('cancel')}</button></div></div></div>;
}

// ---------- shell ----------
export function Shell(props: { prefs: Prefs; setPrefs: (p: Partial<Prefs>) => void }) {
  const { me } = useAuth();
  if (!me || me.scope === 'enroll_2fa') return <ShellInner {...props} />;
  return <BrandProvider><ListsProvider><ShellInner {...props} /><QrModal /></ListsProvider></BrandProvider>;
}
/** Others change data too: while the app is open and online it re-reads everything every 30 s, and immediately when you come back to the tab or the network returns. */
function useAutoRefresh() {
  useEffect(() => {
    const go = () => { if (document.visibilityState === 'visible' && navigator.onLine) window.dispatchEvent(new Event('folio:changed')); };
    const id = setInterval(go, 30_000); document.addEventListener('visibilitychange', go); window.addEventListener('online', go);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', go); window.removeEventListener('online', go); };
  }, []);
}
const FIN_TABS: [string, string, (can: (s: string, a: string) => boolean) => boolean, string][] = [
  ['/finance', 'finOverview', (c) => c('finance', 'view'), 'finance'], ['/payments', 'paymentsNav', (c) => c('payments', 'view'), 'payments'], ['/quotes', 'quotesNav', (c) => c('billing', 'view'), 'billing'],
  ['/billing', 'billing', (c) => c('billing', 'view'), 'billing'], ['/payroll', 'payrollNav', (c) => c('payroll', 'view'), 'payroll'],
];
const FIN_PATHS = ['/finance', '/payments', '/quotes', '/billing', '/payroll', '/statement'];
function FinanceTabs({ tabs, here }: { tabs: [string, string, unknown, string][]; here: string }) {
  const { t } = useI18n();
  return <nav className="tabs fintabs no-print" role="tablist" aria-label={t('financeNav')}>{tabs.map(([to, key]) => <Link key={to} to={to} role="tab" aria-selected={here === to || here.startsWith(to + '/')} className="tab">{t(key as any)}</Link>)}</nav>;
}
function ShellInner({ prefs: _p, setPrefs }: { prefs: Prefs; setPrefs: (p: Partial<Prefs>) => void }) {
  const { t, lang } = useI18n(); const { me, logout, can } = useAuth(); const nav = useNavigate(); const { profile } = useBrand(); const here = useLocation().pathname; useAutoRefresh();
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem('folio.side.c') === '1'; } catch { return false; } });
  const [openG, setOpenG] = useState<Record<string, boolean>>(() => { try { return JSON.parse(localStorage.getItem('folio.side.open') ?? '{}'); } catch { return {}; } });
  const keep = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
  if (me === undefined) return <div className="main"><Skeleton rows={4} /></div>;
  if (!me) return <Navigate to="/login" replace />;
  if (me.scope === 'enroll_2fa') return <Navigate to="/2fa" replace />;
  const L = me.license;
  // All money screens live behind ONE sidebar entry; a tab bar inside switches between them (see FinanceTabs).
  const fl = me.system?.flags ?? {};
  const finTabs = FIN_TABS.filter((x) => x[2](can) && fl[x[3]] !== false); const financeHome = finTabs[0]?.[0] ?? '/finance';
  const inFinance = FIN_PATHS.some((p) => here === p || here.startsWith(p + '/'));
  // The four everyday screens are always visible; the rest sit in groups that remember whether you opened them and open by themselves for the current page.
  const sections: [string, [string, string, boolean, string][]][] = [
    ['', [['/', 'dashboard', true, 'dashboard'], ['/projects', 'projects', can('projects', 'view'), 'projects'], ['/time', 'time', can('time', 'create') || can('time', 'view'), 'time'], ['/tasks', 'tasks', true, 'tasks'], [financeHome, 'financeNav', finTabs.length > 0, 'finance']]],
    ['navTeam', [['/workload', 'workloadNav', can('users', 'view') || can('projects', 'view'), 'workload'], ['/attendance', 'attendance', true, 'attendance'], ['/local-report', 'localReportNav', can('projects', 'view') || can('time', 'view'), 'dashboard'], ['/documents', 'documents', can('documents', 'view'), 'documents'], ['/payslips', 'payslipsNav', true, 'payslips']]],
    ['navAdmin', [['/team', 'team', can('users', 'view'), 'team'], ['/nodes', 'nodes', me.user.isOwner, 'nodes'], ['/license', 'license', me.user.isOwner || can('license', 'view'), 'license'], ['/settings', 'settings', true, 'settings']]],
  ];
  const flags = me.system?.flags ?? {}; // module switches set by the developer in the Licence Studio (a rollout aid, not a security control)
  for (const sec of sections) sec[1] = sec[1].map((l) => [l[0], l[1], l[2] && flags[l[3]] !== false, l[3]]);
  return (
    <div className={`shell${collapsed ? ' collapsed' : ''}`}>
      <aside className="side">
        <div className="brand">{profile?.hasLogo ? <img className="logo" alt="" src={`/api/brand/logo?v=${profile.logoVersion}`} /> : <Logo size={30} />}<span className="brandname">{profile?.displayName ?? (profile?.hasLogo ? '' : t('app'))}</span>
          <button className="iconbtn sidetoggle" aria-label={collapsed ? t('expandSide') : t('collapseSide')} title={collapsed ? t('expandSide') : t('collapseSide')} aria-pressed={collapsed} onClick={() => { setCollapsed(!collapsed); keep('folio.side.c', collapsed ? '0' : '1'); }}><Icon name="chev" size={16} /></button></div>
        {!collapsed && <WorkspaceCard />}
        <nav className="sidenav" aria-label={t('app')}>{sections.map(([sec, items]) => { const vis = items.filter((l) => l[2]); if (vis.length === 0) return null;
          const hasActive = vis.some((l) => (l[0] === '/' ? here === '/' : here.startsWith(l[0]))); const open = collapsed || !sec || window.matchMedia('(max-width: 820px)').matches || (openG[sec] ?? (sec === 'navMoney' || hasActive));
          return <div key={sec || 'main'} className="navgrp">{sec && !collapsed && <button className="navsec" aria-expanded={open} onClick={() => { const n = { ...openG, [sec]: !open }; setOpenG(n); keep('folio.side.open', JSON.stringify(n)); }}><span>{t(sec as any)}</span><Icon name="chev" size={12} /></button>}
            {sec && collapsed && <hr className="navsep" />}
            {open && vis.map(([to, key, , icon]) => <NavLink key={to} to={to} end={to === '/'} title={collapsed ? t(key as any) : undefined} aria-label={t(key as any)} className={({ isActive }) => `nav${isActive || (key === 'financeNav' && inFinance) ? ' active' : ''}`}><Icon name={icon} /><span className="navlbl">{t(key as any)}</span></NavLink>)}</div>; })}</nav>
        <div className="sidefoot">
          <div className="userbox"><span className="avatar">{me.user.avatarVersion ? <img className="avatar" alt="" src={`/api/users/${me.user.id}/avatar?v=${me.user.avatarVersion}`} /> : me.user.fullName.slice(0, 1)}</span>
            <div className="small usertxt"><b style={{ color: 'var(--text)' }}>{me.user.fullName}</b><span className="mute">{me.user.isOwner ? t('ownerLbl') : ''}</span></div>
            <button className="iconbtn" aria-label={t('signOut')} title={t('signOut')} onClick={async () => { if (await logout()) nav('/login'); }}><Icon name="logout" size={16} /></button></div>
          <div className="mute small stamp" dir="ltr" data-testid="build-stamp">{__BUILD__}</div>
        </div>
      </aside>
      <div className="main">
        {(can('clients', 'create') || can('projects', 'create')) && <QuickAdd />}<Palette pages={sections.flatMap(([, it]) => it.filter((l) => l[2]).map((l) => ({ to: l[0], label: t(l[1] as any), icon: l[3] })))} can={can} setLang={() => setPrefs({ lang: lang === 'ar' ? 'en' : 'ar' })} /><Tour userId={me.user.id} />
        <TopProgress /><header className="topbar"><div className="row"><button className="btn sm searchbtn" onClick={() => window.dispatchEvent(new Event('folio:palette'))} aria-label="Search" data-testid="search-btn"><span>🔍</span><kbd>Ctrl K</kbd></button><button className="btn sm primary" onClick={() => window.dispatchEvent(new Event('folio:qr'))} data-testid="qr-btn"><Icon name="qr" size={15} /> {t('qrBtn')}</button>
          <button className="btn sm" onClick={() => setPrefs({ lang: lang === 'ar' ? 'en' : 'ar' })}>{lang === 'ar' ? 'EN' : 'ع'}</button><SyncPill /><HelpMenu /><NotificationsMenu /></div>
          <CompanySwitcher /><AccountMenu onLogout={async () => { if (await logout()) nav('/login'); }} /></header>
        {me.support && <div className="banner warn" role="status" data-testid="support-banner"><b>{t('supportSession')}</b> · {t(me.support.mode === 'EDIT' ? 'supportEdit' : 'supportRead')} · {t('supportUntil')} {new Date(me.support.expiresAt).toLocaleTimeString()} · {t('supportRecorded')}</div>}
        <AckBanner /><StaleBanner />
        {me.system?.maintenance.on && <div className="banner bad" role="status">{t('maintenanceBanner')} {me.system.maintenance.message}</div>}
        {me.system?.announcement && <div className={`banner ${me.system.announcement.level === 'info' ? '' : me.system.announcement.level}`} role="status">{me.system.announcement.text}</div>}
        {L.state === 'EXPIRING' && L.daysLeft != null && <div className="banner warn" role="status">{t('licenseExpiring', { n: L.daysLeft ?? 0 })}</div>}
        {L.state === 'READ_ONLY' && <div className="banner bad" role="status">{L.readOnlyUntil ? t('licenseReadOnly', { d: fmtDate(L.readOnlyUntil, lang) }) : t('licenseReadOnlyNoDate')}</div>}
        {L.state === 'LOCKED' && <div className="banner bad" role="alert">{me.usage ? t('licenseLocked') : t('licenseLockedNoDetail')}</div>}
        {L.state !== 'LOCKED' && inFinance && <FinanceTabs tabs={finTabs} here={here} />}
        <div key={here} className="page-enter">{L.state === 'LOCKED' ? (me.usage ? <LicensePage /> : <div className="card">{t('licenseLockedNoDetail')}</div>) : <Outlet />}</div>
      </div>
    </div>
  );
}

/** Thin bar at the very top while the app talks to the server (shown only if it takes longer than a blink). */
function TopProgress() {
  const [n, setN] = useState(0); const [show, setShow] = useState(false);
  useEffect(() => { const h = (e: Event) => setN((e as CustomEvent<number>).detail); window.addEventListener('folio:busy', h); return () => window.removeEventListener('folio:busy', h); }, []);
  useEffect(() => { if (n === 0) { const id = setTimeout(() => setShow(false), 250); return () => clearTimeout(id); } const id = setTimeout(() => setShow(true), 180); return () => clearTimeout(id); }, [n]);
  return <div className={`topbarprog${show ? ' on' : ''}`} aria-hidden="true"><i /></div>;
}

function Bell() {
  const { t } = useI18n(); const n = useLoad(() => get('/notifications').catch(() => ({ unread: 0 })), []);
  useEffect(() => { const id = setInterval(() => n.reload(), 60_000); return () => clearInterval(id); }, []);
  const c = n.data?.unread ?? 0;
  return <NavLink to="/tasks" className="btn sm" aria-label={`${t('notifications')} ${c}`} title={t('notifications')}><span className={c > 0 ? 'bell-ring' : ''}>🔔</span>{c > 0 && <span className="badge bad" style={{ marginInlineStart: 4 }} data-testid="bell-count">{c}</span>}</NavLink>;
}

function StaleBanner() {
  const { t, lang } = useI18n(); const s = useSyncExternalStore(onStale, staleNow);
  return s ? <div className="banner warn" role="status" data-testid="stale-banner">{t('staleCopy', { d: fmtDate(new Date(s.at).toISOString(), lang) })}</div> : null;
}

function SyncPill() {
  const { t } = useI18n(); const s = useSyncState();
  return <div className="stack small" style={{ padding: '0 10px' }} data-testid="sync-pill">
    <div className="row"><span className={`dot ${s.online ? 'on' : 'off'}`} aria-hidden="true" /><span data-testid="sync-status">{s.online ? t('online') : t('offline')}</span></div>
    {s.pending > 0 && <div className="mute" data-testid="sync-pending">{t('pendingN', { n: s.pending })}</div>}
    {s.pending > 0 && s.online && <button className="btn sm" disabled={s.flushing} onClick={() => void flush()}>{t('syncNow')}</button>}
    {s.blocked && <div className="mute">{t('syncBlocked', { c: s.blocked })}</div>}
    {(s.conflicts > 0 || s.rejected > 0) && <NavLink to="/sync" className="badge bad" data-testid="sync-issues-link">{t('syncIssues')} ({s.conflicts + s.rejected})</NavLink>}
  </div>;
}

export function SyncPage() {
  const { t } = useI18n(); const s = useSyncState();
  const d = useLoad(async () => ({ c: await listConflicts(), r: await listRejected() }), [s.conflicts, s.rejected]);
  const label = (o: any) => `${o.entity} · ${o.op}${o.action ? ' ' + o.action : ''}`;
  return <><h1>{t('syncIssues')}</h1>
    {d.data && d.data.c.length + d.data.r.length === 0 && <div className="mute">{t('empty')}</div>}
    {d.data?.c.map((c: Conflict) => <div key={c.op.opId} className="card stack" data-testid="conflict"><h3>{t('conflictTitle')}</h3><div className="mute small">{label(c.op)} → v{c.serverVersion}</div>
      <pre className="small" dir="ltr">{JSON.stringify(c.op.data ?? {}, null, 1)}</pre>
      <div className="row"><button className="btn sm primary" onClick={() => void resolveConflict(c.op.opId, 'mine')}>{t('retryMine')}</button><button className="btn sm" onClick={() => void resolveConflict(c.op.opId, 'server')}>{t('keepServer')}</button></div></div>)}
    {d.data?.r.map((r: Rejected) => <div key={r.op.opId} className="card stack"><h3>{t('rejectedTitle')}</h3><div className="mute small">{label(r.op)} · <b>{r.code}</b></div>
      <div><button className="btn sm" onClick={() => void dismissRejected(r.op.opId)}>{t('dismiss')}</button></div></div>)}</>;
}

// ---------- dashboard ----------
export function Dashboard() {
  const { t, lang } = useI18n(); const { me, can } = useAuth();
  const d = useLoad(async () => {
    const [c, lic, reqs, bill] = await Promise.all([pull(), get('/license').catch(() => null), can('users', 'view') ? get('/admin/join-requests').catch(() => null) : null, can('billing', 'view') ? get('/billing/summary').catch(() => null) : null]);
    return { c, lic, reqs, bill };
  }, []);
  if (d.loading) return <><h1>{t('dashboard')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const { c, lic, reqs, bill } = d.data; const ws = weekStart();
  const mine = live(c.timeEntries).filter((e) => e.userId === me!.user.id && e.workDate >= ws);
  const pending = live(c.timeEntries).filter((e) => e.status === 'SUBMITTED' && e.userId !== me!.user.id).length + live(c.expenses).filter((e) => e.status === 'SUBMITTED' && e.userId !== me!.user.id).length;
  return (
    <>
      <div className="top"><div><h1>{t('welcome')}{lang === 'ar' ? '،' : ','} {me!.user.fullName.split(' ')[0]}</h1><div className="mute small">{fmtDate(new Date().toISOString(), lang)}</div></div></div>
      <div className="grid2">
        <Kpi label={t('hoursWeek')} value={hm(mine.reduce((s, e) => s + e.minutes, 0))} testId="kpi-hours" />
        <Kpi label={t('activeProjects')} value={num(live(c.projects).filter((p) => p.status === 'ACTIVE').length, lang)} />
        {(can('time', 'edit') || can('expenses', 'edit')) && <Kpi label={t('pendingApprovals')} value={num(pending, lang)} />}
        {reqs && <Kpi label={t('openRequests')} value={num(reqs.requests.length, lang)} />}
        {lic && <Kpi label={t('seats')} value={`${num(lic.seatsUsed, lang)} / ${num(lic.license.maxUsers, lang)}`} sub={`${Math.round((lic.seatsUsed / Math.max(1, lic.license.maxUsers)) * 100)}%`} />}
        {bill && Object.entries(bill.currencies as Record<string, any>).map(([cur, v]) => <Kpi key={cur} label={`${t('revenueOut')} (${cur})`} value={compactMoney(v.outstandingMinor, lang)} title={money(v.outstandingMinor, cur, lang)}
          sub={v.overdueMinor > 0 ? `${t('overdueAmt')}: ${compactMoney(v.overdueMinor, lang)}` : undefined} tone="bad" />)}
      </div>
      <div className="card"><h3>{t('projects')}</h3>
        {live(c.projects).length === 0 ? <div className="mute">{t('empty')}</div> : <table><tbody>{live(c.projects).slice(0, 6).map((p) => (
          <tr key={p.id}><td><b>{p.code}</b> <span className="mute">{p.name}</span></td><td><Badge tone={statusTone(p.status)}>{t(p.status)}</Badge></td><td className="money">{p.budgetMinor != null ? money(p.budgetMinor, p.currency, lang) : ''}</td></tr>))}</tbody></table>}
      </div>
    </>
  );
}

// ---------- time ----------
export function TimePage() {
  const { t, lang } = useI18n(); const { me, can } = useAuth(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(async () => {
    const [c, dir] = await Promise.all([pull(), can('users', 'view') || can('time', 'edit') ? get('/directory').catch(() => ({ users: [] })) : { users: [] }]);
    return { c, names: Object.fromEntries((dir as any).users.map((u: any) => [u.id, u.fullName])) as Record<string, string> };
  }, []);
  const [f, setF] = useState({ projectId: '', date: today(), dur: '1:00', note: '' }); const [edit, setEdit] = useState<{ id: string; val: string } | null>(null);
  const active = useMemo(() => live(d.data?.c.projects ?? []).filter((p) => p.status === 'ACTIVE'), [d.data]);
  if (d.loading) return <><h1>{t('time')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const { c, names } = d.data; const pname = (id: string) => c.projects.find((p) => p.id === id)?.code ?? '—';
  const mine = live(c.timeEntries).filter((e) => e.userId === me!.user.id).sort((x, y) => y.workDate.localeCompare(x.workDate));
  const toApprove = live(c.timeEntries).filter((e) => e.status === 'SUBMITTED' && e.userId !== me!.user.id);
  const minutes = parseHm(f.dur);
  const act = (fn: () => Promise<unknown>, msg?: string) => a.run(async () => { await fn(); d.reload(); if (msg) say(msg); });
  const add = a.form(async () => { await sync(op('time_entry', 'create', uuidv7(), { data: { projectId: f.projectId || active[0]?.id, workDate: f.date, minutes, ...(f.note ? { note: f.note } : {}) } })); setF({ ...f, note: '' }); d.reload(); say(t('save')); });
  return (
    <>
      {toast}<h1>{t('time')}</h1>
      {can('time', 'create') && <form className="card stack" onSubmit={add} aria-label={t('addEntry')}>
        <h3>{t('addEntry')}</h3>
        <div className="grid2">
          <Field label={t('project')}><select value={f.projectId || active[0]?.id || ''} onChange={(e) => setF({ ...f, projectId: e.target.value })} required>{active.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}</select></Field>
          <Field label={t('date')}><input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} required /></Field>
          <Field label={t('duration')}><input value={f.dur} onChange={(e) => setF({ ...f, dur: e.target.value })} dir="ltr" required pattern="\d{1,2}(:[0-5]\d)?" /></Field>
        </div>
        <Field label={t('note')}><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={1000} /></Field>
        {a.error && <div className="banner bad" role="alert">{a.error}</div>}
        <div className="row"><button className="btn primary" disabled={a.busy || !minutes || active.length === 0}>{t('create')}</button>{active.length === 0 && <span className="mute small">{t('empty')}</span>}</div>
      </form>}
      {toApprove.length > 0 && can('time', 'edit') && <div className="card"><h3>{t('toApprove')}</h3><table><tbody>{toApprove.map((e) => (
        <tr key={e.id}><td>{names[e.userId] ?? e.userId.slice(0, 8)}</td><td>{pname(e.projectId)}</td><td className="num">{e.workDate}</td><td className="num">{hm(e.minutes)}</td>
          <td className="row"><button className="btn sm primary" onClick={() => act(() => sync(op('time_entry', 'transition', e.id, { baseVersion: e.version, action: 'approve' })))}>{t('approve')}</button>
            <button className="btn sm danger" onClick={() => act(() => sync(op('time_entry', 'transition', e.id, { baseVersion: e.version, action: 'reject' })))}>{t('reject')}</button></td></tr>))}</tbody></table></div>}
      <div className="card"><h3>{t('myEntries')}</h3>
        {mine.length === 0 ? <div className="mute">{t('empty')}</div> : <table><tbody>{mine.map((e) => (
          <tr key={e.id}><td className="num">{e.workDate}</td><td>{pname(e.projectId)}</td><td className="num">{edit && edit.id === e.id ? <input value={edit.val} onChange={(x) => setEdit({ id: e.id, val: x.target.value })} dir="ltr" style={{ width: 80 }} aria-label={t('duration')} /> : hm(e.minutes)}</td><td className="mute">{e.note}</td><td><Badge tone={statusTone(e.status)}>{t(e.status)}</Badge>{e.pending && <> <Badge tone="info">⏳</Badge></>}</td>
            <td className="row">{['DRAFT', 'REJECTED'].includes(e.status) && <>{edit && edit.id === e.id ? <button className="btn sm primary" onClick={() => { const m = parseHm(edit.val); if (m) void act(async () => { await sync(op('time_entry', 'update', e.id, { baseVersion: e.version, data: { minutes: m } })); setEdit(null); }); }}>{t('save')}</button> : <button className="btn sm" onClick={() => setEdit({ id: e.id, val: hm(e.minutes) })}>{t('edit')}</button>}<button className="btn sm" onClick={() => a.run(async () => { await sync(op('time_entry', 'transition', e.id, { baseVersion: e.version, action: 'submit' })); d.reload(); say(t('submittedMsg')); })}>{t('submit')}</button>
              <button className="btn sm danger" onClick={() => a.run(async () => { await sync(op('time_entry', 'delete', e.id, { baseVersion: e.version })); d.reload(); say(t('deleted')); })}>{t('delete')}</button></>}</td></tr>))}</tbody></table>}
      </div>
    </>
  );
}

// ---------- projects & clients ----------
export function ProjectsPage() {
  const { t, lang } = useI18n(); const { can } = useAuth(); const a = useAction(); const [tab, setTab] = useState<'projects' | 'clients'>('projects');
  const d = useLoad(pull, []); const [cf, setCf] = useState({ name: '', email: '' }); const [pf, setPf] = useState({ clientId: '', code: '', name: '', currency: 'EGP', budget: '' });
  if (d.loading) return <><h1>{t('projects')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const clients = live(d.data.clients); const projects = live(d.data.projects); const cname = (id: string) => clients.find((c) => c.id === id)?.name ?? '—';
  const addClient = a.form(async () => { await sync(op('client', 'create', uuidv7(), { data: { name: cf.name, ...(cf.email ? { email: cf.email } : {}) } })); setCf({ name: '', email: '' }); d.reload(); });
  const addProject = a.form(async () => { await sync(op('project', 'create', uuidv7(), { data: { clientId: pf.clientId || clients[0]?.id, code: pf.code, name: pf.name, currency: pf.currency, budgetMinor: Math.round(Number(pf.budget || 0) * 100) } })); setPf({ ...pf, code: '', name: '', budget: '' }); d.reload(); });
  const move = (p: any, action: string) => a.run(async () => { await sync(op('project', 'transition', p.id, { baseVersion: p.version, action })); d.reload(); });
  const FLOW: Record<string, [string, string][]> = { PLANNED: [['start', 'start'], ['cancel', 'cancelAction']], ACTIVE: [['hold', 'hold'], ['complete', 'complete']], ON_HOLD: [['resume', 'resume'], ['cancel', 'cancelAction']] };
  return (
    <>
      <h1>{t('projects')}</h1>
      <div className="tabs" role="tablist">{(['projects', 'clients'] as const).map((k) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{t(k)}</button>)}</div>
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}
      {tab === 'projects' && <>
        {can('projects', 'create') && <form className="card stack" onSubmit={addProject}><h3>{t('newProject')}</h3><div className="grid2">
          <Field label={t('client')}><select value={pf.clientId || clients[0]?.id || ''} onChange={(e) => setPf({ ...pf, clientId: e.target.value })} required>{clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
          <Field label={t('code2')}><input value={pf.code} onChange={(e) => setPf({ ...pf, code: e.target.value })} required pattern="[A-Za-z0-9._\-]{2,30}" dir="ltr" /></Field>
          <Field label={t('name')}><input value={pf.name} onChange={(e) => setPf({ ...pf, name: e.target.value })} required minLength={2} /></Field>
          <Field label={t('currency')}><input value={pf.currency} onChange={(e) => setPf({ ...pf, currency: e.target.value.toUpperCase() })} maxLength={3} required dir="ltr" /></Field>
          <Field label={t('budget')}><input type="number" min="0" step="0.01" value={pf.budget} onChange={(e) => setPf({ ...pf, budget: e.target.value })} dir="ltr" /></Field></div>
          <div><button className="btn primary" disabled={a.busy || clients.length === 0}>{t('create')}</button></div></form>}
        <div className="card">{projects.length === 0 ? <div className="mute">{t('empty')}</div> : <table><thead><tr><th>{t('code2')}</th><th>{t('name')}</th><th>{t('client')}</th><th>{t('budget')}</th><th /><th /></tr></thead><tbody>{projects.map((p) => (
          <tr key={p.id}><td><b>{p.code}</b></td><td>{p.name}</td><td className="mute">{cname(p.clientId)}</td><td className="money">{money(p.budgetMinor, p.currency, lang)}</td><td><Badge tone={statusTone(p.status)}>{t(p.status)}</Badge></td>
            <td className="row">{can('projects', 'edit') && (FLOW[p.status] ?? []).map(([act, label]) => <button key={act} className="btn sm" disabled={a.busy} onClick={() => move(p, act)}>{t(label as any)}</button>)}</td></tr>))}</tbody></table>}</div></>}
      {tab === 'clients' && <>
        {can('clients', 'create') && <form className="card stack" onSubmit={addClient}><h3>{t('newClient')}</h3><div className="grid2">
          <Field label={t('name')}><input value={cf.name} onChange={(e) => setCf({ ...cf, name: e.target.value })} required minLength={2} /></Field>
          <Field label={t('email')}><input type="email" value={cf.email} onChange={(e) => setCf({ ...cf, email: e.target.value })} dir="ltr" /></Field></div>
          <div><button className="btn primary" disabled={a.busy}>{t('create')}</button></div></form>}
        <div className="card">{clients.length === 0 ? <div className="mute">{t('empty')}</div> : <table><tbody>{clients.map((c) => <tr key={c.id}><td><b>{c.name}</b></td><td className="mute" dir="ltr">{c.email}</td></tr>)}</tbody></table>}</div></>}
    </>
  );
}


/** Plain-language summary of what a role can reach: groups of screens instead of a wall of checkboxes. */
const GROUPS: [string, string[]][] = [['chipFinance', ['finance', 'payroll', 'payments', 'billing', 'ledger']], ['chipProjects', ['projects', 'clients', 'documents', 'time', 'expenses']], ['chipTeam', ['users', 'roles', 'attendance']]];
function permChips(p: Record<string, string[]> | null | undefined, owner: boolean): string[] { if (owner) return ['chipAll']; if (!p) return []; return GROUPS.filter(([, screens]) => screens.some((s) => (p[s] ?? []).length > 0)).map(([k]) => k); }

// ---------- team ----------
export function TeamPage() {
  const { t } = useI18n(); const { can } = useAuth(); const { profile } = useBrand(); const a = useAction(); const [toast, say] = useToast(); const [qs] = useSearchParams(); const [tab, setTab] = useState<'requests' | 'members' | 'invites' | 'add' | 'roles'>((['requests', 'members', 'invites', 'add', 'roles'].includes(qs.get('tab') ?? '') ? qs.get('tab') : 'requests') as any);
  const d = useLoad(async () => {
    const [reqs, users, roles] = await Promise.all([get('/admin/join-requests'), get('/admin/users'), can('roles', 'view') ? get('/admin/roles') : { roles: [] }]);
    return { reqs: reqs.requests as any[], users: users.users as any[], roles: roles.roles as any[] };
  }, []);
  const [nm, setNm] = useState({ email: '', fullName: '', roleId: '', jobTitle: '' });
  const [qr, setQr] = useState<string | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({}); const [invite, setInvite] = useState<string | null>(null);
  useEffect(() => { if (!invite) { setQr(null); return; } void QRCode.toDataURL(invite, { margin: 2, width: 360, errorCorrectionLevel: 'M' }).then(setQr); }, [invite]);
  if (d.loading) return <><h1>{t('team')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const { reqs, users, roles } = d.data;
  const decide = (id: string, decision: 'approve' | 'reject') => a.run(async () => {
    await post(`/admin/users/${id}/decision`, { decision, ...(decision === 'approve' ? { roleId: pick[id] || roles.find((r) => r.name === 'Employee')?.id || roles[0]?.id } : {}) }, idem()); d.reload(); say(t(decision));
  });
  const setStatus = (id: string, status: string) => a.run(async () => { await patch(`/admin/users/${id}`, { status }); d.reload(); });
  const addNew = a.form(async () => { await post('/admin/users', { email: nm.email, fullName: nm.fullName, roleId: nm.roleId || roles.find((r) => r.name === 'Employee')?.id || roles[0]?.id, ...(nm.jobTitle ? { jobTitle: nm.jobTitle } : {}) }); setNm({ email: '', fullName: '', roleId: '', jobTitle: '' }); d.reload(); say(t('memberAdded')); });
  const makeInvite = () => a.run(async () => { const r = await post('/admin/join-links', { ttlDays: 7 }); setInvite(`${location.origin}/join?slug=${encodeURIComponent(localStorage.getItem('folio.tenant') ?? '')}&code=${r.code}`); });
  return (
    <>
      {toast}<h1>{t('team')}</h1>
      <div className="tabs" role="tablist">{(['requests', 'members', 'invites', 'add', 'roles'] as const).filter((k) => (k !== 'add' || can('users', 'create')) && (k !== 'roles' || can('roles', 'view'))).map((k) => <button key={k} role="tab" aria-selected={tab === k} className="tab" onClick={() => setTab(k)}>{k === 'add' ? t('addMember') : k === 'roles' ? t('rolesTab') : t(k)}{k === 'requests' && reqs.length > 0 ? ` (${reqs.length})` : ''}</button>)}</div>
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}
      {tab === 'requests' && <div className="card">{reqs.length === 0 ? <div className="mute">{t('empty')}</div> : <table><tbody>{reqs.map((r) => (
        <tr key={r.id}><td><b>{r.fullName}</b><div className="mute small" dir="ltr">{r.email}</div></td><td className="mute small">{r.jobTitle}{r.department ? ` · ${r.department}` : ''}<div dir="ltr">{r.phone}</div></td>
          <td><select aria-label={t('role')} value={pick[r.id] ?? roles.find((x) => x.name === 'Employee')?.id ?? ''} onChange={(e) => setPick({ ...pick, [r.id]: e.target.value })}>{roles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></td>
          <td className="row"><button className="btn sm primary" disabled={a.busy} onClick={() => decide(r.id, 'approve')}>{t('approve')}</button><button className="btn sm danger" disabled={a.busy} onClick={() => decide(r.id, 'reject')}>{t('reject')}</button></td></tr>))}</tbody></table>}</div>}
      {tab === 'members' && <div className="card"><div className="mute small" style={{ marginBottom: 8 }}>{t('roleChangeHint')}</div><table><tbody>{users.filter((u) => ['ACTIVE', 'SUSPENDED'].includes(u.status)).map((u) => (
        <tr key={u.id}><td><b>{u.fullName}</b><div className="mute small" dir="ltr">{u.email}</div></td><td className="mute">{u.isOwner ? t('ownerLbl') : can('users', 'edit') && roles.length > 0 && u.status === 'ACTIVE' ? <select aria-label={t('role')} value={u.roleId ?? ''} onChange={(e) => a.run(async () => { await patch(`/admin/users/${u.id}`, { roleId: e.target.value }); d.reload(); say(t('savedOk')); })}>{roles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select> : u.role}</td><td><div className="row wrap">{permChips(u.isOwner ? null : roles.find((r) => r.id === u.roleId)?.permissions, u.isOwner).map((k) => <span key={k} className="chip2">{t(k as any)}</span>)}</div></td><td><Badge tone={statusTone(u.status)}>{t(u.status)}</Badge></td>
          <td>{!u.isOwner && can('users', 'edit') && (u.status === 'ACTIVE' ? <button className="btn sm danger" disabled={a.busy} onClick={() => setStatus(u.id, 'SUSPENDED')}>{t('suspend')}</button> : <button className="btn sm" disabled={a.busy} onClick={() => setStatus(u.id, 'ACTIVE')}>{t('reactivate')}</button>)}</td></tr>))}</tbody></table></div>}
      {tab === 'roles' && <RolesTab onChanged={() => d.reload()} />}
      {tab === 'add' && <form className="card stack" onSubmit={addNew}><p className="mute">{t('addMemberHelp')}</p>
        <div className="grid2"><Field label={t('fullName')}><input value={nm.fullName} onChange={(e) => setNm({ ...nm, fullName: e.target.value })} required minLength={2} maxLength={120} /></Field>
          <Field label={t('email')}><input type="email" dir="ltr" value={nm.email} onChange={(e) => setNm({ ...nm, email: e.target.value })} required /></Field>
          <Field label={t('role')}><select value={nm.roleId || roles.find((r) => r.name === 'Employee')?.id || ''} onChange={(e) => setNm({ ...nm, roleId: e.target.value })}>{roles.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
          <Field label={t('jobTitle')}><input value={nm.jobTitle} onChange={(e) => setNm({ ...nm, jobTitle: e.target.value })} maxLength={80} /></Field></div>
        <div><button className="btn primary" disabled={a.busy}>{t('addMember')}</button></div></form>}
      {tab === 'invites' && <div className="card stack">
        <p className="mute">{t('inviteHint')}</p>{can('users', 'create') && <div><button className="btn primary" disabled={a.busy} onClick={makeInvite}>{t('createInvite')}</button></div>}
        {invite && <div className="stack"><input readOnly value={invite} dir="ltr" onFocus={(e) => e.target.select()} data-testid="invite-url" />
          <div className="row"><button className="btn sm" onClick={() => { void navigator.clipboard?.writeText(invite); say(t('copied')); }}>{t('copy')}</button>
            {qr && <><a className="btn sm" href={qr} download="join-qr.png">{t('downloadQr')}</a><button className="btn sm" onClick={() => window.print()}>{t('print')}</button></>}</div>
          {qr && <div className="qr-poster print-area"><div className="small mute">{profile?.displayName ?? ''}</div><img src={qr} alt={t('scanToJoin')} width={220} height={220} data-testid="invite-qr" /><div>{t('scanToJoin')}</div></div>}</div>}</div>}
    </>
  );
}

// ---------- billing ----------
const ACCOUNTS = [['1000', 'Cash', 'ASSET'], ['1100', 'Receivables', 'ASSET'], ['4000', 'Professional fees', 'REVENUE'], ['2200', 'VAT payable', 'LIABILITY']] as const;
export function BillingPage() {
  const { t, lang } = useI18n(); const { can, me } = useAuth(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(async () => {
    const [cfg, inv, sum, ch] = await Promise.all([get('/billing/settings'), get('/billing/invoices'), get('/billing/summary'), pull().catch(() => null)]);
    return { cfg, invoices: inv.invoices as any[], sum: sum.currencies as Record<string, any>, ch };
  }, []);
  const [f, setF] = useState({ projectId: '', rate: '', markup: '0', tax: '14' }); const [payFor, setPayFor] = useState<string | null>(null); const [amt, setAmt] = useState('');
  if (d.loading) return <><h1>{t('billing')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('noPerm')}</div>;
  const { cfg, invoices, sum, ch } = d.data; const projects = live(ch?.projects ?? []); const clients = live(ch?.clients ?? []); const cname = (id: string) => clients.find((c) => c.id === id)?.name ?? '';
  const edit = can('billing', 'edit'), create = can('billing', 'create');
  const act = (fn: () => Promise<unknown>, msg?: string) => a.run(async () => { await fn(); d.reload(); if (msg) say(msg); });
  const setup = () => act(async () => {
    let existing: any[] = (await get('/ledger/accounts')).accounts;
    for (const [code, name, type] of ACCOUNTS) if (!existing.some((x) => x.code === code)) await post('/ledger/accounts', { code, name, type }, idem());
    existing = (await get('/ledger/accounts')).accounts; const id = (c: string) => existing.find((x) => x.code === c).id;
    await api('PUT', '/billing/settings', { cashAccountId: id('1000'), receivableAccountId: id('1100'), revenueAccountId: id('4000'), taxAccountId: id('2200'), defaultTaxBp: 1400 });
  });
  const fromProject = a.form(async () => {
    try { await post('/billing/invoices/from-project', { projectId: f.projectId || projects[0]?.id, hourlyRateMinor: Math.round(Number(f.rate) * 100), markupBp: Math.round(Number(f.markup) * 100), taxBp: Math.round(Number(f.tax) * 100) }, idem()); d.reload(); }
    catch (e) { if (e instanceof ApiError && e.code === 'NOTHING_TO_BILL') throw new ApiError(409, 'NOTHING'); throw e; }
  });
  const status = (s: string) => <Badge tone={s === 'PAID' ? 'ok' : s === 'ISSUED' ? 'info' : s === 'VOID' ? 'bad' : undefined}>{t(s as any)}</Badge>;
  return (
    <>
      {toast}<h1>{t('billing')}</h1>{me?.user.isOwner && <PeriodCard />}
      {a.error && <div className="banner bad" role="alert">{a.error.includes('NOTHING') ? t('nothingToBill') : a.error}</div>}
      {!cfg.configured && edit && <div className="card stack"><h3>{t('setupAccounts')}</h3><p className="mute">{t('setupBody')}</p><div><button className="btn primary" disabled={a.busy} onClick={setup}>{t('setupAccounts')}</button></div></div>}
      {Object.entries(sum).map(([cur, v]: [string, any]) => <div key={cur} className="grid2"><div className="card kpi"><span className="l">{t('outstanding')} ({cur})</span><span className="v money" data-testid="kpi-outstanding">{money(v.outstandingMinor, cur, lang)}</span></div>
        <div className="card kpi"><span className="l">{t('overdue')} ({cur})</span><span className="v money">{money(v.overdueMinor, cur, lang)}</span></div></div>)}
      {cfg.configured && create && <form className="card stack" onSubmit={fromProject}><h3>{t('fromProject')}</h3><div className="grid2">
        <Field label={t('project')}><select value={f.projectId || projects[0]?.id || ''} onChange={(e) => setF({ ...f, projectId: e.target.value })}>{projects.map((p) => <option key={p.id} value={p.id}>{p.code} — {p.name}</option>)}</select></Field>
        <Field label={t('hourlyRate')}><input type="number" min="1" step="0.01" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} required dir="ltr" /></Field>
        <Field label={t('markup')}><input type="number" min="0" max="100" step="0.1" value={f.markup} onChange={(e) => setF({ ...f, markup: e.target.value })} dir="ltr" /></Field>
        <Field label={t('taxPct')}><input type="number" min="0" max="100" step="0.1" value={f.tax} onChange={(e) => setF({ ...f, tax: e.target.value })} dir="ltr" /></Field></div>
        <div><button className="btn primary" disabled={a.busy || projects.length === 0}>{t('create')}</button></div></form>}
      <div className="card"><h3>{t('invoices')}</h3>{invoices.length === 0 ? <div className="mute">{t('empty')}</div> : <table><thead><tr><th>{t('number')}</th><th>{t('client')}</th><th>{t('total')}</th><th>{t('outstanding')}</th><th>{t('dueDate')}</th><th /><th /></tr></thead><tbody>{invoices.map((i) => (
        <tr key={i.id}><td><Link to={`/billing/${i.id}`}><b className="num">{i.number ?? t('draftNote')}</b></Link>{i.kind === 'CREDIT_NOTE' && <span className="mute small"> ↩</span>}</td><td className="mute">{cname(i.clientId)}</td><td className="money">{money(i.totalMinor, i.currency, lang)}</td>
          <td className="money">{i.status === 'ISSUED' ? money(i.outstandingMinor, i.currency, lang) : ''}</td><td className="num">{i.dueDate ?? ''}</td><td>{status(i.status)}</td>
          <td className="row wrap">{i.status === 'DRAFT' && edit && <><button className="btn sm primary" disabled={a.busy} onClick={() => act(() => post(`/billing/invoices/${i.id}/issue`, {}, idem()), t('issue'))}>{t('issue')}</button>
            <button className="btn sm danger" disabled={a.busy} onClick={() => act(() => api('DELETE', `/billing/invoices/${i.id}`))}>{t('delete')}</button></>}
            {i.status === 'ISSUED' && i.kind === 'STANDARD' && <>{create && <button className="btn sm" onClick={() => { setPayFor(payFor === i.id ? null : i.id); setAmt((i.outstandingMinor / 100).toFixed(2)); }}>{t('recordPayment')}</button>}
              {edit && <button className="btn sm danger" disabled={a.busy} onClick={() => act(() => post(`/billing/invoices/${i.id}/void`, {}, idem()))}>{t('voidInvoice')}</button>}</>}
            {payFor === i.id && <form className="row" onSubmit={a.form(async () => { await post(`/billing/invoices/${i.id}/payments`, { amountMinor: Math.round(Number(amt) * 100), paidOn: today(), method: 'BANK' }, idem()); setPayFor(null); d.reload(); })}>
              <input type="number" min="0.01" step="0.01" value={amt} onChange={(e) => setAmt(e.target.value)} dir="ltr" style={{ width: 120 }} aria-label={t('amount')} /><button className="btn sm primary" disabled={a.busy}>{t('save')}</button></form>}</td></tr>))}</tbody></table>}</div>
    </>
  );
}

// ---------- licence ----------
export function LicensePage(): ReactNode {
  const { t, lang } = useI18n(); const { me, reload } = useAuth(); const d = useLoad(() => get('/license'), []);
  if (d.loading) return <><h1>{t('license')}</h1><Skeleton rows={3} /></>;
  if (!d.data) return <div className="banner bad">{t('noPerm')}</div>;
  const { license: L, seatsUsed } = d.data; const days = Math.max(0, L.daysLeft ?? 0); const R = 52, C = 2 * Math.PI * R; const frac = Math.min(1, days / 365); const seatPct = L.maxUsers ? Math.min(100, Math.round((seatsUsed / L.maxUsers) * 100)) : 0;
  const tone = L.state === 'ACTIVE' ? 'ok' : L.state === 'EXPIRING' ? 'warn' : 'bad';
  return <><h1>{t('license')}</h1>
    <section className={`licx licx-${tone}`} data-testid="licence-hero"><div className="licx-main"><div className="row"><Badge tone={tone}>{t(L.state)}</Badge><span className="mute small">{t('plan')}</span></div><div className="licx-plan">{L.planName ?? '—'}</div>
        <div className="licx-meta"><div><span className="mute small">{t('expires')}</span><b className="num">{fmtDate(L.expiresAt, lang)}</b></div>
          <div><span className="mute small">{t('seats')}</span><b className="num">{seatsUsed} / {L.maxUsers}</b><div className="meter" role="progressbar" aria-valuenow={seatPct} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${seatPct}%` }} className={seatPct >= 100 ? 'full' : ''} /></div></div></div>
        <div className="row wrap">{L.features?.masterNode && <span className="chip2">Master Node</span>}{L.features?.storageGb ? <span className="chip2">{String(L.features.storageGb)} GB</span> : null}</div></div>
      <div className="licx-ring" aria-label={`${days}`}><svg viewBox="0 0 130 130" width="170" height="170" aria-hidden="true"><circle cx="65" cy="65" r={R} fill="none" stroke="currentColor" strokeOpacity=".15" strokeWidth="10" /><circle cx="65" cy="65" r={R} fill="none" stroke="var(--accent)" strokeWidth="10" strokeLinecap="round" strokeDasharray={`${frac * C} ${C}`} transform="rotate(-90 65 65)" /></svg>
        <div className="licx-days"><b className="num"><CountUp value={days} format={(n) => String(Math.round(n))} /></b><span className="mute small">{lang === 'ar' ? 'يوم متبقٍ' : 'days left'}</span></div></div></section>
    {me?.user.isOwner ? <SubscribeCard onChanged={() => void reload()} /> : <div className="mute">{t('ownerOnlyBuy')}</div>}</>;
}

// ---------- settings ----------
