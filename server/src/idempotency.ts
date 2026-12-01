import { sql } from 'kysely';
import { createHash } from 'node:crypto';
import { HttpError } from './errors.js';
import { isUuidV7 } from './uuid7.js';
import { jsonb, type Trx } from './db.js';

/** Key-order independent JSON, so a retry that serialises its payload differently still hashes the same. */
export function stable(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v as object).sort().map((k) => JSON.stringify(k) + ':' + stable((v as any)[k])).join(',') + '}';
  return JSON.stringify(v ?? null);
}

export interface Outcome { status: number; body: unknown }

export function idempotencyKey(h: unknown): string {
  if (typeof h !== 'string' || !isUuidV7(h)) throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key must be a UUIDv7');
  return h.toLowerCase();
}

/**
 * Runs `run` at most once per (tenant, key). It executes in the caller's transaction, so the key row and
 * the business change commit together. A failed run rolls both back, so errors are never cached.
 * A concurrent duplicate blocks on the unique index until the first commits, then replays its response.
 */
export async function once(trx: Trx, tenantId: string, key: string, route: string, body: unknown, run: () => Promise<Outcome>) {
  const hash = createHash('sha256').update(stable(body)).digest('hex');
  const ins = await sql<{ key: string }>`insert into idempotency_keys (tenant_id, key, route, request_hash)
    values (${tenantId}, ${key}, ${route}, ${hash}) on conflict (tenant_id, key) do nothing returning key`.execute(trx);
  if (ins.rows.length === 0) {
    const r = (await sql<any>`select route, request_hash, status_code, response from idempotency_keys
      where tenant_id = ${tenantId} and key = ${key}`.execute(trx)).rows[0];
    if (!r || r.route !== route || r.request_hash !== hash) throw new HttpError(422, 'IDEMPOTENCY_KEY_REUSED');
    if (r.status_code == null) throw new HttpError(409, 'REQUEST_IN_PROGRESS');
    return { status: r.status_code as number, body: r.response as unknown, replayed: true };
  }
  const out = await run();
  await sql`update idempotency_keys set status_code = ${out.status}, response = ${jsonb(out.body)}
    where tenant_id = ${tenantId} and key = ${key}`.execute(trx);
  return { ...out, replayed: false };
}
