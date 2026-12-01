import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  APP_DATABASE_URL: z.string().min(1),
  PLATFORM_DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(32),
  PASSWORD_PEPPER: z.string().min(32),
  CSRF_SECRET: z.string().min(32),
  KEK_BASE64: z.string().refine((s) => Buffer.from(s, 'base64').length === 32, 'KEK must be 32 bytes, base64'),
  BASE_DOMAIN: z.string().default('localhost'),
  ALLOWED_ORIGINS: z.string().default(''),
  APP_URL: z.string().default('http://localhost:5173'),
  ALLOW_TENANT_HEADER: z.enum(['true', 'false']).default('false'),
  API_PREFIX: z.string().regex(/^(\/[a-z0-9-]+)?$/).default(''),
  WEB_DIST: z.string().optional(),
  // Optional. Without SMTP_URL mail stays in email_outbox (development). e.g. smtp://user:pass@smtp.example.com:587
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('Muhandes Manager <no-reply@localhost>'),
  // Ed25519 key (PKCS#8 PEM) that signs LAN grants for Master Nodes. Without it the Master Node feature answers 503.
  GRANT_PRIVATE_KEY_PEM: z.string().optional(),
  // Comma-separated proxy addresses/CIDRs whose X-Forwarded-For is trusted (the reverse proxy). Empty = trust nothing.
  TRUST_PROXY: z.string().default(''),
  BOT_PROTECTION: z.enum(['on', 'off']).default('on').transform((v) => v === 'on'),   // proof-of-work puzzle + per-person limits on sign-up, sign-in and recovery
  BOT_POW_BITS: z.coerce.number().int().min(8).max(24).default(16),                    // puzzle difficulty: ~2^bits hashes (16 ≈ a second in a browser)
  BOT_RISK_FAILURES: z.coerce.number().int().min(1).default(3),                        // failed sign-ins from one address before sign-in asks for the puzzle
  WEBAUTHN_RP_ID: z.string().optional(),                     // passkeys are bound to this domain (default: the host the person signed in on)
  WEBAUTHN_ORIGINS: z.string().default('http://localhost:47831'),   // extra origins allowed to use passkeys (the Windows client's local address)
  STORAGE_DIR: z.string().default('./data/files'),
  // Optional S3/R2 storage: files go browser <-> bucket through presigned URLs minted by storage-service (Python/boto3). Empty = files stay on local disk.
  STORAGE_SERVICE_URL: z.string().url().optional(),
  STORAGE_SERVICE_SECRET: z.string().min(32).optional(),
  STORAGE_PUBLIC_ORIGIN: z.string().url().optional(),   // the bucket's origin, added to CSP connect-src so the browser may PUT to it
  // Licence Studio: when set, the operator console (/platform and its API) is served ONLY on this extra port and is invisible (404) on the public port.
  // STUDIO_ALLOWED_IPS (comma-separated exact addresses, optional) further restricts who may even see it.
  MOBILE_MIN_VERSION: z.coerce.number().int().min(1).default(1), // oldest Android versionCode the server still accepts (force-update switch)
  // Firebase Cloud Messaging for Android push (service-account values from the Firebase console). Empty = push is off.
  FCM_PROJECT_ID: z.string().optional(), FCM_CLIENT_EMAIL: z.string().optional(), FCM_PRIVATE_KEY: z.string().optional(),
  STUDIO_PORT: z.coerce.number().int().min(1024).max(65535).optional(),
  STUDIO_ALLOWED_IPS: z.string().default(''),
  AUTH_RATE_MAX: z.coerce.number().int().default(10),            // per IP per minute: developer (Studio) sign-in and LAN grants
  // Company staff sign-in and token refresh, per IP per minute. An office of 100 people shares one public address and signs in within minutes of each other, so this is far higher than AUTH_RATE_MAX;
  // guessing passwords is still stopped per account by the lockout (see loginGuard), not by this number.
  LOGIN_RATE_MAX: z.coerce.number().int().default(240),
  // How many server processes to run so every CPU core is used: 1 = one process, 0 = one per core (at most 8). Each process keeps its own database connections (DB_POOL_MAX), so
  // PostgreSQL's max_connections must cover WORKERS x (DB_POOL_MAX + 5).
  DRAIN_WAIT_MS: z.coerce.number().int().min(0).max(60000).default(5000), DRAIN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(25000),   // graceful stop: how long to stay "not ready" before closing, and the longest wait for running requests
  // "per_company": each new company gets its own database (needs OWNER_DATABASE_URL with CREATEDB). "shared": all companies in one database with row-level security (default).
  INTEGRATIONS_NS: z.string().regex(/^[a-z_]{0,12}$/).default(''),   // lets tests keep their provider settings apart from other test files in a shared database; leave empty in real use
  // unset: "per_company" in production (every company gets its own database), "shared" in development and tests
  TENANT_DB_MODE: z.enum(['shared', 'per_company']).optional(), OWNER_DATABASE_URL: z.string().optional(), TENANT_DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  // With a database per company one process can be asked for thousands of different databases at once. These two numbers keep ONE process from opening thousands of connections (the rest wait their turn or are closed after use).
  COMPANY_DB_CONCURRENCY: z.coerce.number().int().min(4).max(1000).default(64),    // company-database transactions running at the same moment in this process; others wait (up to 15 s, then "busy, retry")
  COMPANY_DB_CONN_BUDGET: z.coerce.number().int().min(8).max(2000).default(128),   // open connections to company databases in this process; above it a connection is closed as soon as it is released
  TENANT_DB_CONN_LIMIT: z.coerce.number().int().min(5).max(500).default(60),   // PostgreSQL refuses more than this many connections to ONE company's database: a runaway company cannot use up the server's connections
  WORKERS: z.coerce.number().int().min(0).max(32).default(1), DB_POOL_MAX: z.coerce.number().int().min(2).max(200).default(20),
  RATE_MAX: z.coerce.number().int().default(6000),
  // Overload protection per server process: past MAX_INFLIGHT requests being worked on, new ones get 503 + Retry-After at once instead of queueing; one company may hold at most TENANT_MAX_INFLIGHT.
  MAX_INFLIGHT: z.coerce.number().int().min(1).default(800), TENANT_MAX_INFLIGHT: z.coerce.number().int().min(1).default(300),
  // Sign-in state (role, status, licence) is re-read from the database at most this often per user and process; 0 = on every request. Revoked sessions and suspended companies are still cut off at once (Redis).
  GUARD_CACHE_MS: z.coerce.number().int().min(0).max(30000).default(3000),                // every other request, per IP per minute (a busy page makes ~10 requests, so ~100 people behind one address)
}).refine((c) => !(c.NODE_ENV === 'production' && c.ALLOW_TENANT_HEADER === 'true'), {
  message: 'ALLOW_TENANT_HEADER must be false in production',
}).refine((c) => !((c.TENANT_DB_MODE ?? (c.NODE_ENV === 'production' ? 'per_company' : 'shared')) === 'per_company' && !c.OWNER_DATABASE_URL), {
  message: 'OWNER_DATABASE_URL is required when every company has its own database (the default in production; set TENANT_DB_MODE=shared to opt out)',
}).transform((c) => ({ ...c, TENANT_DB_MODE: (c.TENANT_DB_MODE ?? (c.NODE_ENV === 'production' ? 'per_company' : 'shared')) as 'shared' | 'per_company' }));

export type Config = z.infer<typeof schema>;
export const loadConfig = (env: Record<string, string | undefined> = process.env): Config => schema.parse(env);
