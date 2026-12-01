import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { ApiError, NetworkError, get, post } from './api';
import { useI18n } from './i18n';
import * as store from './offline';
import { sessionDead, setOnline, signOutCleanup } from './sync';

export interface Me {
  support?: { mode: 'READ' | 'EDIT'; expiresAt: string } | null;
  usage?: { seats: number } | null;
  system?: { announcement: { text: string; level: 'info' | 'warn' | 'bad' } | null; maintenance: { on: boolean; message: string }; flags: Record<string, boolean> };
  user: { id: string; fullName: string; email: string; jobTitle?: string | null; department?: string | null; isOwner: boolean; totpEnabled: boolean; avatarVersion: number | null };
  scope: 'full' | 'enroll_2fa'; permissions: Record<string, string[]>;
  license: { state: 'ACTIVE' | 'EXPIRING' | 'READ_ONLY' | 'LOCKED'; expiresAt: string | null; readOnlyUntil: string | null; daysLeft: number | null; maxUsers: number; planName: string | null };
}
interface AuthState { me: Me | null | undefined; reload: () => Promise<Me | null>; logout: () => Promise<boolean>; can: (screen: string, act: string) => boolean }
const Ctx = createContext<AuthState>(null as unknown as AuthState);
export const useAuth = () => useContext(Ctx);

const DEAD = new Set(['SESSION_REVOKED', 'ACCOUNT_DISABLED', 'TENANT_SUSPENDED']);
export function AuthProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined = still loading
  const reload = useCallback(async () => {
    try {
      const m = await get<Me>('/auth/me'); setMe(m); setOnline(true);
      await store.ensureOwner(m.user.id); await store.kvSet('me', m); // cached profile lets the app start with no network
      return m;
    } catch (e) {
      if (e instanceof NetworkError) { setOnline(false); const c = await store.kvGet<Me>('me'); setMe(c ?? null); return c ?? null; }
      if (e instanceof ApiError && (e.status === 401 || e.status === 403 || e.status === 402)) { if (DEAD.has(e.code)) await store.wipe(); setMe(null); return null; }
      throw e;
    }
  }, []);
  useEffect(() => {
    (async () => {
      if (localStorage.getItem('folio.pendingLogout')) { // signed out while offline: finish revoking the server session first
        try { await post('/auth/logout'); localStorage.removeItem('folio.pendingLogout'); } catch (e) { if (e instanceof NetworkError) { setMe(null); return; } localStorage.removeItem('folio.pendingLogout'); }
      }
      await reload();
    })().catch(() => setMe(null));
  }, [reload]);
  // Permissions, licence state, name and photo can change from elsewhere (an admin, the licence studio): re-read them whenever anything changes.
  useEffect(() => { let t: ReturnType<typeof setTimeout>; const h = () => { clearTimeout(t); t = setTimeout(() => { void reload().catch(() => {}); }, 800); }; window.addEventListener('folio:changed', h); return () => { clearTimeout(t); window.removeEventListener('folio:changed', h); }; }, [reload]);
  useEffect(() => { const h = () => setMe(null); sessionDead.addEventListener('dead', h); sessionDead.addEventListener('expired', h); return () => { sessionDead.removeEventListener('dead', h); sessionDead.removeEventListener('expired', h); }; }, []);
  const logout = useCallback(async () => {
    if (!(await signOutCleanup((m) => window.confirm(m), (n) => t('unsavedLogout', { n })))) return false;
    try { await post('/auth/logout'); } catch (e) { if (e instanceof NetworkError) localStorage.setItem('folio.pendingLogout', '1'); }
    setMe(null); return true;
  }, [t]);
  const can = (screen: string, act: string) => !!me && (me.user.isOwner || (me.permissions[screen] ?? []).includes(act));
  return <Ctx.Provider value={{ me, reload, logout, can }}>{children}</Ctx.Provider>;
}
