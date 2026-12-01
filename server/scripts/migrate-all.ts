// Brings the control database and every company database to the current schema. Usage: OWNER_DATABASE_URL=... APP_DATABASE_URL=... PLATFORM_DATABASE_URL=... (+ the usual secrets) npx tsx scripts/migrate-all.ts
import { migrate } from './migrate.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrateAll } from '../src/provision.js';

const cfg = loadConfig(); if (!cfg.OWNER_DATABASE_URL) { console.error('OWNER_DATABASE_URL is required'); process.exit(1); }
await migrate(cfg.OWNER_DATABASE_URL);                       // control database first: company databases never run ahead of it
const app = await buildApp(cfg);
const r = await migrateAll(app.deps); console.table(r);
await app.close(); process.exit(Object.values(r).some((v) => v.startsWith('FAILED')) ? 1 : 0);
