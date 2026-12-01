import { SignJWT, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { hmac } from './crypto.js';

export type Scope = 'full' | 'enroll_2fa';
export interface AccessClaims { userId: string; tenantId: string; sid: string; scope: Scope; ims: number; sup?: string; grant?: string } // sup/grant: a developer's support session (admin id, owner-given grant)
export interface PlatformClaims { adminId: string; sid: string; ims: number }

const ACCESS_TTL = '15m';

export class Tokens {
  private tenantKey: Uint8Array;
  private platformKey: Uint8Array;
  constructor(secret: string) {
    this.tenantKey = new TextEncoder().encode(secret);
    this.platformKey = new TextEncoder().encode(hmac(secret, 'platform')); // separate key: a tenant token can never be a platform token
  }
  signAccess(c: Omit<AccessClaims, 'ims'>) {
    return new SignJWT({ tid: c.tenantId, sid: c.sid, scope: c.scope, ims: Date.now(), ...(c.sup ? { sup: c.sup, grant: c.grant } : {}) })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(c.userId).setIssuer('folio').setAudience('tenant')
      .setIssuedAt().setExpirationTime(ACCESS_TTL).setJti(randomUUID()).sign(this.tenantKey);
  }
  async verifyAccess(t: string): Promise<AccessClaims> {
    const { payload: p } = await jwtVerify(t, this.tenantKey, { algorithms: ['HS256'], issuer: 'folio', audience: 'tenant' });
    return { userId: String(p.sub), tenantId: String(p.tid), sid: String(p.sid), scope: p.scope as Scope, ims: Number(p.ims), ...(p.sup ? { sup: String(p.sup), grant: String(p.grant) } : {}) };
  }
  signPlatform(c: Omit<PlatformClaims, 'ims'>) {
    return new SignJWT({ sid: c.sid, ims: Date.now() })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(c.adminId).setIssuer('folio').setAudience('platform')
      .setIssuedAt().setExpirationTime(ACCESS_TTL).setJti(randomUUID()).sign(this.platformKey);
  }
  async verifyPlatform(t: string): Promise<PlatformClaims> {
    const { payload: p } = await jwtVerify(t, this.platformKey, { algorithms: ['HS256'], issuer: 'folio', audience: 'platform' });
    return { adminId: String(p.sub), sid: String(p.sid), ims: Number(p.ims) };
  }
}

/** Redis blacklist: a session (refresh family) or a whole user can be cut off instantly. */
export class Revocations {
  constructor(private r: Redis) {}
  revokeSession(sid: string) { return this.r.set(`rev:s:${sid}`, '1', 'EX', 8 * 86400); }
  revokeUser(uid: string) { return this.r.set(`rev:u:${uid}`, String(Date.now()), 'EX', 8 * 86400); }
  suspendTenant(tid: string) { return this.r.set(`susp:${tid}`, '1'); }
  unsuspendTenant(tid: string) { return this.r.del(`susp:${tid}`); }
  async tenantSuspended(tid: string) { return (await this.r.exists(`susp:${tid}`)) === 1; }
  async isRevoked(c: { sid: string; userId: string; ims: number }) {
    const [s, u] = await Promise.all([this.r.get(`rev:s:${c.sid}`), this.r.get(`rev:u:${c.userId}`)]);
    return s !== null || (u !== null && c.ims <= Number(u));
  }
}

/**
 * Brute-force defence without handing attackers a denial-of-service switch. Failures are counted per (account, IP): five
 * wrong passwords lock only THAT pair (1 min, doubling, up to 1 h), so someone hammering a victim's account from their own
 * address cannot stop the real owner signing in from theirs. A much higher account-wide ceiling (30 failures an hour,
 * from any addresses) still stops distributed guessing and locks the account for 15 minutes.
 */
/** Sign-in protection settings. The platform owner can change them (Studio > Security); the values below are the defaults. All numbers are bounded when saved. */
export interface LoginPolicy { pairMax: number; windowMinutes: number; baseLockSeconds: number; maxLockSeconds: number; accountMax: number; accountLockMinutes: number; ipMax: number; ipWindowMinutes: number }
export const DEFAULT_LOGIN_POLICY: LoginPolicy = { pairMax: 5, windowMinutes: 15, baseLockSeconds: 60, maxLockSeconds: 3600, accountMax: 30, accountLockMinutes: 15, ipMax: 50, ipWindowMinutes: 15 };
export const POLICY_KEY = 'pol:login';

export class LoginGuard {
  private pol: { at: number; v: LoginPolicy } | null = null;
  constructor(private r: Redis) {}
  /** The policy in force (Redis copy, refreshed every 10 s per process; the defaults when none was ever saved). */
  async policy(): Promise<LoginPolicy> {
    if (this.pol && Date.now() - this.pol.at < 10_000) return this.pol.v;
    let v = DEFAULT_LOGIN_POLICY; try { const raw = await this.r.get(POLICY_KEY); if (raw) v = { ...DEFAULT_LOGIN_POLICY, ...JSON.parse(raw) }; } catch { /* defaults */ }
    this.pol = { at: Date.now(), v }; return v;
  }
  forgetPolicy() { this.pol = null; }
  private pair = (t: string, e: string, ip: string) => `lf:p:${t}:${e}:${ip}`;
  private acct = (t: string, e: string) => `lf:a:${t}:${e}`;
  async locked(t: string, e: string, ip: string) { return (await this.r.exists(`lk:${this.pair(t, e, ip)}`, `lk:${this.acct(t, e)}`)) > 0; }
  async ipBlocked(ip: string) { const p = await this.policy(); return Number((await this.r.get(`lf:i:${ip}`)) ?? 0) >= p.ipMax; }
  /** Counts a failure. Returns whether this very failure started a lockout (so the person can be told once). */
  async fail(t: string, e: string, ip: string): Promise<{ justLocked: boolean }> {
    const pol = await this.policy(); let justLocked = false;
    const p = this.pair(t, e, ip); const n = await this.r.incr(p); await this.r.expire(p, pol.windowMinutes * 60);
    if (n >= pol.pairMax) { const wait = Math.min(pol.baseLockSeconds * 2 ** (n - pol.pairMax), pol.maxLockSeconds); await this.r.set(`lk:${p}`, '1', 'EX', wait); if (n === pol.pairMax) justLocked = true; } // 1 min, 2 min, 4 min ... up to the maximum: delays grow, nobody is locked out for good
    const a = this.acct(t, e); const m = await this.r.incr(a); await this.r.expire(a, 3600);
    if (m >= pol.accountMax) { const was = await this.r.exists(`lk:${a}`); await this.r.set(`lk:${a}`, '1', 'EX', pol.accountLockMinutes * 60); if (!was) justLocked = true; }
    const i = await this.r.incr(`lf:i:${ip}`); if (i === 1) await this.r.expire(`lf:i:${ip}`, pol.ipWindowMinutes * 60);
    return { justLocked };
  }
  async reset(t: string, e: string, ip: string) { const p = this.pair(t, e, ip); await this.r.del(p, `lk:${p}`, this.acct(t, e)); }
  /** Every lock now in force (pair and account locks) with the seconds left, for the security dashboards. */
  async locks(): Promise<{ kind: 'pair' | 'account'; tenant: string; email: string; ip: string | null; secondsLeft: number }[]> {
    const out: any[] = []; for (const k of await this.r.keys('lk:lf:*')) { const ttl = await this.r.ttl(k); if (ttl <= 0) continue; const parts = k.slice(3).split(':'); // lf, p|a, tenant, email, [ip: may contain ':']
      out.push(parts[1] === 'p' ? { kind: 'pair', tenant: parts[2], email: parts[3], ip: parts.slice(4).join(':'), secondsLeft: ttl } : { kind: 'account', tenant: parts[2], email: parts[3], ip: null, secondsLeft: ttl }); }
    return out;
  }
  /** Removes the locks and counters of one account (all addresses). Returns how many locks were lifted. */
  async unlock(t: string, e: string): Promise<number> {
    let n = 0; for (const k of await this.r.keys(`*lf:?:${t}:${e}*`)) { if (k.startsWith('lk:')) n++; await this.r.del(k); } return n;
  }
  async unblockIp(ip: string) { return this.r.del(`lf:i:${ip}`); }
  async blockedIps(): Promise<{ ip: string; failures: number; secondsLeft: number }[]> {
    const pol = await this.policy(); const out: any[] = []; for (const k of await this.r.keys('lf:i:*')) { const n = Number((await this.r.get(k)) ?? 0); if (n >= pol.ipMax) out.push({ ip: k.slice(5), failures: n, secondsLeft: await this.r.ttl(k) }); } return out;
  }
}
