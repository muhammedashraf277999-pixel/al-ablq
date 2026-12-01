import { useRef } from 'react';
import { del, downloadUrl, get, uploadDocument } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Skeleton, fmtDate, useAction, useLoad, useToast } from '../ui';

const size = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;

export function DocumentsPage() {
  const { t, lang } = useI18n(); const { can } = useAuth(); const a = useAction(); const [toast, say] = useToast(); const input = useRef<HTMLInputElement>(null);
  const d = useLoad(() => get('/documents'), []);
  if (d.loading) return <><h1>{t('documents')}</h1><Skeleton rows={3} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const pct = d.data.quotaBytes ? Math.min(100, (d.data.usedBytes / d.data.quotaBytes) * 100) : 0;
  const send = (files: FileList | null) => a.run(async () => { for (const f of Array.from(files ?? [])) await uploadDocument(f); if (input.current) input.current.value = ''; d.reload(); say(t('upload')); });
  return (
    <>
      {toast}<h1>{t('documents')}</h1>
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}
      <div className="card stack">
        <div className="small mute">{t('storageUsed')}: {size(d.data.usedBytes)}{d.data.quotaBytes ? ` / ${size(d.data.quotaBytes)}` : ''}</div>
        <div role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} style={{ height: 6, borderRadius: 3, background: 'var(--line, #ddd)' }}><div style={{ width: `${pct}%`, height: '100%', borderRadius: 3, background: 'var(--accent, #3b6)' }} /></div>
        {can('documents', 'create') && <div><input ref={input} type="file" multiple hidden onChange={(e) => void send(e.target.files)} /><button className="btn primary" disabled={a.busy} onClick={() => input.current?.click()}>{a.busy ? t('uploading') : t('upload')}</button></div>}
      </div>
      <div className="card"><table><tbody>{d.data.documents.length === 0 ? <tr><td className="mute">{t('empty')}</td></tr> : d.data.documents.map((x: any) => (
        <tr key={x.id}><td>{x.name}</td><td className="num mute">{size(x.sizeBytes)}</td><td className="num mute">{fmtDate(x.createdAt, lang)}</td>
          <td className="row"><a className="btn sm" href={downloadUrl(x.id)} download>{t('download')}</a>
            {can('documents', 'delete') && <button className="btn sm danger" disabled={a.busy} onClick={() => a.run(async () => { await del(`/documents/${x.id}`); d.reload(); })}>{t('delete')}</button>}</td></tr>))}</tbody></table></div>
    </>
  );
}
