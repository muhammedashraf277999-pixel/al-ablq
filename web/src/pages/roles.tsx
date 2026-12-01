// Roles and permissions: a matrix per role (screens x actions). The server stops anyone granting more than they hold.
import { useState } from 'react';
import { api, del, get, patch, uuidv7 } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { Badge, Field, Skeleton, useAction, useLoad, useToast } from '../ui';

const SCREENS = ['users', 'roles', 'audit', 'license', 'settings', 'clients', 'projects', 'time', 'expenses', 'attendance', 'documents', 'ledger', 'billing', 'finance', 'payroll'] as const;
const ACTIONS = ['view', 'create', 'edit', 'delete', 'export'] as const;
const T = {
  ar: { users: 'الفريق', roles: 'الأدوار', audit: 'سجل التدقيق', license: 'الاشتراك', settings: 'الإعدادات', clients: 'العملاء', projects: 'المشاريع', time: 'الوقت', expenses: 'المصروفات', attendance: 'الحضور', documents: 'المستندات', ledger: 'دفتر الأستاذ', billing: 'الفواتير', finance: 'المالية', payroll: 'الرواتب',
    view: 'عرض', create: 'إنشاء', edit: 'تعديل', delete: 'حذف', export: 'تصدير', newRole: 'دور جديد', roleName: 'اسم الدور', twofa: 'يتطلب مصادقة ثنائية', system: 'أساسي', save: 'حفظ', del: 'حذف الدور', hint: 'كل دور مجموعة صلاحيات. لا يمكنك منح صلاحية لا تملكها أنت. المالية والرواتب تتطلب مصادقة ثنائية دائماً.', screen: 'الشاشة', locked: 'غير متاحة لك', saved: 'تم الحفظ', preset: 'قوالب سريعة', readonly: 'قراءة فقط', all: 'كل الصلاحيات المتاحة لي', none: 'مسح الكل' },
  en: { users: 'Team', roles: 'Roles', audit: 'Audit log', license: 'Subscription', settings: 'Settings', clients: 'Clients', projects: 'Projects', time: 'Time', expenses: 'Expenses', attendance: 'Attendance', documents: 'Documents', ledger: 'Ledger', billing: 'Billing', finance: 'Finance', payroll: 'Payroll',
    view: 'View', create: 'Create', edit: 'Edit', delete: 'Delete', export: 'Export', newRole: 'New role', roleName: 'Role name', twofa: 'Requires two-factor', system: 'Built-in', save: 'Save', del: 'Delete role', hint: 'A role is a set of permissions. You cannot grant a permission you do not hold. Finance and payroll always require two-factor sign-in.', screen: 'Screen', locked: 'Not available to you', saved: 'Saved', preset: 'Quick presets', readonly: 'Read only', all: 'Everything I can grant', none: 'Clear all' },
};
type Perms = Record<string, string[]>;

function Matrix({ value, onChange, mine, isOwner, tt }: { value: Perms; onChange: (p: Perms) => void; mine: Record<string, string[]>; isOwner: boolean; tt: typeof T.ar }) {
  const has = (s: string, a: string) => (value[s] ?? []).includes(a); const may = (s: string, a: string) => isOwner || (mine[s] ?? []).includes(a);
  const toggle = (s: string, a: string) => { const cur = new Set(value[s] ?? []); cur.has(a) ? cur.delete(a) : cur.add(a); const next = { ...value, [s]: [...cur] }; if (!next[s].length) delete next[s]; onChange(next); };
  const preset = (k: 'read' | 'all' | 'none') => onChange(k === 'none' ? {} : Object.fromEntries(SCREENS.map((s) => [s, ACTIONS.filter((a) => (k === 'all' || a === 'view') && may(s, a))]).filter(([, v]) => (v as string[]).length)));
  return <div className="stack"><div className="row wrap"><span className="mute small">{tt.preset}:</span><button type="button" className="btn sm" onClick={() => preset('read')}>{tt.readonly}</button><button type="button" className="btn sm" onClick={() => preset('all')}>{tt.all}</button><button type="button" className="btn sm" onClick={() => preset('none')}>{tt.none}</button></div>
    <div style={{ overflowX: 'auto' }}><table><thead><tr><th>{tt.screen}</th>{ACTIONS.map((a) => <th key={a} className="num">{tt[a]}</th>)}</tr></thead><tbody>{SCREENS.map((s) => <tr key={s}><td>{tt[s]}</td>{ACTIONS.map((a) => <td key={a} className="num"><input type="checkbox" checked={has(s, a)} disabled={!may(s, a) && !has(s, a)} title={!may(s, a) ? tt.locked : undefined} aria-label={`${tt[s]} ${tt[a]}`} onChange={() => toggle(s, a)} /></td>)}</tr>)}</tbody></table></div></div>;
}

export function RolesTab({ onChanged }: { onChanged?: () => void }) {
  const { lang } = useI18n(); const tt = T[lang]; const { me } = useAuth(); const a = useAction(); const [toast, say] = useToast();
  const d = useLoad(() => get('/admin/roles'), []); const [sel, setSel] = useState<string | null>(null); const [draft, setDraft] = useState<{ name: string; permissions: Perms; requires2fa: boolean } | null>(null); const [creating, setCreating] = useState(false);
  if (!d.data) return <Skeleton rows={3} />;
  const roles = d.data.roles as { id: string; name: string; permissions: Perms; requires2fa: boolean; isSystem: boolean }[]; const mine = me?.permissions ?? {}; const owner = !!me?.user.isOwner;
  const open = (r: (typeof roles)[number]) => { setCreating(false); setSel(r.id); setDraft({ name: r.name, permissions: r.permissions, requires2fa: r.requires2fa }); };
  const cur = roles.find((r) => r.id === sel);
  const save = a.form(async () => { if (creating) await api('POST', '/admin/roles', draft, { 'idempotency-key': uuidv7() }); else await patch(`/admin/roles/${sel}`, { ...(cur && !cur.isSystem ? { name: draft!.name } : {}), permissions: draft!.permissions, requires2fa: draft!.requires2fa }); d.reload(); onChanged?.(); say(tt.saved); setCreating(false); if (creating) { setSel(null); setDraft(null); } });
  return <>{toast}<div className="mute small">{tt.hint}</div>{a.error && <div className="banner bad" role="alert">{a.error}</div>}
    <div className="grid2"><div className="card stack"><div className="row wrap">{roles.map((r) => <button key={r.id} className={`btn sm${sel === r.id ? ' primary' : ''}`} onClick={() => open(r)}>{r.name}{r.isSystem && <span className="mute small"> ·{tt.system}</span>}</button>)}
      <button className="btn sm" onClick={() => { setCreating(true); setSel(null); setDraft({ name: '', permissions: {}, requires2fa: false }); }}>+ {tt.newRole}</button></div></div></div>
    {draft && <form className="card stack" onSubmit={save}>
      <div className="grid2"><Field label={tt.roleName}><input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required minLength={2} maxLength={60} disabled={!creating && !!cur?.isSystem} /></Field>
        <Field label={tt.twofa}><input type="checkbox" checked={draft.requires2fa || !!draft.permissions.finance || !!draft.permissions.payroll} disabled={!!draft.permissions.finance || !!draft.permissions.payroll} onChange={(e) => setDraft({ ...draft, requires2fa: e.target.checked })} /></Field></div>
      <Matrix value={draft.permissions} onChange={(p) => setDraft({ ...draft, permissions: p })} mine={mine} isOwner={owner} tt={tt} />
      <div className="row"><button className="btn primary" disabled={a.busy}>{tt.save}</button>
        {!creating && cur && !cur.isSystem && <button type="button" className="btn danger" disabled={a.busy} onClick={() => a.run(async () => { await del(`/admin/roles/${cur.id}`); setSel(null); setDraft(null); d.reload(); onChanged?.(); })}>{tt.del}</button>}
        {cur?.requires2fa && <Badge tone="info">2FA</Badge>}</div></form>}
  </>;
}
