// Writes a .env file with fresh random secrets. Runs inside a throwaway node container, so the user needs nothing but Docker.
// Usage: node gen-env.mjs <out-file> <DOMAIN-or-localhost> [SMTP_URL]
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
const [out, domain = 'localhost', smtp = ''] = process.argv.slice(2);
if (!out) { console.error('usage: gen-env.mjs <out> [domain] [smtp]'); process.exit(1); }
if (existsSync(out)) { console.log(out + ' already exists: keeping your existing secrets'); process.exit(0); }
const r = () => randomBytes(36).toString('base64url').slice(0, 48);
const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).trim().replace(/\n/g, '\\n');
const lines = { DOMAIN: domain, SMTP_URL: smtp, MAIL_FROM: `Muhandes Manager <no-reply@${domain}>`, POSTGRES_SUPERUSER_PW: r(), FOLIO_OWNER_PW: r(), FOLIO_APP_PW: r(), FOLIO_PLATFORM_PW: r(),
  REDIS_PW: r(), JWT_SECRET: r(), PASSWORD_PEPPER: r(), CSRF_SECRET: r(), KEK_BASE64: randomBytes(32).toString('base64'), GRANT_PRIVATE_KEY_PEM: `"${pem}"` };
writeFileSync(out, Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
console.log('wrote ' + out);
