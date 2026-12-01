import { useEffect, useRef, useState, type ReactNode, type FormEvent } from 'react';
import { ApiError, NetworkError } from './api';
import { useI18n, type Key } from './i18n';

/** Numbers count up to their value when they appear or change (skipped when animations are off or the system asks for reduced motion). */
export function CountUp({ value, format }: { value: number; format: (n: number) => string }) {
  const [v, setV] = useState(0); const from = useRef(0);
  useEffect(() => {
    if (document.documentElement.dataset.motion === 'off' || matchMedia('(prefers-reduced-motion: reduce)').matches) { from.current = value; setV(value); return; }
    const a = from.current, t0 = performance.now(); let raf = 0;
    const tick = (t: number) => { const k = Math.min(1, (t - t0) / 700); const e = 1 - Math.pow(1 - k, 3); setV(a + (value - a) * e); if (k < 1) raf = requestAnimationFrame(tick); else from.current = value; };
    raf = requestAnimationFrame(tick); return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{format(v)}</>;
}
/** Friendly empty state: a softly floating illustration and a short line, instead of a bare grey sentence. */
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty"><svg viewBox="0 0 120 90" width="120" height="90" aria-hidden="true"><g className="empty-float"><rect x="22" y="22" width="76" height="52" rx="10" fill="var(--accent-soft)" stroke="var(--accent)" strokeWidth="2" /><path d="M22 38h76" stroke="var(--accent)" strokeWidth="2" /><circle cx="34" cy="30" r="2.5" fill="var(--accent)" /><circle cx="43" cy="30" r="2.5" fill="var(--accent)" opacity=".6" /><rect x="34" y="48" width="36" height="6" rx="3" fill="var(--accent)" opacity=".45" /><rect x="34" y="60" width="52" height="6" rx="3" fill="var(--accent)" opacity=".25" /></g><ellipse className="empty-shadow" cx="60" cy="82" rx="26" ry="4" fill="currentColor" opacity=".12" /></svg><div className="mute">{children}</div></div>;
}
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return <div className="stack" aria-busy="true">{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" />)}</div>;
}
export function Field({ label, children, help }: { label: string; children: ReactNode; help?: string }) {
  return <label className="field"><span>{label}</span>{children}{help && <span className="help">{help}</span>}</label>;
}
export function Badge({ tone, children }: { tone?: 'ok' | 'warn' | 'bad' | 'info'; children: ReactNode }) { return <span className={`badge ${tone ?? ''}`}>{children}</span>; }
export const statusTone = (s: string): 'ok' | 'warn' | 'bad' | 'info' | undefined =>
  ({ APPROVED: 'ok', ACTIVE: 'ok', DONE: 'ok', SUBMITTED: 'info', PENDING_APPROVAL: 'warn', DRAFT: undefined, PLANNED: undefined, ON_HOLD: 'warn', REJECTED: 'bad', CANCELLED: 'bad', SUSPENDED: 'bad' } as any)[s];

const ERR: Record<string, Key> = { NOT_EMPTY: 'demoNotEmpty', OWNER_CANNOT_DELETE: 'ownerCannotDelete', MAINTENANCE: 'maintenanceBanner', SUPPORT_READ_ONLY: 'supportReadOnlyErr', SUPPORT_BLOCKED: 'supportBlockedErr', INVALID_CREDENTIALS: 'invalidCreds', TOTP_REQUIRED: 'totpNeeded', EMAIL_NOT_VERIFIED: 'emailUnverified', ACCOUNT_DISABLED: 'accountDisabled',
  TOO_MANY_ATTEMPTS: 'tooMany', TOO_MANY_REQUESTS: 'tooMany', SLUG_TAKEN: 'slugTaken', SEAT_LIMIT_REACHED: 'seatLimit', LICENSE_READ_ONLY: 'onlyReadOnly',
  PASSWORD_TOO_SHORT: 'weakPassword', PASSWORD_TOO_WEAK: 'weakPassword', PASSWORD_TOO_COMMON: 'weakPassword',
  LOCATION_REQUIRED: 'e_LOCATION_REQUIRED', LOW_ACCURACY: 'e_LOW_ACCURACY', OUTSIDE_WORK_AREA: 'e_OUTSIDE_WORK_AREA', ALREADY_CLOCKED_IN: 'e_ALREADY_CLOCKED_IN', NOT_CLOCKED_IN: 'e_NOT_CLOCKED_IN', NO_ATTENDANCE_PROFILE: 'e_NO_ATTENDANCE_PROFILE', NO_SITE_ASSIGNED: 'e_NO_SITE_ASSIGNED', FEATURE_NOT_IN_PLAN: 'e_FEATURE_NOT_IN_PLAN', NODE_LIMIT_REACHED: 'e_NODE_LIMIT_REACHED', QUOTA_EXCEEDED: 'e_QUOTA_EXCEEDED', UPLOAD_FAILED: 'e_UPLOAD_FAILED', PERIOD_CLOSED: 'e_PERIOD_CLOSED', EMAIL_TAKEN: 'e_EMAIL_TAKEN', UNSUPPORTED_IMAGE: 'e_UNSUPPORTED_IMAGE', IMAGE_TOO_LARGE: 'e_IMAGE_TOO_LARGE', CANNOT_GRANT_ABOVE_OWN: 'e_CANNOT_GRANT_ABOVE_OWN', DURATION_NOT_OFFERED: 'e_DURATION_NOT_OFFERED', MISSING_COLUMN: 'e_MISSING_COLUMN', TOO_MANY_ROWS: 'e_TOO_MANY_ROWS', EMPTY_FILE: 'e_EMPTY_FILE', ITEM_IN_USE: 'e_ITEM_IN_USE', DUPLICATE_ITEM: 'e_DUPLICATE_ITEM', ALREADY_COLLECTED: 'e_ALREADY_COLLECTED', NOT_COLLECTABLE: 'e_NOT_COLLECTABLE', UNKNOWN_MANAGER: 'e_UNKNOWN_MANAGER', REQUEST_ALREADY_PENDING: 'e_REQUEST_ALREADY_PENDING', PLAN_NOT_AVAILABLE: 'e_PLAN_NOT_AVAILABLE' };
export function useErrorText() {
  const { t } = useI18n();
  return (e: unknown) => e instanceof ApiError ? (ERR[e.code] ? t(ERR[e.code]) : `${t('genericError')} (${e.code})`) : t('genericError');
}

/** Wraps an async action: busy flag, error text, and no double submits. */
export function useAction() {
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string | null>(null); const text = useErrorText();
  const run = async (fn: () => Promise<unknown>) => { if (busy) return; setBusy(true); setError(null); try { await fn(); } catch (e) { setError(text(e)); } finally { setBusy(false); } };
  const form = (fn: () => Promise<unknown>) => (e: FormEvent) => { e.preventDefault(); void run(fn); };
  return { busy, error, run, form, setError };
}
export function useToast() {
  const { t } = useI18n(); const [st, setSt] = useState<{ msg: string } | null>(null);
  useEffect(() => { if (!st) return; const id = setTimeout(() => setSt(null), 2600); return () => clearTimeout(id); }, [st]);
  const node = st ? <div className="toast" role="status"><svg className="toast-check" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" opacity=".35" /><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" pathLength="1" /></svg>{st.msg}</div> : null;
  return [node, (m: string | null) => setSt(m ? { msg: m } : null)] as const;
}
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | undefined>(undefined); const [error, setError] = useState<unknown>(null); const [n, setN] = useState(0);
  useEffect(() => { const h = () => setN((x) => x + 1); window.addEventListener('folio:changed', h); return () => window.removeEventListener('folio:changed', h); }, []); // quick-add and other global actions refresh every open list
  useEffect(() => { let live = true; setError(null); fn().then((d) => live && setData(d)).catch((e) => { if (live && !(e instanceof NetworkError && data !== undefined)) setError(e); }); return () => { live = false; }; }, [...deps, n]); // a failed offline refresh keeps what is on screen; // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, reload: () => setN((x) => x + 1), loading: data === undefined && !error };
}
/** Digits follow the user's (or company's) choice: Western digits are the default for accounting, Arabic-Indic digits are optional. */
const loc = (lang: string) => lang === 'ar' ? (document.documentElement.dataset.digits === 'arabic' ? 'ar-EG-u-nu-arab' : 'ar-EG-u-nu-latn') : 'en-US';
export const money = (minor: number | null | undefined, cur: string, lang: string) =>
  minor == null ? '—' : new Intl.NumberFormat(loc(lang), { style: 'currency', currency: cur }).format(minor / 100);
/** 1,250,000 -> 1.25M for tight spaces; always pair with the full value in a title attribute. */
export const compactMoney = (minor: number | null | undefined, lang: string) => minor == null ? '—'
  : Math.abs(minor) < 100_000_000 ? new Intl.NumberFormat(loc(lang), { maximumFractionDigits: 0 }).format(minor / 100) // below a million show the whole number, grouped
  : new Intl.NumberFormat(loc(lang), { notation: 'compact', maximumFractionDigits: 2 }).format(minor / 100);
export const num = (n: number | null | undefined, lang: string) => n == null ? '—' : new Intl.NumberFormat(loc(lang)).format(n);
/** dd/mm/yyyy without the invisible direction marks Intl inserts for Arabic: they made dates render scrambled inside right-to-left tables. */
export const fmtDate = (iso: string | null | undefined, lang: string) => iso ? new Intl.DateTimeFormat(loc(lang), { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)).replace(/[\u200e\u200f\u061c]/g, '') : '—';
export const hm = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
export function parseHm(s: string): number | null {
  const t = s.trim(); let min: number; const a = /^(\d{1,2}):([0-5]\d)$/.exec(t);
  if (a) min = +a[1] * 60 + +a[2]; else if (/^\d{1,2}$/.test(t)) min = +t * 60; else return null;
  return min > 0 && min <= 1440 ? min : null;
}
