// Moves one company from the shared database into its own database.  Usage: npx tsx scripts/move-tenant.ts <company-code>   (needs the usual environment incl. OWNER_DATABASE_URL)
// The company is paused for the duration (seconds for a small company, longer for a big one). Take a backup first. Its old rows stay in the shared database until you purge them (docs/ARCHITECTURE-DB-PER-TENANT.md).
import { sql } from 'kysely';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { moveToOwnDatabase } from '../src/move.js';

const slug = process.argv[2]; if (!slug) { console.error('usage: move-tenant.ts <company-code>'); process.exit(1); }
const app = await buildApp(loadConfig());
try {
  const t = (await sql<any>`select id from tenants where slug = ${slug}`.execute(app.deps.db.platform)).rows[0]; if (!t) throw new Error(`no company with code "${slug}"`);
  const r = await moveToOwnDatabase(app.deps, t.id, { log: (m) => console.log('·', m) }); console.log('DONE', r.database); console.table(r.tables);
} catch (e: any) { console.error('FAILED, the company was put back as it was:', e.message); process.exitCode = 1; } finally { await app.close(); }
