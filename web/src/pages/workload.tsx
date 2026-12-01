import { Link } from 'react-router-dom';
import { get } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Skeleton, useLoad } from '../ui';
import { Progress } from './projects';

const D = { ar: { title: 'فريق العمل', add: 'عضو جديد', util: 'نسبة الإشغال', projects: 'مشاريع', hint: 'الإشغال = ساعات آخر 28 يوماً من 160 ساعة. الأحمر يعني حملاً زائداً.', empty: 'لا أعضاء بعد' }, en: { title: 'Team workload', add: 'New member', util: 'Utilization', projects: 'projects', hint: 'Utilization = hours in the last 28 days out of 160. Red means overloaded.', empty: 'No members yet' } };
export function WorkloadPage() {
  const { lang } = useI18n(); const x = D[lang]; const { can } = useAuth(); const d = useLoad(() => get('/team/workload'), []);
  if (d.loading) return <><h1>{x.title}</h1><Skeleton rows={3} /></>;
  const m = (d.data?.members ?? []) as any[];
  return <><div className="row"><h1 style={{ flex: 1 }}>{x.title}</h1>{can('users', 'create') && <Link className="btn primary" to="/team?tab=add">+ {x.add}</Link>}</div><div className="mute small">{x.hint}</div>
    {m.length === 0 ? <div className="card mute">{x.empty}</div> : <div className="cards">{m.map((p) => <div className="card pcard" key={p.id}>
      <div className="row"><span className="avatar lg" style={{ width: 52, height: 52, fontSize: 20 }}>{p.avatarVersion ? <img className="avatar" style={{ width: 52, height: 52 }} alt="" src={`/api/users/${p.id}/avatar?v=${p.avatarVersion}`} /> : p.fullName.slice(0, 1)}</span>
        <div style={{ flex: 1 }}><b>{p.fullName}</b><div className="mute small">{p.jobTitle ?? ''}</div></div></div>
      <div className="row small"><span className="mute">{x.util}</span><span style={{ flex: 1 }} /><b className="num" style={{ color: p.utilizationPct > 100 ? 'var(--bad)' : p.utilizationPct > 85 ? 'var(--warn)' : undefined }}>{p.utilizationPct}%</b></div>
      <Progress pct={Math.min(100, p.utilizationPct)} /><div className="mute small">{p.projects} {x.projects}</div></div>)}</div>}</>;
}
