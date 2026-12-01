import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { HttpError } from './errors.js';
import type { Deps } from './deps.js';

/** Bot defence without third parties: a small proof-of-work puzzle (cheap for one person, costly for thousands of requests), signed, single-use, short-lived.
 *  Required on sign-up, join and the e-mail-sending recovery routes, and on sign-in once an address has failed a few times. The web app solves it by itself. */
const TTL_S = 300;
const sign = (d: Deps, payload: string) => createHmac('sha256', d.cfg.JWT_SECRET).update('challenge.' + payload).digest('base64url');

export function issueChallenge(d: Deps) {
  const bits = d.cfg.BOT_POW_BITS; const payload = `${Math.floor(Date.now() / 1000)}.${randomBytes(12).toString('base64url')}.${bits}`;
  return { token: `${payload}.${sign(d, payload)}`, bits, expiresIn: TTL_S };
}

const leadingZeroBits = (h: Buffer) => { let n = 0; for (const b of h) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; };

/** Throws 428 CHALLENGE_REQUIRED unless the request carries a valid, unused, solved challenge in `x-challenge: <token>:<solution>`. */
export async function requireHuman(d: Deps, req: FastifyRequest) {
  if (!d.cfg.BOT_PROTECTION) return;
  const need = () => new HttpError(428, 'CHALLENGE_REQUIRED');
  const raw = req.headers['x-challenge']; if (typeof raw !== 'string' || raw.length > 400) throw need();
  const i = raw.lastIndexOf(':'); if (i < 0) throw need();
  const token = raw.slice(0, i), solution = raw.slice(i + 1); const parts = token.split('.');
  if (parts.length !== 4 || !/^[A-Za-z0-9_-]{1,64}$/.test(solution)) throw need();
  const [ts, nonce, bitsS, mac] = parts; const payload = `${ts}.${nonce}.${bitsS}`;
  const want = Buffer.from(sign(d, payload)), got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw need();
  const age = Date.now() / 1000 - Number(ts); const bits = Number(bitsS);
  if (!(age >= 0 && age <= TTL_S) || !(bits >= 8 && bits <= 28)) throw need();
  if (leadingZeroBits(createHash('sha256').update(token + ':' + solution).digest()) < bits) throw need();
  if ((await d.redis.set(`ch:used:${nonce}`, '1', 'EX', TTL_S + 60, 'NX')) !== 'OK') throw need();   // each puzzle works once
}

/** Sign-in asks for the puzzle once this address has failed a few times (or the operator turned it on for everyone). */
export async function requireHumanIfRisky(d: Deps, req: FastifyRequest) {
  if (!d.cfg.BOT_PROTECTION) return;
  if (Number((await d.redis.get(`lf:i:${req.ip}`)) ?? 0) >= d.cfg.BOT_RISK_FAILURES) await requireHuman(d, req);
}

/** A limit per person (e-mail / company), on top of the per-address one: many addresses cannot gang up on one account, nor one address on many. */
export async function perIdentity(d: Deps, scope: string, identity: string, max: number, windowSeconds: number) {
  if (!d.cfg.BOT_PROTECTION) return;
  const k = `idl:${scope}:${createHash('sha256').update(identity.toLowerCase()).digest('hex').slice(0, 32)}`;
  const n = await d.redis.incr(k); if (n === 1) await d.redis.expire(k, windowSeconds);
  if (n > max) throw new HttpError(429, 'TOO_MANY_ATTEMPTS');
}
