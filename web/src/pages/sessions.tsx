// Owner/user security panel (sessions, company sign-in events) and the banner for announcements that need an "I understand".
import { useEffect, useState } from 'react';
import { del, get, post } from '../api';
import { useI18n } from '../i18n';

const L = (ar: boolean) => (ar ? { title: 'الجلسات النشطة', cur: 'هذه الجلسة', out: 'تسجيل خروج', others: 'خروج من كل الأجهزة الأخرى', ev: 'محاولات الدخول الفاشلة (٧ أيام)', locks: 'حسابات مقفلة الآن', unlock: 'فك القفل', none: 'لا شيء', app: 'التطبيق', web: 'المتصفح' }
  : { title: 'Active sessions', cur: 'This session', out: 'Sign out', others: 'Sign out of all other devices', ev: 'Failed sign-ins (7 days)', locks: 'Locked now', unlock: 'Unlock', none: 'None', app: 'App', web: 'Browser' });
const when = (s: string) => new Date(s).toLocaleString();

export function SessionsCard({ isOwner }: { isOwner: boolean }) {
  const { lang } = useI18n(); const x = L(lang === 'ar'); const [s, setS] = useState<any[] | null>(null); const [ev, setEv] = useState<any>(null); const [um, setUm] = useState('');
  const load = async () => { setS((await get('/me/sessions')).sessions); if (isOwner) setEv(await get('/security/events')); };
  useEffect(() => { void load().catch(() => setS([])); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="card stack"><h3>{x.title}</h3>
    {(s ?? []).map((r) => <div key={r.id} className="row small" style={{ gap: 8, flexWrap: 'wrap' }}><span style={{ flex: 1 }}>{r.device} · <span dir="ltr">{r.ip ?? ''}</span> · {when(r.lastUsedAt)}{r.current && <b> · {x.cur}</b>}</span>{!r.current && <button className="btn sm" onClick={async () => { await del(`/me/sessions/${r.id}`); await load(); }}>{x.out}</button>}</div>)}
    {(s?.length ?? 0) > 1 && <div><button className="btn sm" onClick={async () => { await post('/me/sessions/revoke-others'); await load(); }}>{x.others}</button></div>}
    {isOwner && ev && <><h4>{x.locks}</h4>{ev.locks.length === 0 ? <div className="mute small">{x.none}</div> : <><div className="small" dir="ltr">{ev.locks.map((l: any) => `${l.email ?? l.ip} (${l.secondsLeft}s)`).join(' · ')}</div><form className="row" style={{ gap: 8 }} onSubmit={async (e) => { e.preventDefault(); await post('/security/unlock', { email: um }); setUm(''); await load(); }}><input className="input" type="email" dir="ltr" value={um} onChange={(e) => setUm(e.target.value)} placeholder="email" required /><button className="btn sm">{x.unlock}</button></form></>}
      <h4>{x.ev}</h4>{ev.failed.length === 0 ? <div className="mute small">{x.none}</div> : ev.failed.slice(0, 10).map((r: any, n: number) => <div key={n} className="small" dir="ltr">{when(r.at)} · {r.user ?? '—'} · {r.ip}</div>)}</>}</div>;
}

/** Announcements the platform asked everyone to acknowledge: shown until the person presses the button. */
export function AckBanner() {
  const { lang } = useI18n(); const [a, setA] = useState<any[]>([]);
  useEffect(() => { void get('/announcements/pending').then((r) => setA(r.announcements)).catch(() => {}); }, []);
  if (!a.length) return null;
  return <>{a.map((n) => <div key={n.id} className="banner warn" role="alert"><b>{n.title}</b><div className="small" style={{ whiteSpace: 'pre-line' }}>{n.body}</div>
    <button className="btn sm" onClick={async () => { await post(`/announcements/${n.id}/ack`); setA((x) => x.filter((y) => y.id !== n.id)); }}>{lang === 'ar' ? 'فهمت' : 'I understand'}</button></div>)}</>;
}
