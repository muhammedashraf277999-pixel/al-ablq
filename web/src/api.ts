import { kvGet, kvSet } from './offline';
/** fetch itself failed (offline, DNS, server unreachable): distinct from an HTTP error answer. */
export class NetworkError extends Error { constructor() { super('NETWORK'); } }
export class ApiError extends Error {
  constructor(public status: number, public code: string, public detail?: string) { super(code); }
}
const BASE = '/api';

// The CSRF token lives in a readable cookie (the session cookies themselves are HttpOnly and never touched by JS).
const csrf = () => decodeURIComponent(document.cookie.match(/(?:^|; )__Host-csrf=([^;]+)/)?.[1] ?? '');

function uuidv7(): string {
  const b = crypto.getRandomValues(new Uint8Array(16)); const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(40 - 8 * i)) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export { uuidv7 };

let inflight = 0; const busy = (d: number) => { inflight = Math.max(0, inflight + d); window.dispatchEvent(new CustomEvent('folio:busy', { detail: inflight })); };
async function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  busy(1);
  return fetch(BASE + path, { method, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(method === 'GET' ? {} : { 'x-csrf-token': csrf() }), ...headers } })
    .catch(() => { throw new NetworkError(); }).finally(() => busy(-1));
}

/**
 * Refresh tokens are single-use with theft detection, so two tabs refreshing at once would log the user out.
 * navigator.locks serialises refreshes across ALL tabs of this origin; a refresh done within the last 10 s by
 * another tab is reused instead of rotating the token again.
 */
async function refreshOnce(): Promise<boolean> {
  return navigator.locks.request('folio-refresh', async () => {
    if (Date.now() - Number(localStorage.getItem('folio.refreshedAt') ?? 0) < 10_000) return true;
    const r = await send('POST', '/auth/refresh');
    if (r.ok) localStorage.setItem('folio.refreshedAt', String(Date.now()));
    return r.ok;
  });
}

/** Anything that changed data tells every open screen to refresh itself (see useLoad), so the whole app stays consistent without reloading. */
let changedTimer: ReturnType<typeof setTimeout> | undefined;
export const announceChange = () => { clearTimeout(changedTimer); changedTimer = setTimeout(() => window.dispatchEvent(new Event('folio:changed')), 200); };
const QUIET = ['/auth/', '/notifications']; // sign-in, token refresh and read-receipts change nothing worth re-fetching

/** The server asks for a small proof-of-work puzzle on sign-up and similar routes: find a number whose SHA-256 with the token starts with enough zero bits. Takes about a second. */
async function humanProof(r: Response | null): Promise<string | null> {
  if (r && (await r.clone().json().catch(() => null))?.error?.code !== 'CHALLENGE_REQUIRED') return null;
  const c = await fetch(BASE + '/public/challenge', { credentials: 'same-origin' }).then((x) => x.json()).catch(() => null); if (!c?.token) return null;
  const enc = new TextEncoder();
  for (let n = 0; n < 50_000_000; n++) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(c.token + ':' + n))); let z = 0;
    for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; }
    if (z >= c.bits) return `${c.token}:${n}`;
  }
  return null;
}
/** Read-only screens (invoices, statements, finance reports) keep their last answer in the encrypted local store, so they still open when the server is away. */
const CACHED = ['/billing/', '/finance/summary', '/finance/receivables', '/finance/forecast', '/finance/entries', '/ledger/period', '/payroll/runs', '/me/payslips'];
type Stale = { at: number } | null; let stale: Stale = null; const staleSubs = new Set<() => void>();
export const staleNow = () => stale; export const onStale = (f: () => void) => { staleSubs.add(f); return () => { staleSubs.delete(f); }; };
const setStale = (v: Stale) => { if ((v?.at ?? 0) !== (stale?.at ?? 0)) { stale = v; staleSubs.forEach((f) => f()); } };
export async function api<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  if (method !== 'GET' || !CACHED.some((c) => path.startsWith(c))) return apiLive<T>(method, path, body, headers);
  try { const d = await apiLive<T>(method, path, body, headers); setStale(null); void kvSet('c:' + path, { at: Date.now(), d }).catch(() => {}); return d; }
  catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    const c = await kvGet<{ at: number; d: T }>('c:' + path).catch(() => undefined); if (!c) throw e;
    setStale({ at: c.at }); return c.d;
  }
}
async function apiLive<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  const needsProof = method === 'POST' && /^\/(public\/tenants|join\/|auth\/(forgot-password|find-company|resend-verification))/.test(path);   // known to ask for the puzzle: solve first, no failed round trip
  if (needsProof) { const h = await humanProof(null); if (h) headers = { ...headers, 'x-challenge': h }; }
  let r = await send(method, path, body, headers);
  if (r.status === 428) { const h = await humanProof(r); if (h) r = await send(method, path, body, { ...headers, 'x-challenge': h }); }   // bot check: solved automatically
  if (r.status === 401 && !path.startsWith('/auth/') && (await refreshOnce().catch(() => false))) r = await send(method, path, body, headers);
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new ApiError(r.status, data?.error?.code ?? 'ERROR', data?.error?.message);
  if (method !== 'GET' && !QUIET.some((q) => path.startsWith(q))) announceChange();
  return data as T;
}
export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b?: unknown, h?: Record<string, string>) => api<T>('POST', p, b ?? {}, h);
export const put = <T = any>(p: string, b: unknown) => api<T>('PUT', p, b);
export const patch = <T = any>(p: string, b: unknown) => api<T>('PATCH', p, b);
export const idem = () => ({ 'idempotency-key': uuidv7() });

/** Streams a File as the raw request body (no size limit in the browser: the file is never read into memory). */
export async function uploadFile(path: string, file: File): Promise<any> {
  const r = await fetch(BASE + path, { method: 'POST', credentials: 'same-origin', body: file, headers: { 'content-type': 'application/octet-stream', 'x-csrf-token': csrf() } }).catch(() => { throw new NetworkError(); });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, data?.error?.code ?? 'ERROR', data?.error?.message);
  announceChange();
  return data;
}
/** Documents: when the server has external storage the browser sends the file straight to the bucket (presigned URL), so the bytes never pass through our server. */
export async function uploadDocument(file: File, extra: { projectId?: string; clientId?: string } = {}): Promise<any> {
  const cfg = await get<{ direct: boolean }>('/documents/config').catch(() => ({ direct: false }));
  if (!cfg.direct) return uploadFile(`/documents?name=${encodeURIComponent(file.name)}`, file);
  const mime = file.type || 'application/octet-stream';
  const p = await post('/documents/presign', { name: file.name, size: file.size, mime, ...extra });
  const r = await fetch(p.url, { method: p.method, body: file, headers: p.headers }).catch(() => { throw new NetworkError(); });
  if (!r.ok) throw new ApiError(r.status, 'UPLOAD_FAILED');
  const done = await post(`/documents/${p.id}/complete`); announceChange(); return done;
}
export const downloadUrl = (id: string) => `${BASE}/documents/${id}/download`;
export const del = <T = any>(p: string) => api<T>('DELETE', p);

/** Sends CSV text (the browser reads the file; the server validates every row). */
export async function postCsv(path: string, text: string): Promise<any> {
  const r = await fetch(BASE + path, { method: 'POST', credentials: 'same-origin', body: text, headers: { 'content-type': 'text/csv', 'x-csrf-token': csrf() } }).catch(() => { throw new NetworkError(); });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(r.status, data?.error?.code ?? 'ERROR', data?.error?.message);
  return data;
}
