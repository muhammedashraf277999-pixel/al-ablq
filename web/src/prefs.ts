import { useEffect, useState } from 'react';
import type { Lang } from './i18n';

// Per-viewer conveniences only (language, theme, accent, sidebar, digits, density): nothing sensitive is stored in the browser.
// accent / sidebar / digits left undefined mean "use my company's default".
export type Accent = 'gold' | 'emerald' | 'copper' | 'sapphire' | 'teal' | 'violet' | 'crimson' | 'navy';
export type Side = 'midnight' | 'forest' | 'wine' | 'slate' | 'ocean';
export type Digits = 'latin' | 'arabic';
export type Font = 'plex' | 'cairo' | 'tajawal' | 'almarai' | 'kufi';
export type FontSize = 'sm' | 'md' | 'lg';
export interface Prefs { lang: Lang; theme: 'auto' | 'light' | 'dark'; accent?: Accent; sidebar?: Side; digits?: Digits; font?: Font; fontSize: FontSize; density: 'comfy' | 'compact'; motion: 'on' | 'off' }
export interface Brand { accent?: Accent; sidebar?: Side; digits?: Digits; font?: Font; lang?: Lang; weekStart?: number }
const DEFAULT: Prefs = { lang: 'ar', theme: 'auto', density: 'comfy', fontSize: 'md', motion: 'on' };
const KEY = 'folio.prefs';
const read = (): Prefs => { try { return { ...DEFAULT, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return DEFAULT; } };

let brand: Brand = {}; let current: Prefs = DEFAULT;
export function apply(p: Prefs) {
  current = p; const r = document.documentElement;
  r.lang = p.lang; r.dir = p.lang === 'ar' ? 'rtl' : 'ltr';
  r.dataset.theme = p.theme === 'auto' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : p.theme;
  r.dataset.accent = p.accent ?? brand.accent ?? 'gold'; r.dataset.side = p.sidebar ?? brand.sidebar ?? 'midnight';
  r.dataset.digits = p.digits ?? brand.digits ?? 'latin'; r.dataset.density = p.density; r.dataset.motion = p.motion;
  r.dataset.font = p.font ?? brand.font ?? 'plex'; r.dataset.fs = p.fontSize;
}
/** Called once the company's defaults are known; re-applies so people without a personal choice get the company look. */
export function setBrandDefaults(b: Brand) { brand = b; apply(current); }
export function usePrefs() {
  const [p, setP] = useState<Prefs>(read);
  useEffect(() => { apply(p); try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private mode */ } }, [p]);
  return [p, (n: Partial<Prefs>) => setP((o) => { const m = { ...o, ...n }; for (const k of ['accent', 'sidebar', 'digits', 'font'] as const) if (m[k] === undefined) delete m[k]; return m; })] as const;
}
