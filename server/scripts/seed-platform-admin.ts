// Creates the first super-admin. 2FA is mandatory: the TOTP secret is printed ONCE, add it to an authenticator app.
import pg from 'pg';
import { generateSecret, generateURI } from 'otplib';
import { loadConfig } from '../src/config.js';
import { Keyring } from '../src/crypto.js';
import { Passwords } from '../src/password.js';

const cfg = loadConfig();
const e = process.env.PLATFORM_ADMIN_EMAIL, p = process.env.PLATFORM_ADMIN_PASSWORD;
if (!e || !p || p.length < 12) { console.error('Set PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD (>= 12 chars)'); process.exit(1); }
const secret = generateSecret();
const c = new pg.Client({ connectionString: process.env.OWNER_DATABASE_URL });
await c.connect();
await c.query('insert into platform_admins (email, password_hash, totp_secret_enc) values ($1,$2,$3)',
  [e.toLowerCase(), await new Passwords(cfg.PASSWORD_PEPPER).hash(p), new Keyring(Buffer.from(cfg.KEK_BASE64, 'base64')).encryptPlatform('totp', secret)]);
await c.end();
console.log('created. TOTP URI (shown once):', generateURI({ issuer: 'Muhandes Manager Platform', label: e, secret }));
