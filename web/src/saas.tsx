// SaaS shell pieces: popovers (account, notifications, help), workspace/plan card, and the owner's setup checklist.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { ApiError, del, get, post } from './api';
import { useAuth } from './auth';
import { useI18n } from './i18n';
import { Badge, useLoad } from './ui';

export function Popover({ label, trigger, triggerClass = 'btn sm', children, testId }: { label: string; trigger: ReactNode; triggerClass?: string; testId?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false); const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!open) return; const click = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); }; const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', click); document.addEventListener('keydown', key); return () => { document.removeEventListener('mousedown', click); document.removeEventListener('keydown', key); }; }, [open]);
  return <div className="pop" ref={ref}><button type="button" className={triggerClass} aria-haspopup="menu" aria-expanded={open} aria-label={label} onClick={() => setOpen(!open)} data-testid={testId}>{trigger}</button>
    {open && <div className="pop-panel" role="menu">{children(() => setOpen(false))}</div>}</div>;
}

const initials = (n: string) => n.trim().slice(0, 1).toUpperCase();
const ago = (iso: string, lang: string) => { const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)); const f = new Intl.RelativeTimeFormat(lang === 'ar' ? 'ar' : 'en', { numeric: 'auto' });
  return m < 60 ? f.format(-m, 'minute') : m < 1440 ? f.format(-Math.round(m / 60), 'hour') : f.format(-Math.round(m / 1440), 'day'); };

export function AccountMenu({ onLogout }: { onLogout: () => void }) {
  const { t } = useI18n(); const { me, can } = useAuth(); if (!me) return null; const u = me.user;
  const avatar = u.avatarVersion ? <img className="avatar" alt="" src={`/api/users/${u.id}/avatar?v=${u.avatarVersion}`} /> : initials(u.fullName);
  return <Popover label={t('accountMenu')} testId="account-menu" triggerClass="acct" trigger={<><span className="small acct-name"><b>{u.fullName}</b><span className="mute">{u.isOwner ? t('ownerLbl') : u.jobTitle ?? ''}</span></span><span className="avatar" style={{ background: 'var(--accent-soft)' }}>{avatar}</span></>}>
    {(close) => <><div className="pop-head"><span className="avatar lg">{avatar}</span><div><b>{u.fullName}</b><div className="mute small" dir="ltr">{u.email}</div></div></div>
      <Link role="menuitem" className="pop-item" to="/settings" onClick={close}>{t('settings')}</Link>
      {(u.isOwner || can('license', 'view')) && <Link role="menuitem" className="pop-item" to="/license" onClick={close}>{t('license')}</Link>}
      <div className="pop-sep" /><button role="menuitem" className="pop-item" onClick={() => { close(); onLogout(); }}>{t('signOut')}</button></>}
  </Popover>;
}

export function NotificationsMenu() {
  const { t, lang } = useI18n(); const nav = useNavigate(); const d = useLoad(() => get('/notifications').catch(() => ({ unread: 0, notifications: [] })), []);
  useEffect(() => { const id = setInterval(() => d.reload(), 60_000); return () => clearInterval(id); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const c = d.data?.unread ?? 0; const items: any[] = (d.data?.notifications ?? []).slice(0, 8);
  return <Popover label={`${t('notifications')} ${c}`} testId="bell" trigger={<><span className={c > 0 ? 'bell-ring' : ''}>🔔</span>{c > 0 && <span className="badge bad" style={{ marginInlineStart: 4 }} data-testid="bell-count">{c}</span>}</>}>
    {(close) => <><div className="pop-title">{t('notifications')}{c > 0 && <button className="linkbtn small" onClick={async () => { await post('/notifications/read', {}); d.reload(); }}>{t('markAllRead')}</button>}</div>
      {items.length === 0 ? <div className="pop-empty mute">{t('noNotifications')}</div> : items.map((n) => <button key={n.id} role="menuitem" className={`pop-item notif${n.read ? '' : ' unread'}`} onClick={async () => { close(); if (!n.read) await post('/notifications/read', { ids: [n.id] }).catch(() => {}); d.reload(); if (n.link) nav(n.link); }}>
        <span className="notif-dot" aria-hidden="true" /><span><b>{n.title}</b>{n.body && <span className="mute small block">{n.body}</span>}<span className="mute small block">{ago(n.createdAt, lang)}</span></span></button>)}</>}
  </Popover>;
}

export function HelpMenu() {
  const { t } = useI18n(); const cfg = useLoad(() => get('/public/config').catch(() => ({})), []); const support: string | undefined = cfg.data?.supportContact;
  return <Popover label={t('help')} testId="help-menu" trigger={<b aria-hidden="true">?</b>}>
    {(close) => <><div className="pop-title">{t('help')}</div>
      <div className="pop-item static"><kbd>Ctrl</kbd> <kbd>K</kbd> <span>{t('helpSearch')}</span></div><div className="pop-item static"><kbd>Ctrl</kbd> <kbd>Z</kbd> <span>{t('helpUndo')}</span></div>
      <button role="menuitem" className="pop-item" onClick={() => { close(); try { Object.keys(localStorage).filter((k) => k.startsWith('folio.tour.')).forEach((k) => localStorage.removeItem(k)); } catch { /* private mode */ } window.location.reload(); }}>{t('helpTour')}</button>
      {support && <div className="pop-item static"><span className="mute">{t('helpSupport')}</span> <b dir="ltr">{support}</b></div>}</>}
  </Popover>;
}

/** One person, several companies: pick a company to switch to, or link another account of yours (its password and 2FA code are checked). */
export function CompanySwitcher() {
  const { t } = useI18n(); const d = useLoad(() => get('/me/companies').catch(() => ({ companies: [] })), []); const [open, setOpen] = useState(false); const [need, setNeed] = useState<string | null>(null); const [code, setCode] = useState('');
  const [link, setLink] = useState(false); const [f, setF] = useState({ tenant: '', email: '', password: '', totp: '' }); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const list: any[] = d.data?.companies ?? [];
  const msg = (e: unknown) => (e instanceof ApiError ? (CODES[e.code] ? t(CODES[e.code]) : e.code === 'INVALID_CREDENTIALS' ? t('invalidCreds') : `${t('genericError')} (${e.code})`) : t('genericError'));
  const go = async (tenantId: string, totp?: string) => { setBusy(true); setErr(''); try { const r = await post('/me/companies/switch', { tenantId, ...(totp ? { totp } : {}) }); window.location.assign(r.scope === 'enroll_2fa' ? '/2fa' : '/'); } catch (e) { if (e instanceof ApiError && e.code === 'TOTP_REQUIRED') setNeed(tenantId); else setErr(msg(e)); setBusy(false); } };
  const doLink = async (e: React.FormEvent) => { e.preventDefault(); setBusy(true); setErr(''); try { await post('/me/companies/link', { tenant: f.tenant.trim().toLowerCase(), email: f.email.trim(), password: f.password, ...(f.totp ? { totp: f.totp.trim() } : {}) }); setLink(false); setF({ tenant: '', email: '', password: '', totp: '' }); d.reload(); } catch (x) { setErr(msg(x)); } setBusy(false); };
  const cur = list.find((c) => c.current);
  return <><div className="co"><b className="co-name" data-testid="company-name">{cur?.name ?? ''}</b><button type="button" className="co-switch" onClick={() => { setOpen(true); d.reload(); }} data-testid="company-switcher">⇄ {t('switchCompany')}{list.length > 1 ? ` (${list.length})` : ''}</button></div>
    {open && createPortal(<div className="modal-back" onClick={() => setOpen(false)}><div className="card modal stack" role="dialog" aria-modal="true" aria-label={t('switchCompany')} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <div className="row"><h3 style={{ flex: 1, margin: 0 }}>{t('switchCompany')}</h3><button className="iconbtn" aria-label={t('cancel')} onClick={() => setOpen(false)}>✕</button></div>
      <div className="stack" style={{ gap: 6 }}>{list.map((c) => <div className="row" key={c.tenantId} style={{ gap: 6 }}><button className={`pop-item${c.current ? ' static' : ''}`} style={{ flex: 1, border: '1px solid var(--line)' }} disabled={c.current || busy} onClick={() => go(c.tenantId)}><span style={{ flex: 1 }}><b>{c.name}</b><span className="mute small block">{c.isOwner ? t('ownerLbl') : c.role || ''} · <span dir="ltr">{c.slug}</span></span></span>{c.current && <Badge tone="ok">{t('current')}</Badge>}</button>
        {!c.current && <button className="btn sm" aria-label={t('unlink')} title={t('unlink')} disabled={busy} onClick={async () => { await del(`/me/companies/${c.tenantId}`).catch(() => {}); d.reload(); }}>×</button>}</div>)}</div>
      {need && <div className="stack"><div className="mute small">{t('switchCodeHint')}</div><input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" maxLength={6} dir="ltr" autoFocus placeholder="123456" aria-label={t('code')} /><button className="btn primary" disabled={busy || code.length < 6} onClick={() => go(need, code)}>{t('verify')}</button></div>}
      {!link ? <button className="linkbtn" onClick={() => { setLink(true); setErr(''); }}>+ {t('linkCompany')}</button> : <form className="stack" onSubmit={doLink}><div className="mute small">{t('linkHint')}</div>
        <input value={f.tenant} onChange={(e) => setF({ ...f, tenant: e.target.value })} placeholder={t('company')} required dir="ltr" aria-label={t('company')} /><input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} placeholder={t('email')} required dir="ltr" aria-label={t('email')} />
        <input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} placeholder={t('password')} required autoComplete="off" aria-label={t('password')} /><input value={f.totp} onChange={(e) => setF({ ...f, totp: e.target.value.replace(/\D/g, '').slice(0, 6) })} placeholder={t('code')} inputMode="numeric" dir="ltr" maxLength={6} aria-label={t('code')} />
        <div className="row"><button className="btn primary" disabled={busy}>{t('linkCompany')}</button><button type="button" className="btn" onClick={() => setLink(false)}>{t('cancel')}</button></div></form>}
      {err && <div className="banner bad" role="alert">{err}</div>}</div></div>, document.body)}</>;
}
const CODES: Record<string, any> = { SWITCH_NEEDS_2FA: 'switchNeeds2fa', ALREADY_LINKED: 'alreadyLinked', ALREADY_LINKED_ELSEWHERE: 'alreadyLinkedElsewhere', SAME_COMPANY: 'sameCompany', NOT_LINKED: 'notLinked', LINK_LIMIT: 'linkLimit', TOTP_REQUIRED: 'totpNeeded' };

/** Plan, seats and renewal at a glance in the sidebar, with an upgrade call to action when it matters (owner only). */
export function WorkspaceCard() {
  const { t } = useI18n(); const { me } = useAuth(); if (!me || !me.usage) return null;   // plan, seats and dates are for the owner and people with the licence permission only
  const L = me.license; const seats = me.usage?.seats ?? 0; const pct = L.maxUsers ? Math.min(100, Math.round((seats / L.maxUsers) * 100)) : 0;
  const tone = L.state === 'ACTIVE' ? 'ok' : L.state === 'EXPIRING' ? 'warn' : 'bad'; const cta = me.user.isOwner && L.state !== 'ACTIVE' || (me.user.isOwner && pct >= 90);
  return <><Link to="/license" className="ws" aria-label={t('license')}><div className="row" style={{ gap: 6 }}><b className="ws-plan">{L.planName ?? '—'}</b><Badge tone={tone}>{t(L.state as any)}</Badge></div>
    <div className="meter" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><i className={pct >= 100 ? 'full' : ''} style={{ width: `${pct}%` }} /></div>
    <div className="ws-meta small"><span>{seats} / {L.maxUsers} {t('seats')}</span>{L.daysLeft != null && L.state !== 'LOCKED' && <span>{L.daysLeft} {t('daysShort')}</span>}</div>{cta && <span className="ws-cta">{t('upgradeCta')} →</span>}</Link></>;
}

const STEPS: [string, string, string][] = [['logo', 'setupLogo', '/settings'], ['client', 'setupClient', 'quick:client'], ['project', 'setupProject', 'quick:project'], ['team', 'setupTeam', '/team?tab=add'], ['time', 'setupTime', '/time'], ['payments', 'setupPayments', '/payments?new=1']];
export function SetupChecklist() {
  const { t } = useI18n(); const { me } = useAuth(); const nav = useNavigate(); const [gone, setGone] = useState(() => { try { return localStorage.getItem('folio.setup.off') === '1'; } catch { return false; } });
  const d = useLoad(() => (me?.user.isOwner && !gone ? get('/onboarding').catch(() => null) : Promise.resolve(null)), [me?.user.isOwner, gone]);
  if (!d.data || gone || d.data.done >= d.data.total) return null; const o = d.data as { steps: Record<string, boolean>; done: number; total: number }; const pct = Math.round((o.done / o.total) * 100);
  return <section className="card setup" data-testid="setup-checklist"><div className="row" style={{ alignItems: 'center' }}><div style={{ flex: 1 }}><h3 style={{ margin: 0 }}>{t('setupTitle')}</h3><div className="mute small">{t('setupSub')} · {o.done}/{o.total}</div></div>
    <button className="linkbtn small" onClick={() => { try { localStorage.setItem('folio.setup.off', '1'); } catch { /* private mode */ } setGone(true); }}>{t('setupHide')}</button></div>
    <div className="meter"><i style={{ width: `${pct}%` }} /></div>
    <ul className="setup-list">{STEPS.map(([k, label, to]) => <li key={k} className={o.steps[k] ? 'done' : ''}><span className="setup-tick" aria-hidden="true">{o.steps[k] ? '✓' : ''}</span>
      <button className="linkbtn" disabled={o.steps[k]} onClick={() => (to.startsWith('quick:') ? window.dispatchEvent(new CustomEvent('folio:quick', { detail: to.slice(6) })) : nav(to))}>{t(label as any)}</button></li>)}</ul></section>;
}
