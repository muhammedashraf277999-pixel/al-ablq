import { passkeySupported, signInWithPasskey } from '../passkey';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { ApiError, get, post } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Icon } from '../icons';
import { Logo } from '../logo';
import { Field, useAction } from '../ui';

export function AuthLayout({ children }: { children: ReactNode }) {
  const { t, lang, setLang } = useI18n();
  const points: [string, string][] = [['license', t('authPoint1')], ['time', t('authPoint2')], ['finance', t('authPoint3')], ['nodes', t('authPoint4')], ['team', t('authPoint5')]];
  return (
    <div className="auth2">
      <aside className="auth2-hero">
        <div className="auth2-brand"><Logo size={46} /><span>{t('app')}</span></div>
        <div className="auth2-pitch"><h2>{t('tagline')}</h2>
          <ul>{points.map(([icon, text]) => <li key={icon}><span className="auth2-ico"><Icon name={icon} size={18} /></span><span>{text}</span></li>)}</ul></div>
        <div className="auth2-foot"><span className="auth2-badge">TLS 1.3</span><span className="auth2-badge">AES-256</span><span className="auth2-badge">2FA</span><span className="auth2-badge">{t('authAudit')}</span><span className="grow" /><span>© Muhandes Manager · <a href="/pricing">Pricing</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></span></div>
      </aside>
      <main className="auth2-main">
        <div className="auth2-top"><span className="auth2-brand small"><Logo size={34} /><span>{t('app')}</span></span><span className="grow" /><button type="button" className="btn sm ghost" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')} aria-label="Language">{lang === 'ar' ? 'English' : 'العربية'}</button></div>
        <div className="auth2-card"><div className="form">{children}</div></div>
      </main>
    </div>
  );
}

/** Six boxes for the authenticator code: auto-advance, backspace goes back, pasting or autofilling a whole code fills every box. */
function OtpInput({ value, onChange, onComplete }: { value: string; onChange: (v: string) => void; onComplete?: () => void }) {
  const refs = useRef<(HTMLInputElement | null)[]>([]); const digits = value.padEnd(6, ' ').split('');
  const set = (v: string, at: number) => { const clean = v.replace(/\D/g, ''); if (!clean) { const n = value.slice(0, at) + value.slice(at + 1); onChange(n); return; }
    const n = (value.slice(0, at) + clean).slice(0, 6); onChange(n); const next = Math.min(5, at + clean.length); refs.current[next]?.focus(); if (n.length === 6) setTimeout(() => onComplete?.(), 0); };
  return <div className="otp" dir="ltr" role="group" aria-label="Authenticator code">{digits.map((d, i) => <input key={i} ref={(el) => { refs.current[i] = el; }} className="otp-box" inputMode="numeric" autoComplete={i === 0 ? 'one-time-code' : 'off'} maxLength={6} value={d.trim()} autoFocus={i === 0}
    aria-label={`Digit ${i + 1}`} onChange={(e) => set(e.target.value, i)} onKeyDown={(e) => { if (e.key === 'Backspace' && !digits[i].trim() && i > 0) { refs.current[i - 1]?.focus(); onChange(value.slice(0, i - 1)); } }} onFocus={(e) => e.target.select()} />)}</div>;
}

// Companies this browser has signed in to (and which e-mail belongs to which): kept only on this device, so nothing is revealed to anyone else.
const readKnown = (): { list: string[]; byEmail: Record<string, string> } => { try { return { list: [], byEmail: {}, ...JSON.parse(localStorage.getItem('folio.known') ?? '{}') }; } catch { return { list: [], byEmail: {} }; } };
const rememberCompany = (slug: string, email: string) => { try { const k = readKnown(); k.list = [slug, ...k.list.filter((x) => x !== slug)].slice(0, 8); k.byEmail[email.toLowerCase()] = slug; localStorage.setItem('folio.known', JSON.stringify(k)); } catch { /* private mode */ } };

function PasskeyButton({ tenant, onDone }: { tenant: string; onDone: (scope: string) => void }) {
  const { t } = useI18n(); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  if (!passkeySupported()) return null;
  const go = async () => {
    if (!tenant.trim()) { setErr(t('passkeyNeedCompany')); return; }
    setBusy(true); setErr('');
    try { onDone((await signInWithPasskey(tenant.trim().toLowerCase())).scope); }
    catch (e: any) { setErr(e?.name === 'NotAllowedError' || e?.message === 'cancelled' ? '' : t('passkeyFailed')); }
    finally { setBusy(false); }
  };
  return <div className="stack"><button type="button" className="btn primary auth2-btn" onClick={go} disabled={busy} data-testid="passkey-login"><Icon name="license" size={18} /> {t('passkeyLogin')}</button>
    {err && <div className="banner bad" role="alert">{err}</div>}<div className="mute small" style={{ textAlign: 'center' }}>{t('passkeyOr')}</div></div>;
}

export function Login() {
  const { t } = useI18n(); const nav = useNavigate(); const { reload } = useAuth(); const a = useAction();
  const [tenant, setTenant] = useState(localStorage.getItem('folio.tenant') ?? ''); const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [totp, setTotp] = useState(''); const [recovery, setRecovery] = useState(''); const [needCode, setNeedCode] = useState(false); const [useRec, setUseRec] = useState(false);
  const known = readKnown(); const [findSent, setFindSent] = useState(false); const formRef = useRef<HTMLFormElement>(null); const [showPw, setShowPw] = useState(false); const [caps, setCaps] = useState(false); const [remember, setRemember] = useState(false); const [pending, setPending] = useState(false); const [unverified, setUnverified] = useState(false); const [sent, setSent] = useState(false);

  const submit = a.form(async () => {
    setPending(false); setUnverified(false);
    try {
      const body: Record<string, string | boolean> = { tenant: tenant.trim().toLowerCase(), email: email.trim(), password, ...(remember ? { remember: true } : {}) };
      if (needCode && !useRec && totp) body.totp = totp.trim();
      if (needCode && useRec && recovery) body.recoveryCode = recovery.trim().toUpperCase();
      const r = await post<{ scope: string }>('/auth/login', body);
      localStorage.setItem('folio.tenant', String(body.tenant)); rememberCompany(String(body.tenant), email.trim());
      await reload();
      nav(r.scope === 'enroll_2fa' ? '/2fa' : '/', { replace: true });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'TOTP_REQUIRED') { setNeedCode(true); return; }
      if (e instanceof ApiError && e.code === 'PENDING_APPROVAL') { setPending(true); return; }
      if (e instanceof ApiError && e.code === 'EMAIL_NOT_VERIFIED') setUnverified(true);
      throw e;
    }
  });
  if (pending) return <AuthLayout><Pending /></AuthLayout>;
  return (
    <AuthLayout>
      {needCode ? <>
        <div className="auth2-step"><span className="auth2-stepico"><Icon name="license" size={22} /></span><h1>{t('twoStepTitle')}</h1><p className="mute">{useRec ? t('twoStepRecoveryHint') : t('twoStepHint')}</p></div>
        <form className="stack" onSubmit={submit} ref={formRef}>
          {!useRec ? <OtpInput value={totp} onChange={setTotp} onComplete={() => formRef.current?.requestSubmit()} /> : <Field label={t('recoveryCode')}><input value={recovery} onChange={(e) => setRecovery(e.target.value)} placeholder="XXXXX-XXXXX" required autoFocus dir="ltr" /></Field>}
          {a.error && <div className="banner bad" role="alert">{a.error}</div>}
          <button className="btn primary auth2-btn" disabled={a.busy || (!useRec && totp.length < 6)}>{a.busy ? <span className="spin" aria-hidden="true" /> : null}{t('verify')}</button>
          <div className="row wrap small"><button type="button" className="btn ghost sm" onClick={() => setUseRec(!useRec)}>{useRec ? t('useApp') : t('useRecovery')}</button><span className="grow" /><button type="button" className="btn ghost sm" onClick={() => { setNeedCode(false); setTotp(''); a.setError(null); }}>← {t('backLbl')}</button></div>
        </form></> : <>
        <h1>{t('signIn')}</h1><p className="mute auth2-sub">{t('signInHint')}</p>
        <PasskeyButton tenant={tenant} onDone={async (scope) => { localStorage.setItem('folio.tenant', tenant.trim().toLowerCase()); await reload(); nav(scope === 'enroll_2fa' ? '/2fa' : '/', { replace: true }); }} />
        <form className="stack" onSubmit={submit} ref={formRef}>
          <Field label={t('email')}><input type="email" value={email} onChange={(e) => { setEmail(e.target.value); const m = known.byEmail[e.target.value.trim().toLowerCase()]; if (m) setTenant(m); }} autoComplete="username" required dir="ltr" placeholder="you@company.com" autoFocus /></Field>
          <Field label={t('company')}><input value={tenant} onChange={(e) => setTenant(e.target.value)} autoComplete="organization" required dir="ltr" placeholder="acme" list="known-companies" />
            <datalist id="known-companies">{known.list.map((c) => <option key={c} value={c} />)}</datalist>
            {!findSent ? <button type="button" className="linkbtn small" disabled={!email.includes('@')} onClick={async () => { await post('/auth/find-company', { email: email.trim() }).catch(() => {}); setFindSent(true); }}>{t('findCompany')}</button> : <span className="small mute" role="status">{t('findCompanySent')}</span>}</Field>
          <Field label={t('password')}><div className="pwwrap"><input type={showPw ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required onKeyUp={(e) => setCaps(e.getModifierState('CapsLock'))} onBlur={() => setCaps(false)} />
            <button type="button" className="pwtoggle" onClick={() => setShowPw(!showPw)} aria-pressed={showPw} aria-label={t(showPw ? 'hidePw' : 'showPw')}>{t(showPw ? 'hidePw' : 'showPw')}</button></div>{caps && <span className="small" style={{ color: 'var(--warn)' }} role="status">⇪ {t('capsOn')}</span>}</Field>
          <button type="button" role="switch" aria-checked={remember} className="setrow remember" onClick={() => setRemember(!remember)} data-testid="remember"><span><b>{t('rememberDevice')}</b><small className="mute">{t('rememberHint')}</small></span><i className="sw" /></button>
          {a.error && <div className="banner bad" role="alert">{a.error}</div>}
          {unverified && <button type="button" className="btn sm" disabled={sent} onClick={async () => { await post('/auth/resend-verification', { tenant: tenant.trim().toLowerCase(), email: email.trim() }); setSent(true); }}>{sent ? t('copied') : t('resend')}</button>}
          <button className="btn primary auth2-btn" disabled={a.busy}>{a.busy ? <span className="spin" aria-hidden="true" /> : null}{t('signIn')}</button>
        </form>
        <div className="row wrap small"><Link to="/forgot">{t('forgot')}</Link><span className="grow" /><span className="mute">{t('noAccount')}</span> <Link to="/register">{t('register')}</Link></div></>}
    </AuthLayout>
  );
}

export function Pending() {
  const { t } = useI18n();
  return <div className="stack"><h1>{t('pendingTitle')}</h1><div className="banner ok">{t('pendingBody')}</div><Link to="/login">{t('signIn')}</Link></div>;
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 38);
export function Register() {
  const { t } = useI18n(); const a = useAction(); const [done, setDone] = useState(false);
  const [f, setF] = useState({ companyName: '', slug: '', ownerName: '', ownerEmail: '', password: '' }); const [slugTouched, setTouched] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((o) => ({ ...o, [k]: e.target.value, ...(k === 'companyName' && !slugTouched ? { slug: slugify(e.target.value) } : {}) }));
  const submit = a.form(async () => { await post('/public/tenants', f); localStorage.setItem('folio.tenant', f.slug); setDone(true); });
  if (done) return <AuthLayout><div className="stack"><h1>{t('checkEmail')}</h1><div className="banner ok">{t('checkEmailBody')}</div><Link to="/login">{t('signIn')}</Link></div></AuthLayout>;
  return (
    <AuthLayout>
      <h1>{t('register')}</h1>
      <form className="stack" onSubmit={submit}>
        <Field label={t('companyName')}><input value={f.companyName} onChange={set('companyName')} required minLength={2} /></Field>
        <Field label={t('company')} help="a-z 0-9 -"><input value={f.slug} onChange={(e) => { setTouched(true); set('slug')(e); }} required pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]" dir="ltr" /></Field>
        <Field label={t('fullName')}><input value={f.ownerName} onChange={set('ownerName')} required minLength={2} /></Field>
        <Field label={t('email')}><input type="email" value={f.ownerEmail} onChange={set('ownerEmail')} required dir="ltr" /></Field>
        <Field label={t('password')} help={t('weakPassword')}><input type="password" value={f.password} onChange={set('password')} required minLength={12} autoComplete="new-password" /></Field>
        {a.error && <div className="banner bad" role="alert">{a.error}</div>}
        <button className="btn primary" disabled={a.busy}>{t('register')}</button>
      </form>
      <div className="small"><span className="mute">{t('haveAccount')}</span> <Link to="/login">{t('signIn')}</Link></div>
    </AuthLayout>
  );
}

export function VerifyEmail() {
  const { t } = useI18n(); const [q] = useSearchParams(); const [state, setState] = useState<'wait' | 'ok' | 'bad'>('wait');
  useEffect(() => { post('/auth/verify-email', { token: q.get('token') ?? '' }).then(() => setState('ok')).catch(() => setState('bad')); }, [q]);
  return <AuthLayout><div className="stack"><h1>{t('verifying').replace('…', '')}</h1>
    {state === 'wait' && <div className="mute">{t('verifying')}</div>}{state === 'ok' && <div className="banner ok">{t('verified')}</div>}{state === 'bad' && <div className="banner bad">{t('invalidLink')}</div>}
    <Link to="/login">{t('signIn')}</Link></div></AuthLayout>;
}

export function Forgot() {
  const { t } = useI18n(); const a = useAction(); const [sent, setSent] = useState(false);
  const [tenant, setTenant] = useState(localStorage.getItem('folio.tenant') ?? ''); const [email, setEmail] = useState('');
  const submit = a.form(async () => { await post('/auth/forgot-password', { tenant: tenant.trim().toLowerCase(), email: email.trim() }); setSent(true); });
  return <AuthLayout><h1>{t('forgot')}</h1>
    {sent ? <div className="banner ok">{t('checkEmailBody')}</div> : <form className="stack" onSubmit={submit}>
      <Field label={t('company')}><input value={tenant} onChange={(e) => setTenant(e.target.value)} required dir="ltr" /></Field>
      <Field label={t('email')}><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required dir="ltr" /></Field>
      {a.error && <div className="banner bad">{a.error}</div>}<button className="btn primary" disabled={a.busy}>{t('sendLink')}</button></form>}
    <Link to="/login">{t('signIn')}</Link></AuthLayout>;
}

export function ResetPassword() {
  const { t } = useI18n(); const [q] = useSearchParams(); const a = useAction(); const [pw, setPw] = useState(''); const [done, setDone] = useState(false);
  const submit = a.form(async () => { await post('/auth/reset-password', { token: q.get('token') ?? '', password: pw }); setDone(true); });
  return <AuthLayout><h1>{t('reset')}</h1>
    {done ? <div className="banner ok">{t('verified')}</div> : <form className="stack" onSubmit={submit}>
      <Field label={t('newPassword')} help={t('weakPassword')}><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} required minLength={12} autoComplete="new-password" /></Field>
      {a.error && <div className="banner bad">{a.error}</div>}<button className="btn primary" disabled={a.busy}>{t('reset')}</button></form>}
    <Link to="/login">{t('signIn')}</Link></AuthLayout>;
}

export function Join() {
  const { t } = useI18n(); const [q] = useSearchParams(); const a = useAction(); const [done, setDone] = useState(false);
  const [f, setF] = useState({ fullName: '', email: '', password: '', phone: '', jobTitle: '', department: '' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((o) => ({ ...o, [k]: e.target.value }));
  const submit = a.form(async () => {
    const body: Record<string, string> = { code: q.get('code') ?? '', fullName: f.fullName, email: f.email, password: f.password };
    for (const k of ['phone', 'jobTitle', 'department'] as const) if (f[k]) body[k] = f[k];
    await post(`/join/${encodeURIComponent(q.get('slug') ?? '')}`, body); setDone(true);
  });
  if (done) return <AuthLayout><div className="stack"><h1>{t('checkEmail')}</h1><div className="banner ok">{t('checkEmailBody')}</div><div className="banner">{t('pendingBody')}</div></div></AuthLayout>;
  return <AuthLayout><h1>{t('joinTitle')}</h1>
    <form className="stack" onSubmit={submit}>
      <Field label={t('fullName')}><input value={f.fullName} onChange={set('fullName')} required minLength={2} /></Field>
      <Field label={t('email')}><input type="email" value={f.email} onChange={set('email')} required dir="ltr" /></Field>
      <Field label={t('password')} help={t('weakPassword')}><input type="password" value={f.password} onChange={set('password')} required minLength={12} autoComplete="new-password" /></Field>
      <div className="grid2"><Field label={t('phone')}><input value={f.phone} onChange={set('phone')} dir="ltr" /></Field><Field label={t('jobTitle')}><input value={f.jobTitle} onChange={set('jobTitle')} /></Field></div>
      <Field label={t('department')}><input value={f.department} onChange={set('department')} /></Field>
      {a.error && <div className="banner bad">{a.error}</div>}<button className="btn primary" disabled={a.busy}>{t('joinSubmit')}</button>
    </form></AuthLayout>;
}

export function Enroll2FA() {
  const { t } = useI18n(); const nav = useNavigate(); const { reload } = useAuth(); const a = useAction();
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null); const [qr, setQr] = useState(''); const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null); const [ack, setAck] = useState(false);
  useEffect(() => { post<{ secret: string; otpauthUri: string }>('/auth/totp/setup').then(async (s) => { setSetup(s); setQr(await QRCode.toDataURL(s.otpauthUri, { margin: 1, width: 360 })); }).catch(() => nav('/login')); }, [nav]);
  const enable = a.form(async () => { const r = await post<{ recoveryCodes: string[] }>('/auth/totp/enable', { code: code.trim() }); setCodes(r.recoveryCodes); });
  const download = () => { const u = URL.createObjectURL(new Blob([(codes ?? []).join('\n') + '\n'], { type: 'text/plain' })); const l = document.createElement('a'); l.href = u; l.download = 'folio-recovery-codes.txt'; l.click(); URL.revokeObjectURL(u); };
  if (codes) return <AuthLayout><h1>{t('recoveryTitle')}</h1><p className="mute">{t('recoveryBody')}</p>
    <div className="codes" data-testid="recovery-codes">{codes.map((c) => <span key={c}>{c}</span>)}</div>
    <div className="row"><button className="btn" onClick={download}>{t('download')}</button></div>
    <label className="row small"><input type="checkbox" style={{ width: 'auto' }} checked={ack} onChange={(e) => setAck(e.target.checked)} />{t('saved')}</label>
    <button className="btn primary" disabled={!ack} onClick={async () => { await reload(); nav('/', { replace: true }); }}>{t('continue')}</button></AuthLayout>;
  return <AuthLayout><h1>{t('twofaTitle')}</h1><p className="mute">{t('twofaBody')}</p>
    {qr ? <img className="qr" src={qr} alt="QR" /> : <div className="skeleton" style={{ height: 188 }} />}
    {setup && <Field label={t('secretKey')}><input readOnly value={setup.secret} dir="ltr" onFocus={(e) => e.target.select()} /></Field>}
    <form className="stack" onSubmit={enable}><Field label={t('code')}><input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" maxLength={6} autoComplete="one-time-code" required dir="ltr" /></Field>
      {a.error && <div className="banner bad">{a.error}</div>}<button className="btn primary" disabled={a.busy || !setup}>{t('enable')}</button></form></AuthLayout>;
}
void get;
