import { useState } from 'react';
import { get, post } from '../api';
import { useI18n } from '../i18n';
import { Badge, money, useAction, useLoad, useToast } from '../ui';

const X = {
  ar: { choose: 'اختر باقتك', seats: 'مستخدم', best: 'الأوفر', save: 'وفّر', perMonth: 'شهرياً', step1: '١  اختر الباقة والمدة', step2: '٢  ادفع حسب التعليمات', step3: '٣  أرسل مرجع الدفع', copy: 'نسخ', copied: 'تم النسخ', help: 'تحتاج مساعدة؟', masterNode: 'كمبيوتر رئيسي (Master Node)', storage: 'تخزين', total: 'الإجمالي', secure: 'يُفعَّل اشتراكك بعد تأكيد الدفع، ولا يمكن تغيير حالته إلا من مركز الرخص.' },
  en: { choose: 'Choose your plan', seats: 'users', best: 'Best value', save: 'Save', perMonth: 'per month', step1: '1  Pick a plan and term', step2: '2  Pay as instructed', step3: '3  Send the payment reference', copy: 'Copy', copied: 'Copied', help: 'Need help?', masterNode: 'Master Node computer', storage: 'storage', total: 'Total', secure: 'Your subscription is activated after payment is confirmed; its status can only be changed from the licence centre.' },
} as const;

/** Customer-side purchase: pick a plan and a term, pay as instructed, send the reference. The operator activates after confirming payment. */
export function SubscribeCard({ onChanged }: { onChanged?: () => void }) {
  const { t, lang } = useI18n(); const x = X[lang]; const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(() => get('/license/offers'), []);
  const [planId, setPlanId] = useState(''); const [months, setMonths] = useState('12'); const [ref, setRef] = useState(''); const [note, setNote] = useState(''); const [copied, setCopied] = useState(false);
  if (!d.data) return null;
  const { plans, paymentInstructions, supportContact, requests } = d.data as { plans: any[]; paymentInstructions: string; supportContact?: string; requests: any[] };
  const plan = plans.find((p) => p.id === (planId || plans[0]?.id)); const durations = plan ? Object.keys(plan.prices) : [];
  const m = durations.includes(months) ? months : durations[0]; const pending = requests.find((r) => r.status === 'PENDING');
  const label = (n: string) => (n === '12' ? t('yearN') : t('monthsN', { n }));
  const statusLbl = (s: string) => t(s === 'PENDING' ? 'REQUESTED' : s === 'APPROVED' ? 'APPROVED_R' : s === 'REJECTED' ? 'REJECTED_R' : 'CANCELLED');
  const perMonth = (p: any, n: string) => p.prices[n] / Number(n);
  const savePct = (p: any, n: string) => (p.prices['3'] && n !== '3' ? Math.round((1 - perMonth(p, n) / perMonth(p, '3')) * 100) : 0);
  const send = a.form(async () => { await post('/license/requests', { planId: plan.id, months: Number(m), ...(ref ? { paymentRef: ref } : {}), ...(note ? { note } : {}) }); setRef(''); setNote(''); d.reload(); say(t('requestSent')); onChanged?.(); });
  const copy = () => { void navigator.clipboard?.writeText(paymentInstructions).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }); };
  return <>{toast}
    <section className="plans-wrap"><h2>{x.choose}</h2>
      {plans.length === 0 ? <div className="mute">{t('noPaymentInfo')}</div> : <>
        <div className="seg" role="group" aria-label={t('chooseDuration')}>{durations.map((n) => <button key={n} aria-pressed={m === n} onClick={() => setMonths(n)}>{label(n)}{plan && savePct(plan, n) > 0 && <small className="savetag"> −{savePct(plan, n)}%</small>}</button>)}</div>
        <div className="plangrid">{plans.map((p, i) => { const on = p.id === plan.id; const price = p.prices[m] ?? p.prices[durations[0]]; const best = i === plans.length - 1 && plans.length > 1;
          return <button key={p.id} className={`plancard${on ? ' on' : ''}`} aria-pressed={on} onClick={() => setPlanId(p.id)}>{best && <span className="planbest">{x.best}</span>}
            <b className="planname">{p.name}</b><span className="planprice money">{money(price, p.currency, lang)}</span><span className="mute small">{money(Math.round(price / Number(m)), p.currency, lang)} {x.perMonth}</span>
            <ul className="planfeat"><li>✓ {p.maxUsers} {x.seats}</li>{p.features?.masterNode && <li>✓ {x.masterNode}</li>}{p.features?.storageGb ? <li>✓ {p.features.storageGb} GB {x.storage}</li> : null}</ul></button>; })}</div></>}
    </section>
    <div className="card stack licx-pay"><h3>{x.step2}</h3>
      {pending ? <div className="banner info" role="status">{t('REQUESTED')}: {pending.planName} · {label(String(pending.months))} · {money(pending.priceMinor, pending.currency, lang)}</div>
        : plan && <form className="stack" onSubmit={send}>
          <div className="row" style={{ alignItems: 'stretch' }}><div className="card" style={{ whiteSpace: 'pre-wrap', flex: 1 }}><b>{t('payHow')}</b><div className="mute">{paymentInstructions || t('noPaymentInfo')}</div>{paymentInstructions && <button type="button" className="btn sm" onClick={copy}>{copied ? x.copied : x.copy}</button>}</div>
            <div className="kpi card" style={{ minWidth: 190 }}><span className="l">{x.total}</span><span className="v money" data-testid="total-to-pay">{money(plan.prices[m], plan.currency, lang)}</span><span className="s">{plan.name} · {label(m)}</span></div></div>
          <h3>{x.step3}</h3>
          <div className="grid2"><label className="field"><span>{t('paymentRefLbl')}</span><input value={ref} onChange={(e) => setRef(e.target.value)} maxLength={120} dir="ltr" /></label>
            <label className="field"><span>{t('requestNoteLbl')}</span><input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} /></label></div>
          {a.error && <div className="banner bad" role="alert">{a.error}</div>}
          <div className="row wrap"><button className="btn primary" disabled={a.busy} data-testid="send-request">{t('sendRequest')}</button>{supportContact && <span className="mute small">{x.help} <b dir="ltr">{supportContact}</b></span>}</div></form>}
      {pending && <div><button className="btn sm" disabled={a.busy} onClick={() => a.run(async () => { await post(`/license/requests/${pending.id}/cancel`); d.reload(); })}>{t('cancelRequest')}</button></div>}
      <div className="mute small">🔒 {x.secure}</div>
      {requests.length > 0 && <><h3 className="small mute">{t('myRequests')}</h3><div className="timeline">{requests.map((r) => <div key={r.id} className="tl"><i className={`tl-dot ${r.status}`} /><div><b>{r.planName}</b> · {label(String(r.months))} · <span className="money">{money(r.priceMinor, r.currency, lang)}</span><div className="mute small">{new Date(r.createdAt ?? r.created_at ?? Date.now()).toLocaleDateString()} · <Badge tone={r.status === 'APPROVED' ? 'ok' : r.status === 'PENDING' ? 'warn' : 'bad'}>{statusLbl(r.status)}</Badge></div></div></div>)}</div></>}
    </div></>;
}
