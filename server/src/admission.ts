import type { FastifyRequest } from 'fastify';
import { HttpError } from './errors.js';

/**
 * Overload protection. Under a burst, answering "busy, retry in a second" at once is better than letting every request queue until it times out:
 * the requests that are admitted stay fast, and a client that retries (the app and the browser both do) gets in a moment later.
 *  - [admit]: at most MAX_INFLIGHT requests being worked on in this process at a time.
 *  - [admitTenant]: at most TENANT_MAX_INFLIGHT of them from one company, so one company's runaway script or import cannot starve the others.
 */
const state = { inflight: 0, perTenant: new Map<string, number>() };
type Held = FastifyRequest & { _held?: boolean; _heldTenant?: string };

export function admit(req: FastifyRequest, max: number) {
  if (state.inflight >= max) throw new HttpError(503, 'SERVER_BUSY');
  state.inflight++; (req as Held)._held = true;
}
export function admitTenant(req: FastifyRequest, tenantId: string, max: number) {
  const n = state.perTenant.get(tenantId) ?? 0;
  if (n >= max) throw new HttpError(429, 'TENANT_BUSY');
  state.perTenant.set(tenantId, n + 1); (req as Held)._heldTenant = tenantId;
}
export function release(req: FastifyRequest) {
  const r = req as Held;
  if (r._held) { r._held = false; state.inflight--; }
  if (r._heldTenant) { const t = r._heldTenant; r._heldTenant = undefined; const n = (state.perTenant.get(t) ?? 1) - 1; if (n <= 0) state.perTenant.delete(t); else state.perTenant.set(t, n); }
}
export const inflight = () => state.inflight;
