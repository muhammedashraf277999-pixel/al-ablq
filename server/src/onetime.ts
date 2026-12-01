import { sql } from 'kysely';
import { randomToken, sha256 } from './crypto.js';
import type { TenantCtx } from './db.js';

const UUID_PREFIX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{20,}$/i;
export type Purpose = 'verify_email' | 'reset_password';

/** Tokens look like `<tenant-uuid>.<random>`: the prefix only routes the lookup, the secret part is 256 random bits. */
export const tokenTenant = (raw: string) => UUID_PREFIX.exec(raw)?.[1]?.toLowerCase() ?? null;

/** Issues a single-use token (hash stored, never the token) and invalidates older unused ones of the same purpose. */
export async function issueOneTime(ctx: TenantCtx, userId: string, purpose: Purpose, ttlMinutes: number) {
  const raw = `${ctx.tenantId}.${randomToken(32)}`;
  await sql`update one_time_tokens set used_at = now() where user_id = ${userId} and purpose = ${purpose} and used_at is null`.execute(ctx.trx);
  await sql`insert into one_time_tokens (tenant_id, user_id, purpose, token_hash, expires_at)
    values (${ctx.tenantId}, ${userId}, ${purpose}, ${sha256(raw)}, now() + make_interval(mins => ${ttlMinutes}))`.execute(ctx.trx);
  return raw;
}

/** Atomic: a token can be consumed exactly once even under concurrent requests. Returns the user id or null. */
export async function consumeOneTime(ctx: TenantCtx, raw: string, purpose: Purpose): Promise<string | null> {
  const r = await sql<{ user_id: string }>`update one_time_tokens set used_at = now()
    where token_hash = ${sha256(raw)} and purpose = ${purpose} and used_at is null and expires_at > now()
    returning user_id`.execute(ctx.trx);
  return r.rows[0]?.user_id ?? null;
}
