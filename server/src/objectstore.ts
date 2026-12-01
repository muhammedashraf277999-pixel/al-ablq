import { createHmac } from 'node:crypto';
import { HttpError } from './errors.js';
import type { Config } from './config.js';

/** Client for storage-service (Python/boto3). It only ever receives ids we validated; the company id comes from the session, never from the request. */
export interface Signed { url: string; method: string; headers: Record<string, string>; expiresIn: number }
export interface ObjectStore {
  uploadUrl(o: { companyId: string; fileId: string; contentType: string; size: number }): Promise<Signed>;
  downloadUrl(o: { companyId: string; fileId: string; filename: string }): Promise<Signed>;
  head(o: { companyId: string; fileId: string }): Promise<{ exists: boolean; size?: number }>;
  remove(o: { companyId: string; fileId: string }): Promise<void>;
}

export function httpObjectStore(cfg: Config): ObjectStore | null {
  if (!cfg.STORAGE_SERVICE_URL || !cfg.STORAGE_SERVICE_SECRET) return null;
  const base = cfg.STORAGE_SERVICE_URL.replace(/\/$/, ''); const secret = cfg.STORAGE_SERVICE_SECRET;
  const call = async (path: string, body: object): Promise<any> => {
    const raw = JSON.stringify(body); const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', secret).update(ts + '.' + raw).digest('hex');
    const r = await fetch(base + path, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': sig }, signal: AbortSignal.timeout(10_000) })
      .catch(() => { throw new HttpError(503, 'STORAGE_UNAVAILABLE'); });
    if (!r.ok) throw new HttpError(r.status === 422 ? 400 : 502, 'STORAGE_ERROR');
    return r.json();
  };
  const ids = (o: { companyId: string; fileId: string }) => ({ companyId: o.companyId, fileId: o.fileId });
  return {
    uploadUrl: (o) => call('/v1/upload-url', { ...ids(o), contentType: o.contentType, size: o.size }),
    downloadUrl: (o) => call('/v1/download-url', { ...ids(o), filename: o.filename }),
    head: (o) => call('/v1/head', ids(o)),
    remove: async (o) => { await call('/v1/delete', ids(o)); },
  };
}
