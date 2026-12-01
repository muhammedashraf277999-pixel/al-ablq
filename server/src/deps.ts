import type { Redis } from 'ioredis';
import type { FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Database } from './db.js';
import type { Keyring } from './crypto.js';
import type { Passwords } from './password.js';
import type { Tokens, Revocations, LoginGuard, Scope } from './session.js';
import type { LicenseInfo } from './license.js';
import type { Perms } from './validators.js';
import type { GrantKeys } from './nodes.js';

export interface Deps {
  cfg: Config; db: Database; redis: Redis; keyring: Keyring; passwords: Passwords;
  tokens: Tokens; revocations: Revocations; loginGuard: LoginGuard; grantKeys: GrantKeys;
  push?: import('./push.js').Push;   // set by buildApp
}
export interface AuthCtx {
  userId: string; tenantId: string; sid: string; scope: Scope; isOwner: boolean;
  permissions: Perms; license: LicenseInfo; ip: string;
  support?: { adminId: string; grantId: string; mode: 'READ' | 'EDIT'; expiresAt: string }; // set only for a developer's support session
}
declare module 'fastify' {
  interface FastifyRequest { auth?: AuthCtx; platformAuth?: { adminId: string; sid: string }; node?: { id: string; tenantId: string; license: LicenseInfo } }
}

export const COOKIE = { at: '__Host-at', rt: '__Host-rt', csrf: '__Host-csrf', pat: '__Host-pat', td: '__Host-td' } as const;

// A company's id for a host name changes almost never, and every request on a company's own address asks for it (kept for GUARD_CACHE_MS).
const hostCache = new Map<string, { at: number; v: { id: string; status: string } | null }>();
const resolveHost = async (d: Deps, label: string, load: () => Promise<{ id: string; status: string } | null | undefined> = () => d.db.resolveTenant(label)) => { const ttl = d.cfg.GUARD_CACHE_MS; const h = ttl > 0 ? hostCache.get(label) : undefined; if (h && Date.now() - h.at < ttl) return h.v; const v = (await load()) ?? null; if (ttl > 0) { if (hostCache.size > 5000) hostCache.clear(); hostCache.set(label, { at: Date.now(), v }); } return v; };

export async function hostTenant(d: Deps, req: FastifyRequest) {
  if (d.cfg.ALLOW_TENANT_HEADER === 'true') {
    const h = req.headers['x-tenant-slug'];
    if (typeof h === 'string') return d.db.resolveTenant(h);
  }
  const host = (req.hostname ?? '').split(':')[0].toLowerCase();
  const base = d.cfg.BASE_DOMAIN.toLowerCase();
  if (!host || host === base || host === 'localhost' || /^[0-9.]+$/.test(host)) return null;
  if (host.endsWith('.' + base)) {
    const label = host.slice(0, -(base.length + 1));
    return /^[a-z0-9-]+$/.test(label) ? resolveHost(d, label) : null;
  }
  return resolveHost(d, 'domain:' + host, () => d.db.resolveTenantByDomain(host));
}
