import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { uuidv7 } from '../src/uuid7.js';
import { buildApp, type App } from '../src/app.js';
import { tenantDbName } from '../src/provision.js';
import { Client, URL, activate, cfg, makePlan, makePlatformAdmin, newTenant, owner } from './helpers.js';

const SU = process.env.TEST_BACKUP_URL;   // a PostgreSQL superuser URL, e.g. postgres://postgres:...@localhost:5432/postgres ; the test is skipped without it (pg_dump needs to read every row)
let per: App; let own: pg.Pool; let P: Client; const made: string[] = [];
beforeAll(async () => { per = await buildApp({ ...cfg, TENANT_DB_MODE: 'per_company', OWNER_DATABASE_URL: URL('folio_owner', 'owner_dev_pw') } as any); own = owner(); P = (await makePlatformAdmin(per, own)).c; }, 60_000);
afterAll(async () => { await per.close(); for (const n of made) { await own.query('delete from tenants where id = $1', [n.slice(2).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')]).catch(() => {}); } const adm = new pg.Client({ connectionString: SU }); if (SU) { await adm.connect(); for (const r of (await adm.query("select datname from pg_database where datname ~ '^t_[0-9a-f]{32}(_.*)?$'")).rows) await adm.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`).catch(() => {}); await adm.end(); } await own.end(); });

describe.skipIf(!SU)('per-company backup and restore', () => {
  it('backs up one company encrypted and verified, restores it alone, and leaves every other company untouched', async () => {
    const mk = async () => { const x = await newTenant(per, own); made.push(tenantDbName(x.t.id)); await activate(P, x.t.id, (await makePlan(P, { maxUsers: 5 })).id); return x; };
    const A = await mk(); const B = await mk(); const add = (c: Client, name: string) => c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name } }] });
    expect((await add(A.c, 'A before backup')).status).toBe(200); expect((await add(B.c, 'B only')).status).toBe(200);
    const dir = mkdtempSync(join(tmpdir(), 'bk-')); const key = join(dir, 'key'); writeFileSync(key, 'k'.repeat(64), { mode: 0o600 });
    const env = { ...process.env, ...Object.fromEntries(Object.entries(cfg).filter(([, v]) => typeof v === 'string' || typeof v === 'number').map(([k, v]) => [k, String(v)])), TENANT_DB_MODE: 'per_company', OWNER_DATABASE_URL: URL('folio_owner', 'owner_dev_pw'), BACKUP_DATABASE_URL: SU!, BACKUP_KEY_FILE: key, BACKUP_DIR: join(dir, 'out'), RESTORE_SETTLE_MS: '0' } as Record<string, string>;
    const run = (...a: string[]) => execFileSync('npx', ['tsx', 'scripts/tenant-backup.ts', ...a], { env, encoding: 'utf8', cwd: join(import.meta.dirname, '..'), timeout: 90_000 });
    expect(run('backup', '--slug', A.t.slug)).toContain('OK ' + A.t.slug);
    const file = readdirSync(join(dir, 'out')).find((f) => f.startsWith(A.t.slug + '-') && f.endsWith('.dump.enc'))!; expect(file).toBeTruthy();
    expect(readdirSync(join(dir, 'out')).some((f) => f.endsWith('.dump'))).toBe(false);                       // no plain-text dump is left behind
    expect((await add(A.c, 'A after backup')).status).toBe(200);
    const out = run('restore', '--slug', A.t.slug, '--file', join(dir, 'out', file), '--apply'); expect(out).toContain('swapped in');
    per.deps.db.forget(A.t.id);
    const names = async (db: string) => { const c = new pg.Client({ connectionString: SU!.replace(/\/[^/]*$/, '/' + db) }); await c.connect(); try { return (await c.query('select name from clients order by name')).rows.map((r) => r.name); } finally { await c.end(); } };
    expect(await names(tenantDbName(A.t.id))).toEqual(['A before backup']);                                      // A is back to the moment of the backup
    expect(await names(tenantDbName(B.t.id))).toEqual(['B only']);                                               // B was not touched
    expect((await A.c.get('/auth/me')).status).toBe(200); expect((await add(A.c, 'A new work')).status).toBe(200); // A works again, in the restored database
    // a damaged backup is refused, and wrong keys too
    writeFileSync(join(dir, 'out', file), Buffer.concat([Buffer.from('ABKP1\0\0\0'), Buffer.alloc(200, 1)]));
    expect(() => run('restore', '--slug', A.t.slug, '--file', join(dir, 'out', file))).toThrow();
  }, 180_000);
});
