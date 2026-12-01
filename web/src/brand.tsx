import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { get } from './api';
import { setBrandDefaults } from './prefs';
import { useLoad } from './ui';

export interface Profile { displayName: string | null; vision: string | null; goals: string | null; settings: Record<string, any>; hasLogo: boolean; logoVersion: number }
const Ctx = createContext<{ profile: Profile | null; reload: () => void }>({ profile: null, reload: () => {} });
export const useBrand = () => useContext(Ctx);

/** Loads the company profile once after sign-in and applies its default look to everyone who has no personal choice. */
export function BrandProvider({ children }: { children: ReactNode }) {
  const d = useLoad(() => get('/settings/profile').catch(() => null) as Promise<Profile | null>, []);
  useEffect(() => { if (d.data) setBrandDefaults(d.data.settings ?? {}); }, [d.data]);
  return <Ctx.Provider value={{ profile: d.data ?? null, reload: d.reload }}>{children}</Ctx.Provider>;
}
