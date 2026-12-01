import { useSyncExternalStore } from 'react';
import { ApiError, NetworkError, get, post, uuidv7 } from './api';
import * as store from './offline';

export interface Changes { clients: any[]; projects: any[]; timeEntries: any[]; expenses: any[] }
export interface SyncState { online: boolean; pending: number; conflicts: number; rejected: number; flushing: boolean; blocked: string | null }
export interface Conflict { op: any; serverVersion: number; record: any }
export interface Rejected { op: any; code: string }

let state: SyncState = { online: typeof navigator === 'undefined' ? true : navigator.onLine, pending: 0, conflicts: 0, rejected: 0, flushing: false, blocked: null };
const subs = new Set<() => void>();
const set = (p: Partial<SyncState>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };
export const useSyncState = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);
export const setOnline = (online: boolean) => { if (online !== state.online) set({ online }); };

export async function refreshCounts() {
  const [pending, c, r] = await Promise.all([store.outboxCount(), store.kvGet<Conflict[]>('conflicts'), store.kvGet<Rejected[]>('rejected')]);
  set({ pending, conflicts: c?.length ?? 0, rejected: r?.length ?? 0 });
}

// ---- optimistic view: cached server state + the operations still waiting in the outbox ----
const LIST = { client: 'clients', project: 'projects', time_entry: 'timeEntries', expense: 'expenses' } as const;
const NEXT: Record<string, string> = { submit: 'SUBMITTED', approve: 'APPROVED', reject: 'REJECTED', start: 'ACTIVE', hold: 'ON_HOLD', resume: 'ACTIVE', complete: 'DONE', cancel: 'CANCELLED' };
export function applyOps(ch: Changes, ops: any[], userId: string): Changes {
  for (const op of ops) {
    const list = ch[LIST[op.entity as keyof typeof LIST]]; const i = list.findIndex((x) => x.id === op.id); const cur = i >= 0 ? list[i] : null;
    if (op.op === 'create' && !cur) list.push({ id: op.id, version: 1, pending: true, deletedAt: null, status: op.entity === 'project' ? 'PLANNED' : op.entity === 'client' ? undefined : 'DRAFT', userId, ...op.data });
    else if (cur && op.op === 'update') list[i] = { ...cur, ...op.data, version: cur.version + 1, pending: true };
    else if (cur && op.op === 'delete') list[i] = { ...cur, deletedAt: 'pending', version: cur.version + 1, pending: true };
    else if (cur && op.op === 'transition') list[i] = { ...cur, status: NEXT[op.action] ?? cur.status, version: cur.version + 1, pending: true };
  }
  return ch;
}

export async function loadChanges(): Promise<Changes & { stale: boolean }> {
  let ch: Changes; let stale = false;
  try { ch = (await get<{ changes: Changes }>('/sync/changes')).changes; await store.kvSet('changes', ch); setOnline(true); }
  catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    setOnline(false); const cached = await store.kvGet<Changes>('changes'); if (!cached) throw e; ch = cached; stale = true;
  }
  const pend = await store.outboxAll(); const owner = (await store.currentOwner()) ?? '';
  return { ...applyOps(structuredClone(ch), pend.map((p) => p.op), owner), stale };
}

/** Sends operations now when possible; otherwise (or when older operations are still queued, to keep their order) queues them. */
export async function submit(ops: any[]): Promise<any[]> {
  if ((await store.outboxCount()) === 0 && navigator.onLine !== false) {
    try { const r = await post<{ results: any[] }>('/sync', { ops }); setOnline(true); return r.results; }
    catch (e) { if (!(e instanceof NetworkError)) throw e; setOnline(false); }
  }
  for (const o of ops) await store.outboxAdd(o);
  await refreshCounts(); void flush();
  return ops.map((o) => ({ opId: o.opId, status: 'QUEUED' }));
}

export const sessionDead = new EventTarget();
const DEAD = new Set(['SESSION_REVOKED', 'ACCOUNT_DISABLED', 'TENANT_SUSPENDED']);

export function flush(): Promise<void> {
  const go = () => runFlush();
  return navigator.locks ? (navigator.locks.request('folio-flush', { ifAvailable: true }, async (l) => { if (l) await go(); }) as Promise<void>) : go();
}
async function runFlush() {
  set({ flushing: true });
  try {
    for (;;) {
      const items = await store.outboxAll(); if (items.length === 0) break;
      const batch = items.slice(0, 50);
      let results: any[];
      try { results = (await post<{ results: any[] }>('/sync', { ops: batch.map((i) => i.op) })).results; setOnline(true); set({ blocked: null }); }
      catch (e) {
        if (e instanceof NetworkError) { setOnline(false); break; }
        if (e instanceof ApiError) {
          if (DEAD.has(e.code)) { await store.wipe(); sessionDead.dispatchEvent(new Event('dead')); }
          else if (e.status === 401) sessionDead.dispatchEvent(new Event('expired')); // keep the queue: the same user can sign in again
          else set({ blocked: e.code });                                           // e.g. LICENSE_READ_ONLY: keep the queue
        }
        break;
      }
      const conflicts = (await store.kvGet<Conflict[]>('conflicts')) ?? []; const rejected = (await store.kvGet<Rejected[]>('rejected')) ?? [];
      batch.forEach((it, n) => { const r = results[n];
        if (r?.status === 'CONFLICT') conflicts.push({ op: it.op, serverVersion: r.serverVersion, record: r.record });
        else if (r?.status === 'REJECTED' || !r) rejected.push({ op: it.op, code: r?.error?.code ?? 'UNKNOWN' }); });
      await store.kvSet('conflicts', conflicts); await store.kvSet('rejected', rejected);
      await store.outboxRemove(batch.map((i) => i.seq));
    }
  } finally { set({ flushing: false }); await refreshCounts(); }
}

/** Conflict: keep the server's version (drop mine) or re-apply my change on top of it. */
export async function resolveConflict(opId: string, choice: 'server' | 'mine') {
  const list = (await store.kvGet<Conflict[]>('conflicts')) ?? []; const c = list.find((x) => x.op.opId === opId); if (!c) return;
  await store.kvSet('conflicts', list.filter((x) => x.op.opId !== opId));
  if (choice === 'mine') await store.outboxAdd({ ...c.op, opId: uuidv7(), baseVersion: c.serverVersion });
  await refreshCounts(); if (choice === 'mine') await flush();
}
export async function dismissRejected(opId: string) { await store.kvSet('rejected', ((await store.kvGet<Rejected[]>('rejected')) ?? []).filter((x) => x.op.opId !== opId)); await refreshCounts(); }
export const listConflicts = async () => (await store.kvGet<Conflict[]>('conflicts')) ?? [];
export const listRejected = async () => (await store.kvGet<Rejected[]>('rejected')) ?? [];

/** Always called on sign-out. Returns false if the user backs out because of unsynced changes. */
export async function signOutCleanup(confirmFn: (msg: string) => boolean, msg: (n: number) => string): Promise<boolean> {
  const n = await store.outboxCount();
  if (n > 0 && !confirmFn(msg(n))) return false;
  await store.wipe(); await refreshCounts(); return true;
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { setOnline(true); void flush(); });
  window.addEventListener('offline', () => setOnline(false));
  setInterval(() => { if (navigator.onLine !== false) void flush(); }, 30_000);
  void refreshCounts().catch(() => {});
}
