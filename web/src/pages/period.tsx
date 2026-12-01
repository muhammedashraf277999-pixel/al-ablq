import { useState } from 'react';
import { get, post } from '../api';
import { useI18n } from '../i18n';
import { Field, useAction, useLoad } from '../ui';

export function PeriodCard() {
  const { t } = useI18n(); const a = useAction(); const d = useLoad(() => get('/ledger/period'), []); const [day, setDay] = useState('');
  return <div className="card stack"><h3>{t('closeBooks')}</h3>
    <div className="mute">{t('lockedThrough')}: <b dir="ltr">{d.data?.lockedThrough ?? '—'}</b></div>
    {a.error && <div className="banner bad" role="alert">{a.error}</div>}
    <form className="row" onSubmit={a.form(async () => { await post('/ledger/period/close', { through: day }); setDay(''); d.reload(); })}>
      <Field label={t('closeThrough')}><input type="date" value={day} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDay(e.target.value)} required /></Field>
      <button className="btn" disabled={a.busy || !day}>{t('closeBooks')}</button></form></div>;
}
