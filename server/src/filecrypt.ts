// Streaming file encryption: AES-256-GCM in 1 MiB chunks, each chunk authenticated on its own, so a download is verified
// before the bytes reach the client and no file size limit comes from memory. The last chunk is marked in its AAD, so truncation is detected.
import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

export const CHUNK = 1024 * 1024, TAG = 16;
export const fileKey = (dek: Buffer, fileId: string) => createHmac('sha256', dek).update('file:' + fileId).digest();
const nonce = (base: Buffer, i: number) => { const n = Buffer.alloc(12); base.copy(n, 0, 0, 8); n.writeUInt32BE(i, 8); return n; };
const aad = (id: string, i: number, last: boolean) => Buffer.from(`${id}:${i}:${last ? 1 : 0}`);
const MAX_CHUNKS = 0xffffffff;

function emit(key: Buffer, base: Buffer, id: string, i: number, last: boolean, plain: Buffer) {
  if (i >= MAX_CHUNKS) throw new Error('file too large'); // 4 PiB: the nonce counter would wrap
  const c = createCipheriv('aes-256-gcm', key, nonce(base, i)); c.setAAD(aad(id, i, last));
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

export class EncryptStream extends Transform {
  private buf: Buffer[] = []; private len = 0; private i = 0; bytes = 0;
  constructor(private key: Buffer, private base: Buffer, private id: string) { super(); }
  _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    this.bytes += chunk.length; this.buf.push(chunk); this.len += chunk.length;
    try {
      while (this.len > CHUNK) { // strictly more than one chunk buffered, so the final chunk is never emitted early
        const all = Buffer.concat(this.buf); this.push(emit(this.key, this.base, this.id, this.i++, false, all.subarray(0, CHUNK)));
        const rest = all.subarray(CHUNK); this.buf = [rest]; this.len = rest.length;
      }
      cb();
    } catch (e) { cb(e as Error); }
  }
  _flush(cb: TransformCallback) { try { this.push(emit(this.key, this.base, this.id, this.i, true, Buffer.concat(this.buf))); cb(); } catch (e) { cb(e as Error); } }
}

export class DecryptStream extends Transform {
  private buf: Buffer[] = []; private len = 0; private i = 0;
  constructor(private key: Buffer, private base: Buffer, private id: string) { super(); }
  private open(block: Buffer, last: boolean) {
    const d = createDecipheriv('aes-256-gcm', this.key, nonce(this.base, this.i)); d.setAAD(aad(this.id, this.i, last));
    d.setAuthTag(block.subarray(block.length - TAG)); this.i++;
    return Buffer.concat([d.update(block.subarray(0, block.length - TAG)), d.final()]); // throws on any tampering
  }
  _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    this.buf.push(chunk); this.len += chunk.length;
    try {
      while (this.len > CHUNK + TAG) { const all = Buffer.concat(this.buf); this.push(this.open(all.subarray(0, CHUNK + TAG), false)); const rest = all.subarray(CHUNK + TAG); this.buf = [rest]; this.len = rest.length; }
      cb();
    } catch (e) { cb(e as Error); }
  }
  _flush(cb: TransformCallback) {
    try { const all = Buffer.concat(this.buf); if (all.length < TAG) throw new Error('truncated'); this.push(this.open(all, true)); cb(); } catch (e) { cb(e as Error); }
  }
}
