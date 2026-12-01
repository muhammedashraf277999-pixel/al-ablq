import { addPasskey, listPasskeys, passkeySupported, removePasskey } from '../passkey';
import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { api, del, get, patch, post, put, postCsv, uploadFile } from '../api';
import { useLists, type Item } from '../lists';
import { DashOptions, useDashPref } from './dashboard';
import { useAuth } from '../auth';
import { useBrand } from '../brand';
import { useI18n } from '../i18n';
import type { Accent, Digits, Font, Prefs, Side } from '../prefs';
import { NodeBackups } from './nodes';
import { SessionsCard } from './sessions';
import { LegalTab } from './legalview';
import { Badge, Field, useAction, useLoad, useToast } from '../ui';

const ACCENTS: Accent[] = ['gold', 'emerald', 'copper', 'sapphire', 'teal', 'violet', 'crimson', 'navy'];
const CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED'];
const SIDES: [Side, string][] = [['midnight', '#0f1f3d'], ['forest', '#0e2b23'], ['wine', '#38111f'], ['slate', '#1c2431'], ['ocean', '#0a3646']];
const FONTS: [Font, string][] = [['plex', 'fontPlex'], ['cairo', 'fontCairo'], ['tajawal', 'fontTajawal'], ['almarai', 'fontAlmarai'], ['kufi', 'fontKufi']];
const FONT_CSS: Record<Font, string> = { plex: "'IBM Plex Sans Arabic','IBM Plex Sans'", cairo: "'Cairo'", tajawal: "'Tajawal'", almarai: "'Almarai'", kufi: "'Noto Kufi Arabic'" };
type Tab = 'company' | 'lists' | 'dashboard' | 'appearance' | 'profile' | 'security' | 'data' | 'legal';

function Swatches({ value, onPick, allowDefault, t }: { value?: Accent; onPick: (a?: Accent) => void; allowDefault?: boolean; t: (k: any) => string }) {
  return <div className="row wrap">{allowDefault && <button className={`btn sm${value === undefined ? ' primary' : ''}`} aria-pressed={value === undefined} onClick={() => onPick(undefined)}>{t('useCompany')}</button>}
    {ACCENTS.map((c) => <button key={c} className={`swatch ${c}`} aria-label={c} aria-pressed={value === c} onClick={() => onPick(c)} />)}</div>;
}
function FontPicker({ value, onPick, allowDefault, t }: { value?: Font; onPick: (f?: Font) => void; allowDefault?: boolean; t: (k: any) => string }) {
  return <div className="stack">{allowDefault && <div><button className={`btn sm${value === undefined ? ' primary' : ''}`} aria-pressed={value === undefined} onClick={() => onPick(undefined)}>{t('useCompany')}</button></div>}
    <div className="fontpick">{FONTS.map(([k, label]) => <button key={k} aria-pressed={value === k} onClick={() => onPick(k)} style={{ fontFamily: FONT_CSS[k] + ',system-ui,sans-serif' }}><b>{t(label)}</b><small>{t('fontSample')}</small></button>)}</div></div>;
}
function SidePicker({ value, onPick, allowDefault, t }: { value?: Side; onPick: (s?: Side) => void; allowDefault?: boolean; t: (k: any) => string }) {
  return <div className="row wrap">{allowDefault && <button className={`btn sm${value === undefined ? ' primary' : ''}`} aria-pressed={value === undefined} onClick={() => onPick(undefined)}>{t('useCompany')}</button>}
    {SIDES.map(([k, c]) => <button key={k} className="sidepreview" aria-label={t(k)} title={t(k)} aria-pressed={value === k} onClick={() => onPick(k)}><b style={{ background: c }} /></button>)}</div>;
}


function DataTab() {
  const { t } = useI18n(); const { can, me } = useAuth(); const a = useAction(); const [toast, say] = useToast();
  const [what, setWhat] = useState<'clients' | 'projects'>('clients'); const [bk, setBk] = useState<any>(null); const [bkRes, setBkRes] = useState<any>(null); const [text, setText] = useState<string | null>(null);
  const [res, setRes] = useState<{ dryRun: boolean; total: number; ok: number; failed: number; errors: { row: number; code: string }[] } | null>(null);
  const exports: [string, string, boolean][] = [['clients', t('clientsList'), can('clients', 'export')], ['projects', t('projectsList'), can('projects', 'export')], ['time', t('timeList'), can('time', 'export')], ['expenses', t('expensesList'), can('expenses', 'export')], ['invoices', t('invoicesList'), can('billing', 'export')], ['payments', t('paymentsList'), can('payments', 'export')]];
  const file = (f: File | undefined) => { setRes(null); if (!f) return setText(null); void f.text().then(setText); };
  const check = () => a.run(async () => setRes(await postCsv(`/import/${what}?dryRun=1`, text!)));
  const commit = () => a.run(async () => { setRes(await postCsv(`/import/${what}?dryRun=0`, text!)); say(t('importDone')); });
  return <>{toast}{a.error && <div className="banner bad" role="alert">{a.error}</div>}
    <div className="card stack"><h3>{t('exportData')}</h3><div className="row wrap">{exports.filter((x) => x[2]).map(([k, l]) => <a key={k} className="btn sm" href={`/api/export/${k}`} download>{l}</a>)}</div></div>
    {(can('clients', 'create') || can('projects', 'create')) && <div className="card stack"><h3>{t('importData')}</h3><div className="mute small">{t('importHint')}</div>
      <div className="row wrap">{(['clients', 'projects'] as const).map((k) => <button key={k} className={`btn sm${what === k ? ' primary' : ''}`} aria-pressed={what === k} onClick={() => { setWhat(k); setRes(null); }}>{t(k === 'clients' ? 'clientsList' : 'projectsList')}</button>)}
        <a className="btn sm" href={`/api/import/${what}/template`} download>{t('downloadTemplate')}</a></div>
      <input type="file" accept=".csv,text/csv" aria-label={t('chooseFile')} onChange={(e) => file(e.target.files?.[0])} />
      <div><button className="btn" disabled={a.busy || !text} onClick={check}>{t('previewResult')}</button></div>
      {res && <div className="stack"><div><Badge tone="ok">{res.ok} {t('rowsOk')}</Badge> {res.failed > 0 && <Badge tone="bad">{res.failed} {t('rowsFailed')}</Badge>}</div>
        {res.errors.length > 0 && <table><tbody>{res.errors.slice(0, 20).map((e, i) => <tr key={i}><td className="num">{t('rowLbl')} {e.row}</td><td>{t(e.code as any) === e.code ? e.code : t(e.code as any)}</td></tr>)}</tbody></table>}
        {res.dryRun && res.ok > 0 && <div><button className="btn primary" disabled={a.busy} onClick={commit}>{t('confirmImport')} ({res.ok})</button></div>}</div>}
    </div>}
    {me?.user.isOwner && <div className="card stack"><h3>{t('backupTitle')}</h3><div className="mute small">{t('backupHint')}</div>
      <div><a className="btn" href="/api/export/backup" download>{t('backupDownload')}</a></div>
      <input type="file" accept=".json,application/json" aria-label={t('chooseFile')} onChange={(e) => { setBkRes(null); void e.target.files?.[0]?.text().then((x) => { try { setBk(JSON.parse(x)); } catch { setBk(null); } }); }} />
      <div><button className="btn" disabled={a.busy || !bk} onClick={() => a.run(async () => setBkRes(await post('/import/backup?dryRun=1', bk)))}>{t('previewResult')}</button></div>
      {bkRes && <div className="stack"><div><Badge tone="ok">{bkRes.clients.ok + bkRes.projects.ok + bkRes.payments.ok} {t('rowsOk')}</Badge> {bkRes.errors.length > 0 && <Badge tone="bad">{bkRes.errors.length} {t('rowsFailed')}</Badge>}</div>
        {bkRes.dryRun && <div><button className="btn primary" disabled={a.busy} onClick={() => a.run(async () => { setBkRes(await post('/import/backup?dryRun=0', bk)); say(t('importDone')); })}>{t('confirmImport')}</button></div>}</div>}
    </div>}</>;
}

function SupportCard() {
  const { t } = useI18n(); const a = useAction(); const [toast, say] = useToast(); const [hours, setHours] = useState(4); const [mode, setMode] = useState<'READ' | 'EDIT'>('READ');
  const d = useLoad(() => get('/support/grants') as Promise<{ grants: any[]; activity: any[] }>, []); const act = d.data?.grants.find((g) => g.active);
  const when = (x: string) => new Date(x).toLocaleString();
  return <div className="card stack">{toast}<h3>{t('supportTitle')}</h3><div className="mute small">{t('supportHint')}</div>
    {act ? <div className="banner warn" role="status"><b>{t(act.mode === 'EDIT' ? 'supportEdit' : 'supportRead')}</b> · {t('supportUntil')} {when(act.expiresAt)} <button className="btn sm danger" disabled={a.busy} onClick={() => a.run(async () => { await post(`/support/grants/${act.id}/revoke`); d.reload(); say(t('savedOk')); })}>{t('supportRevoke')}</button></div>
      : <div className="row wrap"><select aria-label={t('supportDuration')} value={hours} onChange={(e) => setHours(Number(e.target.value))}>{[1, 4, 24, 72].map((h) => <option key={h} value={h}>{h} {t('hoursUnit')}</option>)}</select>
        <select aria-label={t('supportMode')} value={mode} onChange={(e) => setMode(e.target.value as 'READ' | 'EDIT')}><option value="READ">{t('supportRead')}</option><option value="EDIT">{t('supportEdit')}</option></select>
        <button className="btn primary" disabled={a.busy} onClick={() => a.run(async () => { await post('/support/grants', { hours, mode }); d.reload(); say(t('savedOk')); })}>{t('supportGrant')}</button></div>}
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    {(d.data?.activity.length ?? 0) > 0 && <><h4>{t('supportLog')}</h4><table><tbody>{d.data!.activity.slice(0, 15).map((e, i) => <tr key={i}><td className="num small">{when(e.at)}</td><td><code>{e.action}</code></td><td className="mute small" dir="ltr">{e.detail?.method ? `${e.detail.method} ${e.detail.path}` : ''}</td></tr>)}</tbody></table></>}</div>;
}

function DeleteAccountCard() {
  const { t } = useI18n(); const a = useAction(); const [pw, setPw] = useState(''); const [open, setOpen] = useState(false);
  const go = a.form(async () => { if (!window.confirm(t('deleteAccountConfirm'))) return; await post('/me/delete-account', { password: pw }); window.location.href = '/login'; });
  return <div className="card stack"><h3>{t('deleteAccount')}</h3><div className="mute small">{t('deleteAccountHint')}</div>
    {!open ? <div><button className="btn danger" onClick={() => setOpen(true)}>{t('deleteAccount')}</button></div> : <form className="stack" onSubmit={go}><Field label={t('password')}><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} required autoComplete="current-password" /></Field>
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}<div className="row"><button className="btn danger" disabled={a.busy}>{t('deleteAccount')}</button><button type="button" className="btn" onClick={() => setOpen(false)}>{t('cancel')}</button></div></form>}</div>;
}

function DashTab() {
  const { t } = useI18n(); const [pref, setPref] = useDashPref();
  return <div className="card stack"><h3>{t('dashTab')}</h3><div className="mute small">{t('dashHint')}</div><DashOptions pref={pref} setPref={setPref} /></div>;
}

function DemoCard() {
  const { t } = useI18n(); const a = useAction(); const [toast, say] = useToast();
  return <div className="card stack">{toast}<h3>{t('demoTitle')}</h3><div className="mute small">{t('demoHint')}</div>
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    <div className="row wrap"><button className="btn" disabled={a.busy} onClick={() => a.run(async () => { await post('/demo/seed'); say(t('savedOk')); })}>{t('demoLoad')}</button>
      <button className="btn danger" disabled={a.busy} onClick={() => window.confirm(t('demoClearConfirm')) && a.run(async () => { await del('/demo'); say(t('savedOk')); })}>{t('demoClear')}</button></div></div>;
}

/** A QR code for the Android app: it carries only this site's address and the company code, never a password or session. */
function PhoneCard() {
  const { t } = useI18n(); const c = useLoad(() => get('/me/companies').catch(() => ({ companies: [] })), []); const cur = (c.data?.companies ?? []).find((x: any) => x.current);
  const [server, setServer] = useState(window.location.origin); const [img, setImg] = useState('');
  const code = cur && server.trim() ? `muhandes://connect?server=${encodeURIComponent(server.trim())}&company=${encodeURIComponent(cur.slug)}` : '';
  useEffect(() => { if (!code) { setImg(''); return; } QRCode.toDataURL(code, { margin: 1, width: 240 }).then(setImg).catch(() => setImg('')); }, [code]);
  const local = /localhost|127\.0\.0\.1/i.test(server);
  return <div className="card stack" data-testid="phone-card"><h3>{t('phoneTitle')}</h3><div className="mute small">{t('phoneHint')}</div>
    <input value={server} onChange={(e) => setServer(e.target.value)} dir="ltr" aria-label={t('phoneServer')} placeholder="https://" />
    {local && <div className="banner warn" role="status">{t('phoneLocalWarn')}</div>}
    {img && <img src={img} alt="QR" width={240} height={240} style={{ background: '#fff', borderRadius: 12, padding: 6, alignSelf: 'start' }} />}
    {img && <div className="row wrap"><a className="btn sm" href={img} download="muhandes-connect.png">{t('phoneSave')}</a><button type="button" className="btn sm" onClick={() => navigator.clipboard?.writeText(code).catch(() => {})}>{t('phoneCopy')}</button></div>}
    {cur && <div className="mute small" dir="ltr">{cur.slug}</div>}</div>;
}

function EraseCard() {
  const { t } = useI18n(); const a = useAction(); const [toast, say] = useToast(); const [sel, setSel] = useState<string[]>([]); const [pw, setPw] = useState('');
  const opts: [string, string][] = [['tasks', 'eraseTasks'], ['finance', 'eraseFinance'], ['notifications', 'eraseNotif']];
  return <div className="card stack" data-testid="erase-card">{toast}<h3>{t('eraseTitle')}</h3><div className="mute small">{t('eraseHint')}</div>
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    {opts.map(([k, l]) => <label className="row" key={k}><input type="checkbox" checked={sel.includes(k)} onChange={(e) => setSel(e.target.checked ? [...sel, k] : sel.filter((x) => x !== k))} /><span>{t(l as any)}</span></label>)}
    <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" placeholder={t('erasePw')} aria-label={t('erasePw')} />
    <div><button className="btn danger" disabled={a.busy || !sel.length || !pw} onClick={() => window.confirm(t('eraseConfirm')) && a.run(async () => { await post('/data/erase', { scopes: sel, password: pw }); setPw(''); setSel([]); say(t('eraseDone')); })}>{t('eraseBtn')}</button></div></div>;
}

function ListsTab() {
  const { t } = useI18n(); const { lists, reload } = useLists(); const a = useAction(); const [toast, say] = useToast();
  const KEYS = ['project_phase', 'project_specialty', 'project_type', 'staff_title', 'document_type', 'expense_category'];
  const [key, setKey] = useState(KEYS[0]); const [draft, setDraft] = useState<Item[] | null>(null); const [nw, setNw] = useState('');
  const items = draft ?? lists[key] ?? [];
  const save = () => a.run(async () => { await put(`/lists/${key}`, { items: items.map((i) => ({ ...(i.id.startsWith('new_') ? {} : { id: i.id }), label: i.label, ...(i.labelEn ? { labelEn: i.labelEn } : {}) })) }); setDraft(null); reload(); say(t('savedOk')); });
  const reset = () => a.run(async () => { await post(`/lists/${key}/reset`); setDraft(null); reload(); say(t('savedOk')); });
  return <>{toast}<div className="card stack"><h3>{t('listsTab')}</h3><div className="mute small">{t('listsHint')}</div>
    <div className="row wrap">{KEYS.map((k) => <button key={k} className={`btn sm${key === k ? ' primary' : ''}`} aria-pressed={key === k} onClick={() => { setKey(k); setDraft(null); }}>{t(('list_' + k) as any)}</button>)}</div>
    <div className="stack">{items.map((i, n) => <div className="row" key={i.id}><input aria-label={i.label} value={i.label} onChange={(e) => setDraft(items.map((x, m) => (m === n ? { ...x, label: e.target.value } : x)))} /><input aria-label="EN" placeholder="English" value={i.labelEn ?? ''} onChange={(e) => setDraft(items.map((x, m) => (m === n ? { ...x, labelEn: e.target.value } : x)))} /><button className="btn sm" aria-label={t('remove')} onClick={() => setDraft(items.filter((_, m) => m !== n))}>×</button></div>)}</div>
    <div className="row"><input value={nw} placeholder={t('newItem')} onChange={(e) => setNw(e.target.value)} /><button className="btn sm" disabled={!nw.trim()} onClick={() => { setDraft([...items, { id: 'new_' + Date.now(), label: nw.trim() }]); setNw(''); }}>{t('add')}</button></div>
    <div className="row wrap"><button className="btn primary" disabled={a.busy || !draft} onClick={save}>{t('save')}</button><button className="btn" disabled={a.busy} onClick={reset}>{t('restoreDefaults')}</button></div>
    {a.error && <div className="banner bad" role="alert">{a.error === 'ITEM_IN_USE' ? t('itemInUse') : a.error}</div>}</div></>;
}

function PasskeyCard() {
  const { t } = useI18n(); const a = useAction(); const l = useLoad(listPasskeys, []); const [name, setName] = useState(navigator.platform || 'Device');
  if (!passkeySupported()) return null;
  return <div className="card stack" data-testid="passkey-card"><h3>{t('passkeyTitle')}</h3><p className="mute small">{t('passkeyHint')}</p>
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    {(l.data?.passkeys ?? []).map((p) => <div className="row" key={p.id}><span className="grow">{p.name} <span className="mute small">{p.createdAt.slice(0, 10)}</span></span>
      <button className="btn sm danger" disabled={a.busy} onClick={() => a.run(async () => { await removePasskey(p.id); l.reload(); })}>{t('delete')}</button></div>)}
    <div className="row"><input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} aria-label={t('passkeyName')} />
      <button className="btn primary" disabled={a.busy} data-testid="passkey-add" onClick={() => a.run(async () => { await addPasskey(name.trim() || 'Device'); l.reload(); })}>{t('passkeyAdd')}</button></div></div>;
}

export function SettingsPage({ prefs, setPrefs }: { prefs: Prefs; setPrefs: (p: Partial<Prefs>) => void }) {
  const { t, lang } = useI18n(); const { me, can, reload } = useAuth(); const { profile, reload: reloadBrand } = useBrand(); const a = useAction(); const [toast, say] = useToast();
  const canCompany = can('settings', 'edit'); const [tab, setTab] = useState<Tab>(canCompany ? 'company' : 'appearance');
  const [co, setCo] = useState<{ displayName: string; vision: string; goals: string } | null>(null);
  const [def, setDef] = useState<Record<string, any> | null>(null);
  const [mine, setMine] = useState<{ fullName: string; jobTitle: string; phone: string } | null>(null);
  const logoIn = useRef<HTMLInputElement>(null); const avatarIn = useRef<HTMLInputElement>(null);
  const [pw, setPw] = useState(''); const [code, setCode] = useState(''); const [codes, setCodes] = useState<string[] | null>(null);
  const co0 = co ?? { displayName: profile?.displayName ?? '', vision: profile?.vision ?? '', goals: profile?.goals ?? '' };
  const def0 = def ?? profile?.settings ?? {};
  const me0 = mine ?? { fullName: me?.user.fullName ?? '', jobTitle: me?.user.jobTitle ?? '', phone: '' };
  const seg = <K extends 'theme' | 'density' | 'lang' | 'motion'>(k: K, opts: [Prefs[K], string][]) => <div className="seg">{opts.map(([v, label]) => <button key={String(v)} aria-pressed={prefs[k] === v} onClick={() => setPrefs({ [k]: v } as any)}>{label}</button>)}</div>;
  const saveCompany = a.form(async () => { await patch('/settings/profile', { ...(co0.displayName ? { displayName: co0.displayName } : {}), ...(co0.vision ? { vision: co0.vision } : {}), ...(co0.goals ? { goals: co0.goals } : {}) }); reloadBrand(); say(t('savedOk')); });
  const saveDefaults = () => a.run(async () => { await patch('/settings/profile', { settings: def0 }); reloadBrand(); say(t('savedOk')); });
  const logo = (f: File | undefined) => a.run(async () => { if (!f) return; await uploadFile('/settings/logo', f); if (logoIn.current) logoIn.current.value = ''; reloadBrand(); say(t('savedOk')); });
  const photo = (f: File | undefined) => a.run(async () => { if (!f) return; await uploadFile('/me/avatar', f); if (avatarIn.current) avatarIn.current.value = ''; await reload(); say(t('savedOk')); });
  const saveMine = a.form(async () => { await patch('/me/profile', { fullName: me0.fullName, jobTitle: me0.jobTitle, ...(me0.phone ? { phone: me0.phone } : {}) }); await reload(); say(t('savedOk')); });
  const regen = a.form(async () => { const r = await api<{ recoveryCodes: string[] }>('POST', '/auth/recovery-codes/regenerate', { password: pw, code: code.trim() }); setCodes(r.recoveryCodes); setPw(''); setCode(''); });
  const tabs: [Tab, string][] = [...(canCompany ? [['company', t('companyTab')] as [Tab, string]] : []), ...(canCompany ? [['lists', t('listsTab')] as [Tab, string]] : []), ['appearance', t('appearanceTab')], ['dashboard', t('dashTab')], ['profile', t('profileTab')], ['data', t('dataTab')], ['security', t('securityTab')], ['legal', lang === 'ar' ? 'القانونية والأسعار' : 'Legal & pricing']];
  return (
    <>
      {toast}<h1>{t('settings')}</h1>
      <div className="studio">
        <nav role="tablist" aria-label={t('settings')}>{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{l}</button>)}</nav>
        <div className="stack">
          {a.error && <div className="banner bad" role="alert">{a.error}</div>}
          {tab === 'company' && canCompany && <>
            <div className="card stack"><h3>{t('logo')}</h3>
              <div className="row">{profile?.hasLogo ? <img className="logo" style={{ maxHeight: 64 }} alt="" src={`/api/brand/logo?v=${profile.logoVersion}`} /> : <div className="mute">—</div>}</div>
              <div className="mute small">{t('logoHelp')}</div>
              <div className="row"><input ref={logoIn} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void logo(e.target.files?.[0])} />
                <button className="btn primary" disabled={a.busy} onClick={() => logoIn.current?.click()}>{t('uploadLogo')}</button>
                {profile?.hasLogo && <button className="btn danger" disabled={a.busy} onClick={() => a.run(async () => { await del('/settings/logo'); reloadBrand(); })}>{t('removeLogo')}</button>}</div></div>
            <form className="card stack" onSubmit={saveCompany}><h3>{t('companyTab')}</h3>
              <Field label={t('displayName')}><input value={co0.displayName} onChange={(e) => setCo({ ...co0, displayName: e.target.value })} minLength={2} maxLength={120} /></Field>
              <Field label={t('vision')}><textarea rows={2} value={co0.vision} onChange={(e) => setCo({ ...co0, vision: e.target.value })} maxLength={1000} /></Field>
              <Field label={t('goalsLbl')}><textarea rows={4} value={co0.goals} onChange={(e) => setCo({ ...co0, goals: e.target.value })} maxLength={2000} /></Field>
              <div><button className="btn primary" disabled={a.busy}>{t('save')}</button></div></form>
            <div className="card stack"><h3>{t('companyDefaults')}</h3><div className="mute small">{t('defaultsHelp')}</div>
              <Field label={t('accent')}><Swatches t={t} value={def0.accent} onPick={(v) => setDef({ ...def0, accent: v ?? 'gold' })} /></Field>
              <Field label={t('currencyLbl')}><select value={def0.currency ?? 'EGP'} onChange={(e) => setDef({ ...def0, currency: e.target.value })}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
              <Field label={t('sidebarColor')}><SidePicker t={t} value={def0.sidebar} onPick={(v) => setDef({ ...def0, sidebar: v ?? 'midnight' })} /></Field>
              <Field label={t('fontLbl')}><FontPicker t={t} value={def0.font} onPick={(v) => setDef({ ...def0, font: v ?? 'plex' })} /></Field>
              <Field label={t('digitsLbl')}><div className="row wrap">{([['latin', t('latinDigits')], ['arabic', t('arabicDigits')]] as [Digits, string][]).map(([v, l]) => <button key={v} className={`btn sm${def0.digits === v ? ' primary' : ''}`} aria-pressed={def0.digits === v} onClick={() => setDef({ ...def0, digits: v })}>{l}</button>)}</div></Field>
              <div><button className="btn primary" disabled={a.busy} onClick={saveDefaults}>{t('save')}</button></div></div>
            <div className="card stack"><h3>{t('contractTpl')}</h3><div className="mute small">{t('contractTplHint')}</div>
              <textarea rows={10} value={def0.contractTemplate ?? ''} onChange={(e) => setDef({ ...def0, contractTemplate: e.target.value })} maxLength={8000} aria-label={t('contractTpl')} />
              <div><button className="btn primary" disabled={a.busy} onClick={saveDefaults}>{t('save')}</button></div></div></>}
          {tab === 'appearance' && <div className="card stack"><h3>{t('appearance')}</h3>
            <Field label={t('theme')}>{seg('theme', [['auto', t('auto')], ['light', t('light')], ['dark', t('dark')]])}</Field>
            <Field label={t('accent')}><Swatches t={t} allowDefault value={prefs.accent} onPick={(v) => setPrefs({ accent: v })} /></Field>
            <Field label={t('sidebarColor')}><SidePicker t={t} allowDefault value={prefs.sidebar} onPick={(v) => setPrefs({ sidebar: v })} /></Field>
            <Field label={t('digitsLbl')}><div className="row wrap"><button className={`btn sm${prefs.digits === undefined ? ' primary' : ''}`} onClick={() => setPrefs({ digits: undefined })}>{t('useCompany')}</button>
              {([['latin', t('latinDigits')], ['arabic', t('arabicDigits')]] as [Digits, string][]).map(([v, l]) => <button key={v} className={`btn sm${prefs.digits === v ? ' primary' : ''}`} aria-pressed={prefs.digits === v} onClick={() => setPrefs({ digits: v })}>{l}</button>)}</div></Field>
            <Field label={t('fontLbl')}><FontPicker t={t} allowDefault value={prefs.font} onPick={(v) => setPrefs({ font: v })} /></Field>
            <Field label={t('fontSizeLbl')}><div className="row wrap">{([['sm', 'fsSm'], ['md', 'fsMd'], ['lg', 'fsLg']] as const).map(([v, k]) => <button key={v} className={`btn sm${prefs.fontSize === v ? ' primary' : ''}`} aria-pressed={prefs.fontSize === v} onClick={() => setPrefs({ fontSize: v })}>{t(k)}</button>)}</div></Field>
            <Field label={t('motionLbl')}>{seg('motion', [['on', t('motionOn')], ['off', t('motionOff')]])}</Field>
            <Field label={t('density')}>{seg('density', [['comfy', t('comfy')], ['compact', t('compact')]])}</Field>
            <Field label={t('language')}>{seg('lang', [['ar', 'العربية'], ['en', 'English']])}</Field></div>}
          {tab === 'profile' && <>
            <div className="card stack"><h3>{t('profileTab')}</h3>
              <div className="row"><div className="avatar lg">{me?.user.avatarVersion ? <img className="avatar lg" alt="" src={`/api/users/${me.user.id}/avatar?v=${me.user.avatarVersion}`} /> : me?.user.fullName.slice(0, 1)}</div>
                <div className="stack"><div className="mute small">{t('photoHelp')}</div><div className="row"><input ref={avatarIn} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => void photo(e.target.files?.[0])} />
                  <button className="btn" disabled={a.busy} onClick={() => avatarIn.current?.click()}>{t('uploadPhoto')}</button>
                  {me?.user.avatarVersion && <button className="btn danger" disabled={a.busy} onClick={() => a.run(async () => { await del('/me/avatar'); await reload(); })}>{t('removePhoto')}</button>}</div></div></div></div>
            <form className="card stack" onSubmit={saveMine}>
              <div className="grid2"><Field label={t('fullName')}><input value={me0.fullName} onChange={(e) => setMine({ ...me0, fullName: e.target.value })} required minLength={2} maxLength={120} /></Field>
                <Field label={t('jobTitle')}><input value={me0.jobTitle} onChange={(e) => setMine({ ...me0, jobTitle: e.target.value })} maxLength={80} /></Field>
                <Field label={t('phone')}><input dir="ltr" value={me0.phone} onChange={(e) => setMine({ ...me0, phone: e.target.value })} pattern="[0-9+\-\(\) ]*" maxLength={30} /></Field>
                <Field label={t('email')}><input dir="ltr" value={me?.user.email ?? ''} readOnly /></Field></div>
              <div><button className="btn primary" disabled={a.busy}>{t('save')}</button></div></form></>}
          {tab === 'profile' && !me?.user.isOwner && <DeleteAccountCard />}
          {tab === 'legal' && <LegalTab />}
          {tab === 'lists' && canCompany && <ListsTab />}
          {tab === 'dashboard' && <DashTab />}
          {tab === 'data' && <><DataTab />{me?.user.isOwner && <><NodeBackups /><DemoCard /><EraseCard /></>}</>}
          {tab === 'security' && <><PasskeyCard /><PhoneCard /><SessionsCard isOwner={!!me?.user.isOwner} /><div className="card stack"><h3>{t('security')}</h3>{me?.user.totpEnabled && <div><Badge tone="ok">{t('twofaOn')}</Badge></div>}
            <form className="stack" onSubmit={regen}><h3 className="small mute">{t('regen')}</h3><div className="grid2"><Field label={t('password')}><input type="password" value={pw} onChange={(e) => setPw(e.target.value)} required autoComplete="current-password" /></Field>
              <Field label={t('code')}><input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" maxLength={6} required dir="ltr" /></Field></div>
              <div><button className="btn" disabled={a.busy}>{t('regen')}</button></div></form>
            <div className="row wrap"><button className="btn sm" disabled={a.busy} onClick={() => a.run(async () => { await post('/auth/trusted-devices/revoke'); say(t('savedOk')); })}>{t('forgetDevices')}</button><span className="mute small">{t('forgetDevicesHint')}</span></div>
            {codes && <div className="codes" data-testid="new-recovery-codes">{codes.map((c) => <span key={c}>{c}</span>)}</div>}</div>{me?.user.isOwner && <SupportCard />}</>}
        </div>
      </div>
    </>
  );
}
