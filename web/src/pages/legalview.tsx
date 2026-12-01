// Terms of use, privacy policy and pricing as written by the platform owner (Studio > Developer > Legal). The newest version is fetched every time, so a change reaches everyone at once.
import { useEffect, useState } from 'react';
import { get } from '../api';
import { useI18n } from '../i18n';
import { Badge, Skeleton, money } from '../ui';

const NAME = { terms: { ar: 'شروط الاستخدام', en: 'Terms of use' }, privacy: { ar: 'سياسة الخصوصية', en: 'Privacy policy' }, pricing: { ar: 'الأسعار', en: 'Pricing' } } as const;
export type LegalKind = keyof typeof NAME;
export function useLegal() {
  const [d, setD] = useState<any>(null); const [err, setErr] = useState(false);
  useEffect(() => { let on = true; get('/public/legal').then((r) => on && setD(r)).catch(() => on && setErr(true)); return () => { on = false; }; }, []);
  return { d, err };
}
/** The text in the reader's language, or the other language when only one was written. Plain text: shown as text, never as HTML. */
export function LegalBody({ doc, lang }: { doc: any; lang: 'ar' | 'en' }) {
  if (!doc) return null; const ar = lang === 'ar'; const title = (ar ? doc.titleAr : doc.titleEn) || doc.titleEn || doc.titleAr; const body = (ar ? doc.bodyAr : doc.bodyEn) || doc.bodyEn || doc.bodyAr; const rtl = (ar ? !!doc.bodyAr : !doc.bodyEn) === ar;
  return <div className="stack" dir={rtl ? (ar ? 'rtl' : 'ltr') : (ar ? 'ltr' : 'rtl')}><h3>{title}</h3><div className="mute small">v{doc.version} · {new Date(doc.publishedAt).toLocaleDateString()}</div><div style={{ whiteSpace: 'pre-line' }}>{body}</div></div>;
}
export function PlansTable({ plans, lang }: { plans: any[]; lang: 'ar' | 'en' }) {
  const ar = lang === 'ar';
  return <div className="stack">{plans.map((p) => <div className="card" key={p.code}><h4>{p.name}</h4><div className="mute small">{p.maxUsers} {ar ? 'مستخدماً' : 'users'}</div>
    <table><tbody>{(['3', '6', '12', '24', '36'] as const).filter((m) => p.prices[m] != null).map((m) => <tr key={m}><td>{m === '12' ? (ar ? 'سنة' : '1 year') : `${m} ${ar ? 'أشهر' : 'months'}`}</td><td className="num money">{money(p.prices[m], p.currency, lang)}</td></tr>)}</tbody></table></div>)}</div>;
}

/** Inside every user's account (Settings > Legal): all three documents and the current plans. */
export function LegalTab() {
  const { lang } = useI18n(); const { d, err } = useLegal(); const [plans, setPlans] = useState<any[] | null>(null); const [open, setOpen] = useState<LegalKind>('terms');
  useEffect(() => { void get('/public/plans').then((r) => setPlans(r.plans)).catch(() => setPlans([])); }, []);
  if (err) return <div className="banner bad">{lang === 'ar' ? 'تعذّر التحميل.' : 'Could not load.'}</div>; if (!d) return <Skeleton rows={4} />;
  return <div className="stack"><div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>{(Object.keys(NAME) as LegalKind[]).map((k) => <button key={k} className={`btn sm${open === k ? ' primary' : ''}`} onClick={() => setOpen(k)}>{NAME[k][lang]} {d[k] && <Badge tone="ok">v{d[k].version}</Badge>}</button>)}</div>
    <div className="card stack">{d[open] ? <LegalBody doc={d[open]} lang={lang} /> : <div className="mute">{lang === 'ar' ? 'لم يُنشر نص بعد.' : 'Nothing published yet.'}</div>}
      {open === 'pricing' && (plans === null ? <Skeleton rows={2} /> : <PlansTable plans={plans} lang={lang} />)}</div></div>;
}
