// Encrypted local storage for offline work. Everything sensitive (cached records, queued operations, the cached profile)
// is sealed with AES-256-GCM under a NON-EXTRACTABLE CryptoKey that lives in the same IndexedDB. This keeps data unreadable
// to casual inspection, backups and copied files; it does not stop script running in this origin (that is the CSP's job) or an
// attacker who controls the whole browser profile. Everything is wiped on logout, suspension and when another user signs in.
const DB = 'folio-offline-v1';

function openDb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('keys'); d.createObjectStore('kv'); d.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true }); };
    r.onsuccess = () => {
      const d = r.result;
      d.onversionchange = () => { d.close(); dbP = null; keyP = null; }; // another tab is deleting the database (sign-out): let go so the delete can finish
      res(d);
    };
    r.onerror = () => rej(r.error);
  });
}
let dbP: Promise<IDBDatabase> | null = null; let keyP: Promise<CryptoKey> | null = null; let wiping: Promise<void> | null = null;
/** Nobody may open a connection while a wipe is in progress: an open connection would block the delete forever. */
const db = async () => { if (wiping) await wiping; return (dbP ??= openDb()); };
async function run<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void, retry = true): Promise<T | undefined> {
  const d = await db();
  try {
    return await new Promise((res, rej) => { const t = d.transaction(store, mode); const r = fn(t.objectStore(store)); t.oncomplete = () => res(r ? (r as IDBRequest<T>).result : undefined); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
  } catch (e) {
    if (retry && e instanceof DOMException && e.name === 'InvalidStateError') { dbP = null; keyP = null; return run(store, mode, fn, false); } // the connection was closed by a wipe: reopen once
    throw e;
  }
}
function key(): Promise<CryptoKey> {
  return (keyP ??= (async () => {
    const have = await run<CryptoKey>('keys', 'readonly', (s) => s.get('k'));
    if (have) return have;
    const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await run('keys', 'readwrite', (s) => { s.put(k, 'k'); });
    return k;
  })());
}
interface Sealed { iv: Uint8Array; ct: Uint8Array }
async function seal(v: unknown): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, ct: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), new TextEncoder().encode(JSON.stringify(v)))) };
}
async function open<T>(b: Sealed): Promise<T> { return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.iv as BufferSource }, await key(), b.ct as BufferSource))); }

export async function kvGet<T>(k: string): Promise<T | undefined> {
  const b = await run<Sealed>('kv', 'readonly', (s) => s.get(k)); if (!b) return undefined;
  try { return await open<T>(b); } catch { await wipe(); return undefined; } // unreadable (key lost or tampered): start clean
}
export async function kvSet(k: string, v: unknown) { const b = await seal(v); await run('kv', 'readwrite', (s) => { s.put(b, k); }); }
export async function outboxAdd(op: unknown) { const b = await seal(op); await run('outbox', 'readwrite', (s) => { s.add(b); }); }
export async function outboxAll(): Promise<{ seq: number; op: any }[]> {
  const rows = (await run<any[]>('outbox', 'readonly', (s) => s.getAll())) ?? [];
  const out: { seq: number; op: any }[] = [];
  for (const r of rows) { try { out.push({ seq: r.seq, op: await open(r) }); } catch { await wipe(); return []; } }
  return out;
}
export async function outboxRemove(seqs: number[]) { await run('outbox', 'readwrite', (s) => { for (const q of seqs) s.delete(q); }); }
export async function outboxCount() { return (await run<number>('outbox', 'readonly', (s) => s.count())) ?? 0; }

/** Deletes the whole database, key included. Anything still unsynced is gone. Safe to call concurrently with any other use. */
export function wipe(): Promise<void> {
  return (wiping ??= (async () => {
    try { // empty the stores first, so the data is gone even if another tab keeps the database from being deleted
      const d = await dbP; if (d) await new Promise<void>((res) => { const t = d.transaction(['kv', 'outbox', 'keys'], 'readwrite'); for (const n of ['kv', 'outbox', 'keys']) t.objectStore(n).clear(); t.oncomplete = t.onerror = t.onabort = () => res(); });
      d?.close();
    } catch { /* already closed */ }
    dbP = null; keyP = null;
    await Promise.race([new Promise<void>((res) => { const r = indexedDB.deleteDatabase(DB); r.onsuccess = r.onerror = () => res(); }), new Promise<void>((res) => setTimeout(res, 3000))]);
  })().finally(() => { wiping = null; }));
}

/** Data belongs to one user. A different user signing in on this device never sees (or sends) the previous user's data. */
export async function ensureOwner(userId: string) {
  const o = await kvGet<string>('owner');
  if (o && o !== userId) await wipe();
  if (o !== userId) await kvSet('owner', userId);
}
export const currentOwner = () => kvGet<string>('owner');
