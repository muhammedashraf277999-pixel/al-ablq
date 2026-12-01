// Master Node protocol primitives, shared by the cloud (verifying) and the node agent (signing).
import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { SignJWT, jwtVerify, importJWK, importPKCS8, type JWK } from 'jose';
import { stable } from './idempotency.js';

export const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');
/** What a node signs: method, exact path+query as sent, timestamp, nonce and a hash of the canonical JSON body. */
export const signingString = (m: { method: string; url: string; ts: string; nonce: string; body: unknown }) =>
  `${m.method.toUpperCase()}\n${m.url}\n${m.ts}\n${m.nonce}\n${sha256hex(stable(m.body ?? null))}`;

export const publicKeyB64u = (k: KeyObject) => (createPublicKey(k).export({ format: 'jwk' }) as JWK).x!;
const rawToKey = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });

export function signRequest(priv: KeyObject, nodeId: string, m: { method: string; url: string; body?: unknown }) {
  const ts = String(Date.now()); const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64url');
  const sig = edSign(null, Buffer.from(signingString({ ...m, ts, nonce, body: m.body })), priv).toString('base64url');
  return { 'x-node-id': nodeId, 'x-node-ts': ts, 'x-node-nonce': nonce, 'x-node-sig': sig };
}
export function verifyRequest(publicKey: string, m: { method: string; url: string; ts: string; nonce: string; body: unknown }, sigB64u: string): boolean {
  try { return edVerify(null, Buffer.from(signingString(m)), rawToKey(publicKey), Buffer.from(sigB64u, 'base64url')); } catch { return false; }
}

export interface GrantClaims { sub: string; tid: string; nid: string; ims: number; own: boolean; perms: Record<string, string[]> }
export const GRANT_TTL_SECONDS = 8 * 3600;

/** The cloud's grant-signing key. A grant proves "this user signed in to the cloud recently" to a LAN node that cannot ask. */
export class GrantKeys {
  private constructor(private priv: ReturnType<typeof createPrivateKey> | null) {}
  static load(pem?: string) { return new GrantKeys(pem ? createPrivateKey(pem.replace(/\\n/g, '\n')) : null); }
  get configured() { return this.priv !== null; }
  get publicJwk(): JWK | null { return this.priv ? (createPublicKey(this.priv).export({ format: 'jwk' }) as JWK) : null; }
  async sign(c: Omit<GrantClaims, 'ims'>): Promise<{ grant: string; expiresAt: Date }> {
    if (!this.priv) throw new Error('grant key not configured');
    const key = await importPKCS8(this.priv.export({ format: 'pem', type: 'pkcs8' }) as string, 'EdDSA');
    const exp = new Date(Date.now() + GRANT_TTL_SECONDS * 1000);
    const grant = await new SignJWT({ tid: c.tid, nid: c.nid, own: c.own, perms: c.perms, ims: Date.now(), scp: 'lan' })
      .setProtectedHeader({ alg: 'EdDSA' }).setSubject(c.sub).setIssuer('folio').setAudience('lan').setIssuedAt().setExpirationTime(exp).sign(key);
    return { grant, expiresAt: exp };
  }
  /** Used by the cloud when a node pushes, and by the node (with the public JWK it received at enrolment) on the LAN. */
  static async verify(jwk: JWK, token: string): Promise<GrantClaims> {
    const { payload: p } = await jwtVerify(token, await importJWK(jwk, 'EdDSA'), { algorithms: ['EdDSA'], issuer: 'folio', audience: 'lan' });
    if (p.scp !== 'lan') throw new Error('not a LAN grant');
    return { sub: String(p.sub), tid: String(p.tid), nid: String(p.nid), ims: Number(p.ims), own: !!p.own, perms: (p.perms as Record<string, string[]>) ?? {} };
  }
}
