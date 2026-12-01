// Backup encryption used by the Windows scripts (runs inside a throwaway node container, so only Docker is needed).
// node crypt.mjs enc|dec|verify <in> <out|-> <keyfile>      Format: "ABKP1\0\0\0" | salt(16) | iv(12) | AES-256-GCM ciphertext | tag(16). The key is scrypt(passphrase, salt).
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
const [mode, inp, out, keyfile] = process.argv.slice(2); const MAGIC = Buffer.from('ABKP1\0\0\0'); const pass = readFileSync(keyfile, 'utf8').trim();
if (pass.length < 32) { console.error('key file too short'); process.exit(2); }
const key = (salt) => scryptSync(pass, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
try {
  if (mode === 'enc') {
    const salt = randomBytes(16), iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', key(salt), iv); const w = createWriteStream(out); w.write(Buffer.concat([MAGIC, salt, iv]));
    await new Promise((res, rej) => { const r = createReadStream(inp); r.on('data', (b) => { if (!w.write(c.update(b))) { r.pause(); w.once('drain', () => r.resume()); } }); r.on('end', res); r.on('error', rej); });
    w.write(c.final()); w.end(c.getAuthTag()); await new Promise((r) => w.on('finish', r));
  } else {
    const size = statSync(inp).size; const fd = openSync(inp, 'r'); const head = Buffer.alloc(36), tag = Buffer.alloc(16); readSync(fd, head, 0, 36, 0); readSync(fd, tag, 0, 16, size - 16); closeSync(fd);
    if (!head.subarray(0, 8).equals(MAGIC)) throw new Error('not an Muhandes Manager backup'); const d = createDecipheriv('aes-256-gcm', key(head.subarray(8, 24)), head.subarray(24, 36)); d.setAuthTag(tag);
    const { Transform } = await import('node:stream'); const sink = out === '-' ? new (await import('node:stream')).Writable({ write: (_c, _e, cb) => cb() }) : createWriteStream(out);
    await pipeline(createReadStream(inp, { start: 36, end: size - 17 }), d, sink);   // final() throws if one byte was changed or the key is wrong
  }
  console.log('OK');
} catch (e) { console.error('FAILED: ' + e.message); process.exit(1); }
