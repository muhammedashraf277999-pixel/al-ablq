import { useState } from 'react';
import { get, post, put } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Badge, Field, Skeleton, fmtDate, useAction, useLoad, useToast } from '../ui';

interface Fix { lat: number; lng: number; accuracyM: number }
// Fails with a specific reason so the user is told what to fix. Desktop PCs have no GPS, so high accuracy is tried briefly, then any fix is accepted.
const getPos = (hi: boolean, timeout: number) => new Promise<GeolocationPosition>((ok, no) => navigator.geolocation.getCurrentPosition(ok, no, { enableHighAccuracy: hi, timeout, maximumAge: hi ? 0 : 60_000 }));
const locate = async (): Promise<Fix> => {
  if (!window.isSecureContext) throw new Error('geoInsecure'); if (!navigator.geolocation) throw new Error('geoUnsupported');
  let p: GeolocationPosition;
  try { p = await getPos(true, 8000); } catch (e: any) { if (e?.code === 1) throw new Error('geoBlocked'); try { p = await getPos(false, 15000); } catch (e2: any) { throw new Error(e2?.code === 1 ? 'geoBlocked' : 'geoUnavailable'); } }
  return { lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy };
};
const clock = (iso: string, lang: string) => new Date(iso).toLocaleTimeString(lang === 'ar' ? 'ar-EG' : 'en-GB', { hour: '2-digit', minute: '2-digit' });

export function AttendancePage() {
  const { t, lang } = useI18n(); const { can } = useAuth(); const a = useAction(); const [toast, say] = useToast(); const manager = can('attendance', 'view');
  const d = useLoad(async () => {
    const [me, all, cfg, users] = await Promise.all([get('/attendance/me'), manager ? get('/attendance') : { records: [] }, manager ? get('/admin/attendance/config') : null, manager ? get('/directory').catch(() => ({ users: [] })) : { users: [] }]);
    return { me, all: all.records as any[], cfg, users: (users as any).users as any[] };
  }, []);
  const [site, setSite] = useState({ name: '', lat: '', lng: '', radiusM: '100' }); const [geoErr, setGeoErr] = useState<string | false>(false);
  if (d.loading) return <><h1>{t('attendance')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const { me, all, cfg, users } = d.data; const open = me.open;
  const punch = (kind: 'clock-in' | 'clock-out') => a.run(async () => {
    setGeoErr(false); let location: Fix | undefined;
    if (me.mode !== 'REMOTE') { try { location = await locate(); setGeoErr(false); } catch (e: any) { setGeoErr(e.message); return; } }
    await post(`/attendance/${kind}`, location ? { location } : {}); d.reload(); say(t(kind === 'clock-in' ? 'clockIn' : 'clockOut'));
  });
  const fill = () => a.run(async () => { try { const f = await locate(); setSite((s) => ({ ...s, lat: f.lat.toFixed(6), lng: f.lng.toFixed(6) })); } catch (e: any) { setGeoErr(e.message); } });
  const addSite = a.form(async () => { await post('/admin/attendance/sites', { name: site.name, lat: Number(site.lat), lng: Number(site.lng), radiusM: Number(site.radiusM) }); setSite({ name: '', lat: '', lng: '', radiusM: '100' }); d.reload(); say(t('save')); });
  const setProfile = (userId: string, mode: string, siteIds: string[]) => a.run(async () => { await put(`/admin/attendance/profiles/${userId}`, { mode, siteIds }); d.reload(); say(t('save')); });
  const profile = (id: string) => cfg?.profiles.find((p: any) => p.userId === id);
  const names = Object.fromEntries(users.map((u: any) => [u.id, u.fullName]));
  return (
    <>
      {toast}<h1>{t('attendance')}</h1>
      <div className="card stack" data-testid="clock-card">
        <div className="row"><b>{t('workMode')}:</b> {me.mode ? <Badge tone="info">{t(me.mode)}</Badge> : <span className="mute">—</span>}</div>
        <div className="mute">{open ? `${t('clockedInSince')} ${clock(open.clockInAt, lang)}` : t('notClockedIn')}</div>
        {geoErr && <div className="banner warn" role="alert">{t(geoErr as any)}</div>}
        {a.error && <div className="banner bad" role="alert">{a.error}</div>}
        <div><button className={`btn ${open ? 'danger' : 'primary'}`} disabled={a.busy || !me.mode} onClick={() => punch(open ? 'clock-out' : 'clock-in')}>{a.busy ? t('locating') : open ? t('clockOut') : t('clockIn')}</button></div>
      </div>
      <div className="card"><table><tbody>{me.records.length === 0 ? <tr><td className="mute">{t('empty')}</td></tr> : me.records.slice(0, 10).map((r: any) => (
        <tr key={r.id}><td className="num">{fmtDate(r.clockInAt, lang)}</td><td className="num">{clock(r.clockInAt, lang)} → {r.clockOutAt ? clock(r.clockOutAt, lang) : '…'}</td><td className="num">{r.minutes ?? ''} {r.minutes != null ? t('minutesShort') : ''}</td>
          <td>{r.flags.map((f: string) => <Badge key={f} tone="warn">{f}</Badge>)}</td></tr>))}</tbody></table></div>
      {manager && cfg && <>
        <div className="card"><h3>{t('allStaff')}</h3><table><tbody>{all.slice(0, 100).map((r: any) => (
          <tr key={r.id}><td>{r.name ?? names[r.userId]}</td><td><Badge tone="info">{t(r.mode)}</Badge></td><td className="num">{fmtDate(r.clockInAt, lang)} {clock(r.clockInAt, lang)} → {r.clockOutAt ? clock(r.clockOutAt, lang) : '…'}</td>
            <td>{r.flags.map((f: string) => <Badge key={f} tone="warn">{f}</Badge>)}</td></tr>))}</tbody></table></div>
        {can('attendance', 'edit') && <>
          <div className="card"><h3>{t('workSites')}</h3>
            <table><tbody>{cfg.sites.map((s: any) => <tr key={s.id}><td>{s.name}</td><td className="num" dir="ltr">{s.lat.toFixed(5)}, {s.lng.toFixed(5)}</td><td className="num">{s.radiusM} m</td><td>{!s.active && <Badge tone="bad">off</Badge>}</td></tr>)}</tbody></table>
            <form className="stack" onSubmit={addSite} aria-label={t('addSite')}>
              <div className="grid2"><Field label={t('siteName')}><input value={site.name} onChange={(e) => setSite({ ...site, name: e.target.value })} required minLength={2} /></Field>
                <Field label={t('radius')}><input type="number" min={20} max={5000} value={site.radiusM} onChange={(e) => setSite({ ...site, radiusM: e.target.value })} dir="ltr" required /></Field>
                <Field label="Lat"><input value={site.lat} onChange={(e) => setSite({ ...site, lat: e.target.value })} dir="ltr" required /></Field>
                <Field label="Lng"><input value={site.lng} onChange={(e) => setSite({ ...site, lng: e.target.value })} dir="ltr" required /></Field></div>
              <div className="row"><button type="button" className="btn" onClick={fill} disabled={a.busy}>{t('useMyLocation')}</button><button className="btn primary" disabled={a.busy}>{t('addSite')}</button></div>
            </form></div>
          <div className="card"><h3>{t('staff')}</h3><table><tbody>{users.filter((u: any) => u.status === 'ACTIVE').map((u: any) => { const p = profile(u.id);
            return <tr key={u.id}><td>{u.fullName}</td>
              <td><select aria-label={t('workMode')} value={p?.mode ?? ''} onChange={(e) => { const m = e.target.value; void setProfile(u.id, m, m === 'REMOTE' ? [] : p?.siteIds?.length ? p.siteIds : cfg.sites.filter((s: any) => s.active).slice(0, 1).map((s: any) => s.id)); }}>
                <option value="" disabled>—</option>{['OFFICE', 'SITE', 'REMOTE'].map((m) => <option key={m} value={m}>{t(m as any)}</option>)}</select></td>
              <td className="mute small">{(p?.siteIds ?? []).map((id: string) => cfg.sites.find((s: any) => s.id === id)?.name).join(', ')}</td></tr>; })}</tbody></table></div>
        </>}
      </>}
    </>
  );
}
