import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client, PW, activate, idem, lastMail, makePlan, makePlatformAdmin, newTenant, owner, signIn, start, tokenIn, uniq } from './helpers.js';
import { parseCsv, safeCell, toCsv } from '../src/csv.js';
import { uuidv7 } from '../src/uuid7.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool; let P: Client;
beforeAll(async () => { app = await start(); own = owner(); P = (await makePlatformAdmin(app, own)).c; });
afterAll(async () => { await app.close(); await own.end(); });

const csv = (c: Client, path: string, body: string) => c.req('POST', path, { body: body as any, headers: { 'content-type': 'text/csv' } });
async function company() {
  const { t, c } = await newTenant(app, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
  const code = (await c.post('/admin/join-links', { ttlDays: 7 })).body.code as string; const roles = (await c.get('/admin/roles')).body.roles as any[];
  const email = `emp.${uniq('m')}@${t.slug}.test`; const k = new Client(app, t.slug);
  await k.post('/join/' + t.slug, { code, fullName: 'Eman Employee', email, password: PW }, { csrf: false });
  await k.post('/auth/verify-email', { token: tokenIn(await lastMail(own, email, 'Verify your email')) });
  const id = (await app.deps.db.withTenant(t.id, ({ trx }) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirstOrThrow())).id as string;
  await c.post(`/admin/users/${id}/decision`, { decision: 'approve', roleId: roles.find((r) => r.name === 'Employee').id }, { headers: idem() });
  await signIn(k, t, email, PW, { totp: '' });
  return { t, c, k };
}

describe('csv helpers', () => {
  it('parses quotes, embedded newlines, BOM and semicolon files', () => {
    expect(parseCsv('﻿name,notes\r\n"Nile, Co","line1\nline2"\r\nPlain,"say ""hi"""\r\n')).toEqual([['name', 'notes'], ['Nile, Co', 'line1\nline2'], ['Plain', 'say "hi"']]);
    expect(parseCsv('name;email\nأحمد;a@b.co\n')).toEqual([['name', 'email'], ['أحمد', 'a@b.co']]);
  });
  it('neutralises spreadsheet formulas', () => {
    expect(safeCell('=HYPERLINK("http://evil")')).toBe('"\'=HYPERLINK(""http://evil"")"'); expect(safeCell('+1 555')).toBe("'+1 555"); expect(safeCell('Normal')).toBe('Normal');
    expect(toCsv(['a'], [['@cmd']])).toContain("'@cmd");
  });
});

describe('export and import', () => {
  it('imports clients and projects with a dry run first, skips duplicates, reports row errors', async () => {
    const { c } = await company();
    const file = 'name,email,phone,tax_id,notes\nNile Holdings,info@nile.test,+20 100 123 4567,TX-1,"VIP, pays late"\nNile Holdings,dup@nile.test,,,\nBad Email,not-an-email,,,\nGiza Builders,,,,\n';
    const dry = (await csv(c, '/import/clients', file)).body; expect(dry).toMatchObject({ dryRun: true, total: 4, ok: 2, failed: 2 });
    expect((await c.get('/sync/changes')).body.changes.clients).toHaveLength(0); // a dry run writes nothing
    const real = (await csv(c, '/import/clients?dryRun=0', file)).body; expect(real).toMatchObject({ dryRun: false, ok: 2, failed: 2 });
    expect(real.errors).toEqual([{ row: 3, code: 'DUPLICATE' }, { row: 4, code: expect.stringMatching(/VALIDATION|INVALID/) }]);
    expect((await csv(c, '/import/clients?dryRun=0', file)).body.ok).toBe(0); // running it again creates nothing
    const projects = 'code;name;client;currency;budget\nP-100;Tower A;Nile Holdings;EGP;1500.50\nP-101;Tower B;Unknown Co;EGP;10\nP-102;Tower C;giza builders;EGP;abc\n';
    const pr = (await csv(c, '/import/projects?dryRun=0', projects)).body; expect(pr).toMatchObject({ ok: 1, failed: 2 });
    expect(pr.errors.map((e: any) => e.code).sort()).toEqual(['BAD_BUDGET', 'CLIENT_NOT_FOUND']);
    const got = (await c.get('/sync/changes')).body.changes.projects[0]; expect(got).toMatchObject({ code: 'P-100', budgetMinor: 150050 });
    expect((await csv(c, '/import/clients', 'email\nx@y.z\n')).body.error.code).toBe('MISSING_COLUMN');
    expect((await csv(c, '/import/clients', 'name\n' + Array.from({ length: 2001 }, (_, i) => 'C' + i).join('\n'))).status).toBe(413);
  });
  it('exports with decrypted fields, formula-safe cells, an audit entry, and only the caller\'s own company', async () => {
    const a = await company(); const b = await company();
    await a.c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: '=SUM(1+1)', phone: '+20 100 000 0000' } }] });
    await b.c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: uuidv7(), data: { name: 'Other Company Client' } }] });
    const ex = await a.c.get('/export/clients'); expect(ex.status).toBe(200); expect(ex.headers['content-type']).toContain('text/csv'); expect(String(ex.headers['content-disposition'])).toContain('attachment');
    const text = ex.raw.body; expect(text.startsWith('﻿')).toBe(true); expect(text).toContain("'=SUM(1+1)"); expect(text).toContain('+20 100 000 0000'); expect(text).not.toContain('Other Company Client');
    expect(JSON.stringify((await a.c.get('/admin/audit')).body)).toContain('data.exported');
  });
  it('needs the export permission', async () => {
    const co = await company();
    expect((await co.k.get('/export/clients')).status).toBe(403);
    expect((await co.k.get('/export/invoices')).status).toBe(403);
    expect((await csv(co.k, '/import/clients?dryRun=0', 'name\nSneaky Client\n')).body.ok).toBe(0); // employees cannot create clients, so nothing is imported
    expect((await co.c.get('/export/nothing')).status).toBe(400);
  });
});

describe('backup', () => {
  it('owner exports a backup and re-import is idempotent; employees cannot', async () => {
    const a = await company(); const b = await company();
    await csv(a.c, '/import/clients?dryRun=0', 'name\nBackup Co\n');
    const bk = await a.c.get('/export/backup'); expect(bk.status).toBe(200);
    expect(String(bk.headers['content-disposition'])).toContain('folio-backup'); expect(JSON.stringify(bk.body)).not.toMatch(/password|salary/i);
    expect(bk.body.clients.map((x: any) => x.name)).toContain('Backup Co');
    expect((await a.k.get('/export/backup')).status).toBe(403);
    const dry = await b.c.post('/import/backup', bk.body); expect(dry.body).toMatchObject({ dryRun: true, clients: { ok: 1 } });
    expect((await b.c.get('/export/backup')).body.clients).toHaveLength(0);
    // ids are global: restoring on the same server into another company is refused; into the same company it is a harmless no-op
    expect((await b.c.post('/import/backup?dryRun=0', bk.body)).body.errors[0].code).toBe('ID_TAKEN');
    expect((await a.c.post('/import/backup?dryRun=0', bk.body)).body.clients).toMatchObject({ ok: 0, skipped: 1 });
    expect((await b.c.post('/import/backup', { app: 'x' })).status).toBe(400);
  });
});
