import { createContext, useContext, type ReactNode } from 'react';
import { get } from './api';
import { useI18n } from './i18n';
import { useLoad } from './ui';

export interface Item { id: string; label: string; labelEn?: string }
export type Lists = Record<string, Item[]>;
const Ctx = createContext<{ lists: Lists; reload: () => void }>({ lists: {}, reload: () => {} });

/** The company's editable option lists (phases, specialties, types...). Records store item ids, so renaming an item renames it everywhere. */
export function ListsProvider({ children }: { children: ReactNode }) {
  const d = useLoad(() => get('/lists').catch(() => ({ lists: {} })) as Promise<{ lists: Lists }>, []);
  return <Ctx.Provider value={{ lists: d.data?.lists ?? {}, reload: d.reload }}>{children}</Ctx.Provider>;
}
export function useLists() {
  const { lang } = useI18n(); const c = useContext(Ctx);
  const text = (i: Item) => (lang === 'en' && i.labelEn ? i.labelEn : i.label);
  return { ...c, items: (key: string) => c.lists[key] ?? [], label: (key: string, id?: string | null) => (id ? (c.lists[key]?.find((i) => i.id === id) ? text(c.lists[key].find((i) => i.id === id)!) : id) : ''), text };
}
