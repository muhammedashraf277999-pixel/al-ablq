import { useState } from 'react';
import { Link } from 'react-router-dom';
import { get, patch, post } from '../api';
import { useI18n } from '../i18n';
import { Badge, Skeleton, fmtDate, statusTone, useAction, useLoad, useToast } from '../ui';

const DAYS = [0, 7, 14, 30, 60, 90, 180, 365];

/** How long each Master Node keeps its local backup copies (0 = off). The node applies the change within minutes; it also reports its newest copy. */
export function NodeBackups() {
  const { t, lang } = useI18n(); const a = useAction(); const [toast, say] = useToast(); const d = useLoad(() => get('/admin/nodes').catch(() => ({ nodes: [] })), []);
  const nodes: any[] = (d.data?.nodes ?? []).filter((n: any) => n.status !== 'REVOKED'); const label = (n: number) => (n === 0 ? t('nodeBkOff') : t('nodeBkDays', { n }));
  return <div className="card stack" data-testid="node-backups">{toast}<h3>{t('nodeBkTitle')}</h3><div className="mute small">{t('nodeBkHint')}</div>{a.error && <div className="banner bad" role="alert">{a.error}</div>}
    {nodes.length === 0 ? <div className="mute">{t('nodeBkNone')}</div> : nodes.map((n) => <div className="row wrap" key={n.id} style={{ gap: 12, alignItems: 'center' }}>
      <div style={{ flex: 1, minWidth: 180 }}><b>{n.name}</b><div className="mute small">{t('nodeBkLast')}: {n.backupLastAt ? fmtDate(n.backupLastAt, lang) : '—'} · {n.backupCount} · {(n.backupBytes / 1048576).toFixed(1)} MB</div></div>
      <label className="small">{t('nodeBkKeep')} <select value={n.backupDays} disabled={a.busy} aria-label={t('nodeBkKeep')} onChange={(e) => a.run(async () => { await patch(`/admin/nodes/${n.id}`, { backupDays: Number(e.target.value) }); d.reload(); say(t('savedOk')); })}>{DAYS.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select></label></div>)}</div>;
}

export function NodesPage() {
  const { t, lang } = useI18n(); const a = useAction(); const [toast, say] = useToast(); const [code, setCode] = useState<string | null>(null); const [days, setDays] = useState(30);
  const d = useLoad(() => get('/admin/nodes'), []);
  if (d.loading) return <><h1>{t('nodes')}</h1><Skeleton rows={3} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const act = (id: string, what: 'approve' | 'revoke') => a.run(async () => { await post(`/admin/nodes/${id}/${what}`); d.reload(); say(t(what === 'approve' ? 'nodeApprove' : 'nodeRevoke')); });
  return (
    <>
      {toast}<h1>{t('nodes')}</h1>
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}
      {!d.data.enabled && <div className="banner warn" role="status">{t('nodeNotInPlan')} <Link to="/license">{t('license')}</Link></div>}
      <div className="card stack"><p className="mute">{t('nodeCodeHelp')}</p>
        <label className="small">{t('nodeBkKeep')} <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label={t('nodeBkKeep')}>{DAYS.map((x) => <option key={x} value={x}>{x === 0 ? t('nodeBkOff') : t('nodeBkDays', { n: x })}</option>)}</select></label>
        <div className="row"><button className="btn primary" disabled={a.busy || !d.data.enabled} onClick={() => a.run(async () => setCode((await post('/admin/nodes/enrollment-codes', { backupDays: days })).code))}>{t('nodeCode')}</button>
          {code && <code dir="ltr" data-testid="node-code" style={{ userSelect: 'all' }}>{code}</code>}</div></div>
      <div className="card"><table><tbody>{d.data.nodes.length === 0 ? <tr><td className="mute">{t('empty')}</td></tr> : d.data.nodes.map((n: any) => (
        <tr key={n.id}><td><b>{n.name}</b><div className="mute small" dir="ltr">{t('fingerprint')}: {n.fingerprint}</div></td><td><Badge tone={statusTone(n.status) ?? (n.status === 'PENDING' ? 'warn' : undefined)}>{t(n.status as any)}</Badge></td>
          <td className="mute small">{t('lastSeen')}: {n.lastSeenAt ? fmtDate(n.lastSeenAt, lang) : '—'}</td>
          <td className="row">{n.status === 'PENDING' && <button className="btn sm primary" disabled={a.busy} onClick={() => act(n.id, 'approve')}>{t('nodeApprove')}</button>}
            {n.status !== 'REVOKED' && <button className="btn sm danger" disabled={a.busy} onClick={() => act(n.id, 'revoke')}>{t('nodeRevoke')}</button>}</td></tr>))}</tbody></table></div>
      <NodeBackups />
    </>
  );
}
