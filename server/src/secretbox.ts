// Platform secrets (mail password, DKIM private keys, webhook secret): AES-256-GCM under a key derived from the platform KEK. Only the server can open them.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const key = (kekB64: string, purpose: string) => Buffer.from(hkdfSync('sha256', Buffer.from(kekB64, 'base64'), Buffer.alloc(0), `alablaq:platform:${purpose}`, 32));
export function seal(kekB64: string, purpose: string, plain: string): Buffer {
  const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', key(kekB64, purpose), iv); c.setAAD(Buffer.from(purpose));
  return Buffer.concat([iv, c.update(plain, 'utf8'), c.final(), c.getAuthTag()]);
}
export function open(kekB64: string, purpose: string, blob: Buffer): string {
  const d = createDecipheriv('aes-256-gcm', key(kekB64, purpose), blob.subarray(0, 12)); d.setAAD(Buffer.from(purpose)); d.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([d.update(blob.subarray(12, blob.length - 16)), d.final()]).toString('utf8');
}
