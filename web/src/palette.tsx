// Ctrl+K command palette (jump to any page, create things, find a project or client) and the first-run welcome tour.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from './i18n';
import { Icon } from './icons';
import { pull, live } from './pages/app';

const D = {
  ar: { ph: 'ابحث عن شاشة أو مشروع أو عميل، أو اكتب أمراً…', pages: 'الشاشات', actions: 'إجراءات سريعة', data: 'نتائج', none: 'لا نتائج', hint: '↑↓ للتنقل · Enter للفتح · Esc للإغلاق', search: 'بحث', newClient: 'عميل جديد', newProject: 'مشروع جديد', newPayment: 'دفعة جديدة', qr: 'رمز QR', lang: 'تبديل اللغة', project: 'مشروع', client: 'عميل',
    tourT: ['مرحباً بك في مهندس مانجر', 'ابدأ من «جديد»', 'ابحث بسرعة', 'اجعلها على ذوقك'], tourB: ['جولة سريعة (٣٠ ثانية) تعرّفك على أهم الأماكن.', 'من الزر الأعلى يمكنك إضافة عميل أو مشروع من أي شاشة دون مغادرتها.', 'اضغط Ctrl+K (أو Cmd+K) في أي وقت للبحث عن شاشة أو مشروع أو عميل أو لتنفيذ أمر.', 'من لوحة التحكم اضغط «تخصيص اللوحة»، ومن الإعدادات غيّر الألوان والخط والقوائم.'], next: 'التالي', skip: 'تخطي', done: 'ابدأ العمل', step: 'الخطوة' },
  en: { ph: 'Search a page, project or client, or type a command…', pages: 'Pages', actions: 'Quick actions', data: 'Results', none: 'No results', hint: '↑↓ move · Enter open · Esc close', search: 'Search', newClient: 'New client', newProject: 'New project', newPayment: 'New payment', qr: 'QR code', lang: 'Switch language', project: 'Project', client: 'Client',
    tourT: ['Welcome to Muhandes Manager', 'Start with “New”', 'Find anything fast', 'Make it yours'], tourB: ['A 30-second tour of the key places.', 'Add a client or project from any screen without leaving it.', 'Press Ctrl+K (or Cmd+K) any time to jump to a page, project or client, or run a command.', 'On the dashboard choose “Customise”; in Settings change colours, font and lists.'], next: 'Next', skip: 'Skip', done: 'Start working', step: 'Step' },
} as const;
type Cmd = { id: string; label: string; sub?: string; group: 'pages' | 'actions' | 'data'; icon?: string; run: () => void };

export function Palette({ pages, can, setLang }: { pages: { to: string; label: string; icon: string }[]; can: (s: string, a: string) => boolean; setLang: () => void }) {
  const { lang } = useI18n(); const x = D[lang]; const nav = useNavigate(); const [open, setOpen] = useState(false); const [q, setQ] = useState(''); const [i, setI] = useState(0);
  const [rows, setRows] = useState<{ projects: any[]; clients: any[] }>({ projects: [], clients: [] }); const input = useRef<HTMLInputElement>(null);
  useEffect(() => { const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); } }; const o = () => setOpen(true); window.addEventListener('keydown', k); window.addEventListener('folio:palette', o); return () => { window.removeEventListener('keydown', k); window.removeEventListener('folio:palette', o); }; }, []);
  useEffect(() => { if (!open) return; setQ(''); setI(0); setTimeout(() => input.current?.focus(), 0); void pull().then((d: any) => d && setRows({ projects: live(d.projects ?? []), clients: live(d.clients ?? []) })).catch(() => {}); }, [open]);
  const close = () => setOpen(false); const go = (to: string) => () => { close(); nav(to); }; const ev = (n: string, detail?: string) => () => { close(); window.dispatchEvent(new CustomEvent(n, { detail })); };
  const all = useMemo<Cmd[]>(() => [
    ...pages.map((p) => ({ id: 'p' + p.to, label: p.label, group: 'pages' as const, icon: p.icon, run: go(p.to) })),
    ...(can('clients', 'create') ? [{ id: 'a1', label: x.newClient, group: 'actions' as const, icon: 'team', run: ev('folio:quick', 'client') }] : []),
    ...(can('projects', 'create') ? [{ id: 'a2', label: x.newProject, group: 'actions' as const, icon: 'projects', run: ev('folio:quick', 'project') }] : []),
    ...(can('payments', 'create') ? [{ id: 'a3', label: x.newPayment, group: 'actions' as const, icon: 'payments', run: go('/payments?new=1') }] : []),
    { id: 'a4', label: x.qr, group: 'actions' as const, icon: 'qr', run: ev('folio:qr') }, { id: 'a5', label: x.lang, group: 'actions' as const, run: () => { close(); setLang(); } },
    ...rows.projects.map((p) => ({ id: 'pr' + p.id, label: p.name, sub: `${x.project} · ${p.code}`, group: 'data' as const, icon: 'projects', run: go('/projects/' + p.id) })),
    ...rows.clients.map((c) => ({ id: 'c' + c.id, label: c.name, sub: x.client, group: 'data' as const, icon: 'team', run: go('/projects') })),
  ], [pages, rows, lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = useMemo(() => { const n = q.trim().toLowerCase(); return (n ? all.filter((c) => (c.label + ' ' + (c.sub ?? '')).toLowerCase().includes(n)) : all.filter((c) => c.group !== 'data')).slice(0, 30); }, [all, q]);
  useEffect(() => setI(0), [q]);
  if (!open) return null;
  const onKey = (e: React.KeyboardEvent) => { if (e.key === 'Escape') close(); else if (e.key === 'ArrowDown') { e.preventDefault(); setI((v) => Math.min(v + 1, shown.length - 1)); } else if (e.key === 'ArrowUp') { e.preventDefault(); setI((v) => Math.max(v - 1, 0)); } else if (e.key === 'Enter' && shown[i]) shown[i].run(); };
  return <div className="sheet-back pal-back" onClick={close}><div className="pal" role="dialog" aria-modal="true" aria-label={x.search} onClick={(e) => e.stopPropagation()} onKeyDown={onKey}>
    <input ref={input} autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={x.ph} aria-label={x.search} role="combobox" aria-expanded="true" aria-controls="pal-list" />
    <div id="pal-list" role="listbox" className="pal-list">{shown.length === 0 ? <div className="mute pal-none">{x.none}</div> : shown.map((c, n) => <div key={c.id}>{(n === 0 || shown[n - 1].group !== c.group) && <div className="pal-h">{x[c.group]}</div>}
      <button role="option" aria-selected={n === i} className="pal-i" onMouseEnter={() => setI(n)} onClick={c.run}>{c.icon && <Icon name={c.icon} size={16} />}<span>{c.label}</span>{c.sub && <small className="mute">{c.sub}</small>}</button></div>)}</div>
    <div className="pal-f mute small">{x.hint}</div></div></div>;
}

export function Tour({ userId }: { userId: string }) {
  const { lang } = useI18n(); const x = D[lang]; const key = 'folio.tour.' + userId;
  const [n, setN] = useState(() => { try { return localStorage.getItem(key) ? -1 : 0; } catch { return -1; } });
  if (n < 0) return null; const end = () => { try { localStorage.setItem(key, '1'); } catch { /* private mode: it will show again, harmless */ } setN(-1); };
  const last = x.tourT.length - 1; const art = ['\u2728', '\uff0b', '\u2315', '\u25d0'];
  return <div className="sheet-back pal-back"><div className="pal tour" role="dialog" aria-modal="true" aria-label={x.tourT[n]}>
    <div className="tour-bar" aria-hidden="true"><i style={{ width: `${((n + 1) / (last + 1)) * 100}%` }} /></div>
    <div className="tour-step" key={n}><div className="tour-art" aria-hidden="true">{art[n] ?? art[0]}</div>
      <div className="mute small">{x.step} {n + 1} / {last + 1}</div><h3>{x.tourT[n]}</h3><p>{x.tourB[n]}</p></div>
    <div className="row"><div className="tour-dots" aria-hidden="true">{x.tourT.map((_: string, i: number) => <i key={i} className={i === n ? 'on' : i < n ? 'past' : ''} />)}</div><span className="grow" />
      {n < last && <button className="btn ghost" onClick={end}>{x.skip}</button>}<button className="btn primary" autoFocus onClick={() => (n >= last ? end() : setN(n + 1))}>{n >= last ? x.done : x.next}</button></div></div></div>;
}
