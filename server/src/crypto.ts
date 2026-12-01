import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const b64u = (b: Buffer) => b.toString('base64url');

// AES-256-GCM. Output = iv(12) | tag(16) | ciphertext. `aad` binds the ciphertext to its context.
function seal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
function open(key: Buffer, blob: Buffer, aad: string): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

/** Per-tenant envelope encryption: a random data key (DEK) per tenant, wrapped by the platform KEK. */
export class Keyring {
  private cache = new Map<string, Buffer>();
  constructor(private kek: Buffer) {}

  newWrappedDek(tenantId: string): Buffer {
    return seal(this.kek, randomBytes(32), `dek:${tenantId}`);
  }
  hasDek(tenantId: string) { return this.cache.has(tenantId); }
  dek(tenantId: string, wrapped: Buffer): Buffer {
    let k = this.cache.get(tenantId);
    if (!k) { k = open(this.kek, wrapped, `dek:${tenantId}`); this.cache.set(tenantId, k); }
    return k;
  }
  encrypt(tenantId: string, wrapped: Buffer, field: string, plain: string): string {
    return 'v1.' + b64u(seal(this.dek(tenantId, wrapped), Buffer.from(plain, 'utf8'), `${tenantId}:${field}`));
  }
  decrypt(tenantId: string, wrapped: Buffer, field: string, token: string): string {
    if (!token.startsWith('v1.')) throw new Error('bad ciphertext version');
    return open(this.dek(tenantId, wrapped), Buffer.from(token.slice(3), 'base64url'), `${tenantId}:${field}`).toString('utf8');
  }
  /** Platform-level secrets (e.g. super-admin TOTP) use the KEK directly. */
  encryptPlatform(field: string, plain: string): string {
    return 'v1.' + b64u(seal(this.kek, Buffer.from(plain, 'utf8'), `platform:${field}`));
  }
  decryptPlatform(field: string, token: string): string {
    return open(this.kek, Buffer.from(token.slice(3), 'base64url'), `platform:${field}`).toString('utf8');
  }
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => b64u(randomBytes(bytes));
export const hmac = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('base64url');
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
