// Backup and restore of ONE company at a time (each company has its own database), so a company can be restored without touching any other.
//   BACKUP_DATABASE_URL  a PostgreSQL superuser (or BYPASSRLS + read-all) URL, e.g. postgres://postgres:...@db:5432/postgres   (pg_dump must be able to read every row)
//   BACKUP_KEY_FILE      file with the passphrase (same format as deploy/backup.sh); BACKUP_DIR default ./backups-tenants
//   npx tsx scripts/tenant-backup.ts backup [--slug code]                 encrypted, verified copy of every company database (or one)
//   npx tsx scripts/tenant-backup.ts restore --slug code --file f.enc [--apply]   restores into a NEW database next to the live one; --apply then swaps it in (the company is paused for seconds, the old database is kept)
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { sql } from 'kysely';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const [cmd, ...rest] = process.argv.slice(2); const arg = (n: string) => { const i = rest.indexOf('--' + n); return i >= 0 ? rest[i + 1] ?? '' : undefined; };
const SU = process.env.BACKUP_DATABASE_URL; const KEY = process.env.BACKUP_KEY_FILE; const DIR = resolve(process.env.BACKUP_DIR ?? './backups-tenants'); const KEEP = Number(process.env.BACKUP_KEEP ?? 14);
if (!SU || !KEY) { console.error('BACKUP_DATABASE_URL and BACKUP_KEY_FILE are required'); process.exit(2); }
const withDb = (name: string) => { const u = new URL(SU); u.pathname = '/' + name; return u.toString(); };
const run = (bin: string, args: string[], env: Record<string, string> = {}) => { const r = spawnSync(bin, args, { encoding: 'utf8', env: { ...process.env, ...env } }); if (r.status !== 0) throw new Error(`${bin} failed: ${(r.stderr || r.stdout).slice(0, 300)}`); return r.stdout; };
const crypt = (mode: string, a: string, b: string) => run('node', [resolve(import.meta.dirname, '../../deploy/windows/crypt.mjs'), mode, a, b, KEY]);
const NAME = /^t_[0-9a-f]{32}$/; const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

const app = await buildApp(loadConfig()); const ctl = app.deps.db.platform;
try {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const tenants = (await sql<any>`select slug, db_name from tenants where db_name is not null and db_state = 'READY' ${arg('slug') ? sql`and slug = ${arg('slug')}` : sql``} order by slug`.execute(ctl)).rows;
  if (cmd === 'backup') {
    if (!tenants.length) throw new Error('no company with its own database' + (arg('slug') ? ` named ${arg('slug')}` : ''));
    let failed = 0;
    for (const t of tenants) {
      if (!NAME.test(t.db_name)) continue; const s = stamp(); const raw = join(DIR, `.${t.slug}-${s}.dump`); const out = join(DIR, `${t.slug}-${s}.dump.enc`);
      try {
        run('pg_dump', ['-Fc', '--no-owner', '-f', raw, withDb(t.db_name)]); if (statSync(raw).size < 1000) throw new Error('dump is empty');
        crypt('enc', raw, out); crypt('verify', out, '-');                                  // the tag proves the file is whole and the key is right
        run('pg_restore', ['--list', raw]);                                                  // the dump itself is readable by PostgreSQL
        console.log('OK', t.slug, out);
      } catch (e: any) { failed++; rmSync(out, { force: true }); console.error('FAILED', t.slug, e.message); } finally { rmSync(raw, { force: true }); }
      const mine = readdirSync(DIR).filter((f) => f.startsWith(t.slug + '-') && f.endsWith('.dump.enc')).sort(); for (const old of mine.slice(0, Math.max(0, mine.length - KEEP))) rmSync(join(DIR, old), { force: true });   // keep the newest KEEP per company
    }
    process.exitCode = failed ? 1 : 0;
  } else if (cmd === 'restore') {
    const slug = arg('slug'); const file = arg('file'); if (!slug || !file) throw new Error('--slug and --file are required'); const t = tenants[0]; if (!t) throw new Error('no such company with its own database');
    const enc = resolve(file); if (!NAME.test(t.db_name)) throw new Error('bad database name');
    const newName = `${t.db_name}_r${stamp().slice(2, 12)}`;   // a new, unique name next to the live database
    const raw = enc.replace(/\.enc$/, '') + '.tmp';
    try {
      crypt('dec', enc, raw);
      run('psql', [withDb('postgres'), '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE "${newName}" OWNER folio_owner CONNECTION LIMIT ${app.deps.cfg.TENANT_DB_CONN_LIMIT}`]);   // owned by the application's owner role, with the same per-company connection cap
      run('pg_restore', ['--no-owner', '--role=folio_owner', '-d', withDb(newName), raw]);
      console.log('restored into', newName, '(the live database is untouched)');
      if (rest.includes('--apply')) {
        await sql`update tenants set db_state = 'MOVING' where id = (select id from tenants where slug = ${slug})`.execute(ctl); await new Promise((r) => setTimeout(r, Number(process.env.RESTORE_SETTLE_MS ?? 11_000)));   // let every server stop using it
        const old = `${t.db_name}_old${stamp().slice(2, 12)}`;
        run('psql', [withDb('postgres'), '-v', 'ON_ERROR_STOP=1', '-c', `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('${t.db_name}', '${newName}') AND pid <> pg_backend_pid()`, '-c', `ALTER DATABASE "${t.db_name}" RENAME TO "${old}"`, '-c', `ALTER DATABASE "${newName}" RENAME TO "${t.db_name}"`]);
        await sql`update tenants set db_state = 'READY' where slug = ${slug}`.execute(ctl); console.log('swapped in; the previous database was kept as', old);
      } else console.log('to use it: re-run with --apply (the company is paused for ~11 s)');
    } finally { rmSync(raw, { force: true }); }
  } else throw new Error('usage: backup [--slug code] | restore --slug code --file f.enc [--apply]');
} catch (e: any) { console.error(e.message); process.exitCode = 1; } finally { await app.close(); }
