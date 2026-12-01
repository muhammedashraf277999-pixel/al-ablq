// Proves the Windows client's behaviour in a real browser, against a real server that is STOPPED and STARTED during the run (the exe itself is built for Windows; the same Go code runs here as a Linux binary):
//   sign in through the client -> stop the server -> the app still opens, an entry is saved on this computer -> start the server -> the entry arrives once.
// Usage (from server/):  npx tsx scripts/client-e2e.ts
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { sql } from 'kysely';
import { buildApp } from '../src/app.js';
import { uuidv7 } from '../src/uuid7.js';
import { PW, activate, cfg, makePlan, makePlatformAdmin, newTenant, owner } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const SERVER = 3600, CLIENT = 47831, ROOT = new URL('../../', import.meta.url).pathname;
const log = (m: string) => console.log('› ' + m); const assert = (c: unknown, m: string) => { if (!c) throw new Error('ASSERT: ' + m); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

execFileSync('go', ['build', '-o', '/tmp/mm-client', '.'], { cwd: ROOT + 'client-windows', stdio: 'inherit' });
const setup = await buildApp(cfg); const own = owner(); const P = (await makePlatformAdmin(setup, own)).c;   // creates the company and its data (default API prefix, in-process)
const { t, c } = await newTenant(setup, own); await activate(P, t.id, (await makePlan(P, { maxUsers: 5 })).id);
const hash = await setup.deps.passwords.hash(PW); const email = `sara@${t.slug}.test`;
await setup.deps.db.withTenant(t.id, async ({ trx }) => {
  const role = (await sql<any>`select id from roles where lower(name) = 'employee' or permissions @> '{"time":["create"]}'::jsonb order by (lower(name) = 'employee') desc limit 1`.execute(trx)).rows[0].id;
  await sql`insert into users (tenant_id, email, full_name, password_hash, status, role_id, email_verified_at) values (${t.id}, ${email}, 'Sara Staff', ${hash}, 'ACTIVE', ${role}, now())`.execute(trx);
});
const clientId = uuidv7(), projectId = uuidv7();
await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'client', op: 'create', id: clientId, data: { name: 'Desktop Client Co' } }, { opId: uuidv7(), entity: 'project', op: 'create', id: projectId, data: { clientId, code: 'DESK-1', name: 'Desktop project', currency: 'EGP', contractMinor: 100000, budgetMinor: 50000 } }] });
await c.post('/sync', { ops: [{ opId: uuidv7(), entity: 'project', op: 'transition', id: projectId, action: 'start', baseVersion: 1 }] });

// the real server, listening on a port; it is the one we stop and start again
const live = await buildApp({ ...cfg, API_PREFIX: '/api', WEB_DIST: ROOT + 'web/dist', ALLOWED_ORIGINS: `http://127.0.0.1:${SERVER}`, APP_URL: `http://127.0.0.1:${SERVER}`, BASE_DOMAIN: '127.0.0.1' } as any);
await live.fastify.listen({ port: SERVER, host: '127.0.0.1' }); const srv = live.fastify.server;
const stop = async () => { await new Promise<void>((r) => { srv.close(() => r()); (srv as any).closeAllConnections?.(); }); };
const start = () => new Promise<void>((r) => srv.listen(SERVER, '127.0.0.1', () => r()));

const exe = spawn('/tmp/mm-client', ['--no-window', '--port', String(CLIENT)], { env: { ...process.env, MUHANDES_HOME: '/tmp/mm-home-' + Date.now(), MUHANDES_ALLOW_HTTP: '1' }, stdio: 'inherit' });
const cleanup = async () => { exe.kill(); await live.close().catch(() => {}); await setup.close().catch(() => {}); await own.end().catch(() => {}); };
let browser: any;
try {
  for (let i = 0; i < 40; i++) { try { if ((await (await fetch(`http://localhost:${CLIENT}/__ping`)).text()) === 'muhandes') break; } catch { /* starting */ } await sleep(250); }
  const home = `http://localhost:${CLIENT}`;
  // first run: no server known yet -> the setup page; the address is checked against the real server
  const st0 = await (await fetch(home + '/__status')).json(); assert(st0.configured === false, 'starts unconfigured');
  browser = await chromium.launch(); const ctx = await browser.newContext({ locale: 'en-GB', viewport: { width: 1280, height: 800 } }); const page = await ctx.newPage();
  await page.goto(home + '/'); await page.waitForURL('**/__setup'); await page.locator('input[name=server]').fill(`http://127.0.0.1:${SERVER}`); await page.locator('button').click(); await page.waitForURL(home + '/');
  assert((await (await fetch(home + '/__status')).json()).online === true, 'reports the server online'); log('setup accepted the real server');
  // sign in THROUGH the client
  await page.goto(home + '/login'); const f = page.locator('form input'); await f.nth(0).fill(email); await f.nth(1).fill(t.slug); await f.nth(2).fill(PW); await f.nth(2).press('Enter');
  await page.waitForURL(home + '/', { timeout: 20000 }); await page.getByRole('button', { name: /تخطي|Skip/ }).click({ timeout: 6000 }).catch(() => {}); log('signed in through the client');
  await page.goto(home + '/time'); await page.locator('form[aria-label] input[pattern]').waitFor({ timeout: 20000 });
  await page.evaluate(async () => { await navigator.serviceWorker.ready; }); await page.reload(); await page.waitForFunction(() => !!navigator.serviceWorker.controller); await page.locator('form[aria-label] input[pattern]').waitFor();
  await page.waitForFunction(() => (document.querySelector('form[aria-label] select') as HTMLSelectElement | null)?.options.length! > 0, null, { timeout: 30000 });   // the projects have been pulled and stored on this computer
  await page.goto(home + '/payslips'); await page.waitForLoadState('networkidle'); await sleep(1000);   // finance data is saved on this computer while the server is reachable
  await sleep(500);
  // the server goes away
  await stop(); await sleep(500); assert((await (await fetch(home + '/__status')).json()).online === false, 'reports the server offline'); log('server stopped');
  // the app still opens (fresh navigation, not from memory) and shows the saved-on-this-computer state
  const page2 = await ctx.newPage(); await page2.goto(home + '/time'); await page2.locator('form[aria-label] input[pattern]').waitFor({ timeout: 20000 }); log('the app opened while the server is down');
  await page2.locator('form[aria-label] input[pattern]').fill('0:45'); await page2.screenshot({ path: '/tmp/client-debug.png' }).then(() => page2.locator('form[aria-label]').getByRole('button').last().click());
  await page2.getByRole('row').filter({ hasText: '0:45' }).waitFor({ timeout: 15000 }); await page2.getByTestId('sync-pending').waitFor(); log('entry saved on this computer, marked pending');
  await page2.reload(); await page2.getByRole('row').filter({ hasText: '0:45' }).waitFor(); await page2.getByTestId('sync-pending').waitFor(); log('pending entry survived a reload');
  await page2.goto(home + '/payslips'); await page2.getByTestId('stale-banner').waitFor({ timeout: 15000 }).catch(async (e: any) => { await page2.screenshot({ path: '/tmp/stale-fail.png' }); console.log(page2.url(), (await page2.locator('main').innerText().catch(() => '')).slice(0, 300)); throw e; }); log('payslips screen opened from the saved copy with a clear "last saved" notice');
  await page2.goto(home + '/local-report'); await page2.locator('table tbody tr').first().waitFor({ timeout: 15000 }); assert(/0\.8|0\.7/.test(await page2.locator('table tbody tr').first().innerText()), 'live report counts the 45 minutes entered offline'); log('live local report shows the offline entry');
  const cnt = async () => Number((await sql<any>`select count(*)::int c from time_entries where minutes = 45 and tenant_id = ${t.id}`.execute(setup.deps.db.platform)).rows[0]?.c ?? 0);
  assert((await cnt()) === 0, 'nothing reached the server while it was down');
  await page2.screenshot({ path: '/tmp/client-offline.png' });
  // the server returns: the entry is sent once, in order
  await start(); await sleep(500); await page2.getByTestId('sync-pending').waitFor({ state: 'detached', timeout: 60000 });
  for (let i = 0; i < 40 && (await cnt()) < 1; i++) await sleep(250); assert((await cnt()) === 1, 'the entry arrived exactly once'); log('server back: the entry arrived exactly once');
  console.log('\nCLIENT E2E PASSED');
} catch (e: any) { console.error('CLIENT E2E FAILED:', e.message); process.exitCode = 1; } finally { await browser?.close().catch(() => {}); await cleanup(); process.exit(process.exitCode ?? 0); }
