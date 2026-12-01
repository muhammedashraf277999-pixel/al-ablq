import { useState } from 'react';
import { Link } from 'react-router-dom';
import { get, patch, post } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Badge, Field, Skeleton, fmtDate, useAction, useLoad, useToast } from '../ui';

export function TasksPage() {
  const { t, lang } = useI18n(); const { me, can } = useAuth(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(async () => {
    const [tasks, notes, dir] = await Promise.all([get('/tasks'), get('/notifications'), can('projects', 'edit') ? get('/directory').catch(() => ({ users: [] })) : { users: [] }]);
    return { tasks: tasks.tasks as any[], notes, users: (dir as any).users as any[] };
  }, []);
  const [f, setF] = useState({ title: '', assigneeId: '', dueOn: '' });
  if (d.loading) return <><h1>{t('tasks')}</h1><Skeleton rows={4} /></>;
  if (!d.data) return <div className="banner bad">{t('genericError')}</div>;
  const { tasks, notes, users } = d.data; const name = (id: string) => users.find((u) => u.id === id)?.fullName ?? (id === me?.user.id ? me.user.fullName : '');
  const add = a.form(async () => { await post('/tasks', { title: f.title, ...(f.assigneeId ? { assigneeId: f.assigneeId } : {}), ...(f.dueOn ? { dueOn: f.dueOn } : {}) }); setF({ title: '', assigneeId: '', dueOn: '' }); d.reload(); say(t('save')); });
  const setStatus = (id: string, status: string) => a.run(async () => { await patch(`/tasks/${id}`, { status }); d.reload(); });
  return (
    <>
      {toast}<h1>{t('tasks')}</h1>
      {a.error && <div className="banner bad" role="alert">{a.error}</div>}
      <form className="card stack" onSubmit={add} aria-label={t('newTask')}>
        <h3>{t('newTask')}</h3>
        <div className="grid2"><Field label={t('tasks')}><input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} required minLength={2} maxLength={200} /></Field>
          {users.length > 0 && <Field label={t('assignTo')}><select value={f.assigneeId} onChange={(e) => setF({ ...f, assigneeId: e.target.value })}><option value="">—</option>{users.filter((u) => u.status === undefined || u.status === 'ACTIVE').map((u) => <option key={u.id} value={u.id}>{u.fullName}</option>)}</select></Field>}
          <Field label={t('dueDate')}><input type="date" value={f.dueOn} onChange={(e) => setF({ ...f, dueOn: e.target.value })} /></Field></div>
        <div><button className="btn primary" disabled={a.busy}>{t('create')}</button></div>
      </form>
      <div className="card"><table><tbody>{tasks.length === 0 ? <tr><td className="mute">{t('empty')}</td></tr> : tasks.map((x) => (
        <tr key={x.id}><td style={{ textDecoration: x.status === 'DONE' ? 'line-through' : undefined }}>{x.title}<div className="mute small">{name(x.assigneeId)}</div></td><td className="num mute">{x.dueOn ? fmtDate(x.dueOn, lang) : ''}</td>
          <td><Badge tone={x.status === 'DONE' ? 'ok' : 'info'}>{t(x.status === 'DONE' ? 'DONE' : 'OPEN')}</Badge></td>
          <td>{x.status === 'OPEN' ? <button className="btn sm primary" disabled={a.busy} onClick={() => setStatus(x.id, 'DONE')}>{t('markDone')}</button> : <button className="btn sm" disabled={a.busy} onClick={() => setStatus(x.id, 'OPEN')}>{t('reopen')}</button>}</td></tr>))}</tbody></table></div>
      <div className="card"><div className="row"><h3 style={{ flex: 1 }}>{t('notifications')}</h3>{notes.unread > 0 && <button className="btn sm" onClick={() => a.run(async () => { await post('/notifications/read', {}); d.reload(); })}>{t('markRead')}</button>}</div>
        {notes.notifications.length === 0 ? <div className="mute">{t('noNotifs')}</div> : <table><tbody>{notes.notifications.map((n: any) => (
          <tr key={n.id} style={{ fontWeight: n.read ? 400 : 700 }}><td>{n.link ? <Link to={n.link}>{n.title}</Link> : n.title}{n.body && <div className="mute small">{n.body}</div>}</td><td className="num mute">{fmtDate(n.createdAt, lang)}</td></tr>))}</tbody></table>}</div>
    </>
  );
}
