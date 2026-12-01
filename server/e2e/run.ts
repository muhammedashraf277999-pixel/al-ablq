// Real-browser smoke test. Boots the production setup (API under /api, SPA served by the same server, same origin),
// drives it with Chromium, asserts the flows work and the console is clean (no CSP violations), and saves screenshots.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { generate } from 'otplib';
import { migrate } from '../scripts/migrate.js';
import { dict } from '../../web/src/i18n.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const STUDIO = 3101, PORT = 3100, BASE = `http://localhost:${PORT}`, SHOTS = new URL('../shots/', import.meta.url).pathname;
const DB = 'folio_e2e'; const T = dict.ar; const E = dict.en;
const sh = (c: string) => spawnSync('su', ['postgres', '-c', c], { encoding: 'utf8' });
const one = (db: string, sql: string) => sh(`psql -At -d ${db} -c "${sql.replace(/"/g, '\\"')}"`).stdout.trim();
/** Reads from the main database and, when every company has its own database (TENANT_DB_MODE=per_company), from all of them: counts are added up, other answers come from the first database that has one. */
const q = (sql: string) => {
  const rs = [one(DB, sql)];
  if (process.env.TENANT_DB_MODE === 'per_company') for (const d of one('postgres', `select datname from pg_database where datname ~ '^t_[0-9a-f]{32}$'`).split('\n').filter(Boolean)) rs.push(one(d, sql));
  const have = rs.filter((x) => x !== '');
  if (have.length && have.every((x) => /^-?\d+$/.test(x)) && /count\(/i.test(sql)) return String(have.reduce((a, x) => a + Number(x), 0));
  return have[0] ?? '';
};
const log = (...a: unknown[]) => console.log('›', ...a);
const assert = (c: unknown, m: string) => { if (!c) throw new Error('ASSERT FAILED: ' + m); };

// ---- environment: fresh database + server ----
sh(`bash ${new URL('../scripts/db-setup.sh', import.meta.url).pathname} ${DB} >/dev/null`);
if (process.env.TENANT_DB_MODE === 'per_company') for (const d of one('postgres', `select datname from pg_database where datname ~ '^t_[0-9a-f]{32}$'`).split('\n').filter(Boolean)) sh(`psql -q -c 'DROP DATABASE IF EXISTS "${d}" WITH (FORCE)'`);   // company databases left by an earlier run
sh(`psql -q -c 'DROP DATABASE IF EXISTS ${DB} WITH (FORCE)'`); sh(`createdb -O folio_owner ${DB}`); sh(`psql -q -d ${DB} -c 'CREATE EXTENSION pgcrypto'`);
const url = (r: string, p: string) => `postgres://${r}:${p}@localhost:5432/${DB}`;
await migrate(url('folio_owner', 'owner_dev_pw'));
const env = { ...process.env, NODE_ENV: 'development', PORT: String(PORT), STUDIO_PORT: String(STUDIO), APP_DATABASE_URL: url('folio_app', 'app_dev_pw'), PLATFORM_DATABASE_URL: url('folio_platform', 'platform_dev_pw'),
  OWNER_DATABASE_URL: url('folio_owner', 'owner_dev_pw'), REDIS_URL: 'redis://localhost:6379/2', JWT_SECRET: 'e'.repeat(48), PASSWORD_PEPPER: 'f'.repeat(48), CSRF_SECRET: 'g'.repeat(48),
  KEK_BASE64: Buffer.alloc(32, 9).toString('base64'), API_PREFIX: '/api', WEB_DIST: new URL('../../web/dist', import.meta.url).pathname, ALLOWED_ORIGINS: BASE, APP_URL: BASE, ALLOW_TENANT_HEADER: 'false',
  PLATFORM_ADMIN_EMAIL: 'root@platform.test', PLATFORM_ADMIN_PASSWORD: 'Platf0rm-Admin-Pass!' };
spawnSync('redis-cli', ['-n', '2', 'flushdb']);
const seed = spawnSync('npx', ['tsx', 'scripts/seed-platform-admin.ts'], { env, encoding: 'utf8', cwd: new URL('..', import.meta.url).pathname });
const platformSecret = /secret=([A-Z2-7]+)/.exec(seed.stdout)?.[1]; assert(platformSecret, 'platform admin seeded: ' + seed.stdout + seed.stderr);
const server = spawn('node', ['--import', 'tsx', 'src/server.ts'], { env, cwd: new URL('..', import.meta.url).pathname, stdio: ['ignore', 'pipe', 'pipe'] });
let serverErr = ''; server.stderr.on('data', (d) => (serverErr += d)); server.stdout.on('data', () => {});
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${BASE}/api/public/config`)).ok) break; } catch { /* booting */ } await new Promise((r) => setTimeout(r, 250)); }
assert((await fetch(`${BASE}/api/public/config`)).ok, 'server up ' + serverErr);

// ---- platform console (API): create a plan, later activate the company ----
class Platform {
  cookie = ''; csrf = '';
  async call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const r = await fetch(`http://localhost:${STUDIO}/api` + path, { method, headers: { 'content-type': 'application/json', cookie: this.cookie, 'x-csrf-token': this.csrf, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const c = r.headers.getSetCookie().map((x) => x.split(';')[0]).find((x) => x.startsWith('__Host-pat=')); if (c) this.cookie = c;
    return { status: r.status, body: await r.json().catch(() => null) as any };
  }
  async login() { const r = await this.call('POST', '/platform/auth/login', { email: 'root@platform.test', password: 'Platf0rm-Admin-Pass!', totp: await generate({ secret: platformSecret! }) }); this.csrf = r.body.csrfToken; assert(r.status === 200, 'platform login'); }
}
const P = new Platform(); await P.login();
const plan = (await P.call('POST', '/platform/plans', { code: 'studio', name: 'Studio', currency: 'EGP', prices: { m3: 600000, m6: 1100000, m12: 2000000 }, maxUsers: 25, features: { time: true } })).body;
assert(plan.id, 'plan created');
log('platform admin + plan ready');

// ---- browser ----
const browser = await chromium.launch();
const problems: string[] = [];
{ // operator console in the browser: sign in with TOTP, see the plan, activate nothing (no company yet)
  const pp = await browser.newPage(); pp.setDefaultTimeout(12_000);
  // isolation: the studio is invisible on the public port, and the studio port serves nothing else
  assert((await fetch(`${BASE}/api/platform/plans`)).status === 404, 'studio API hidden on public port'); assert((await fetch(`${BASE}/platform`)).status === 404, 'studio page hidden on public port');
  assert((await fetch(`http://localhost:${STUDIO}/api/auth/me`)).status === 404, 'customer API absent on studio port'); const root = await fetch(`http://localhost:${STUDIO}/`, { redirect: 'manual' }); assert(root.status === 302 && root.headers.get('location') === '/platform', 'studio root redirects to console');
  await pp.goto(`http://localhost:${STUDIO}/platform`);
  await pp.fill('input[type=email]', 'root@platform.test'); await pp.fill('input[type=password]', 'Platf0rm-Admin-Pass!');
  await pp.fill('input[autocomplete=one-time-code]', await generate({ secret: platformSecret!, epoch: Math.floor(Date.now() / 1000) + 30 }));
  await pp.click('button.primary'); await pp.waitForSelector('button[role=tab], [role=alert]'); if (await pp.locator('[role=alert]').count()) throw new Error('platform UI login: ' + await pp.locator('[role=alert]').innerText());
  await pp.click('button[role=tab]:has-text("Plans")'); await pp.waitForSelector('text=Studio');
  await pp.click('button[role=tab]:has-text("Operations")'); await pp.getByTestId('ops').waitFor(); await pp.getByText('Server processes').waitFor(); await pp.getByText('Application instances').waitFor();
  assert((await pp.getByTestId('ops').innerText()).includes('Deployment history'), 'operations centre renders'); await pp.waitForTimeout(600); await pp.screenshot({ path: SHOTS + '41-operations-center.png', fullPage: true });
  if (process.env.SCREENS) { // screenshots of the newer screens, with real content published through the API first (SCREENS=1 npx tsx e2e/run.ts; takes ~3 minutes longer)
    const shotTab = async (top: string, sub: string | null, name: string, wait?: string) => { await pp.click(`button[role=tab]:has-text("${top}")`); if (sub) await pp.click(`button[role=tab]:has-text("${sub}")`); if (wait) await pp.getByText(wait).first().waitFor(); await pp.waitForTimeout(500); await pp.screenshot({ path: SHOTS + name + '.png', fullPage: true }); };
    await P.call('POST', '/platform/legal/terms', { titleAr: 'شروط الاستخدام', bodyAr: 'يسري الاشتراك على الشركة المسجّلة فقط.\nلا يجوز مشاركة الحساب.', titleEn: 'Terms of use', bodyEn: 'A subscription belongs to the registered company only.\nAccounts may not be shared.', notify: true, requireAck: true });
    await P.call('POST', '/platform/legal/privacy', { titleEn: 'Privacy policy', bodyEn: 'Your company data is kept in its own database and is never sold.', titleAr: 'سياسة الخصوصية', bodyAr: 'بيانات شركتك محفوظة في قاعدة بيانات خاصة بها ولا تُباع.', notify: false });
    await P.call('POST', '/platform/legal/pricing', { titleEn: 'Pricing', bodyEn: 'Prices are per company, per period. Payment by bank transfer.', notify: false });
    await P.call('POST', '/platform/incidents', { title: 'Slow sign-in for some companies', severity: 'minor', note: 'Investigating password hashing queue' });
    await P.call('POST', '/platform/announcements', { kind: 'maintenance', titleEn: 'Planned maintenance tonight', titleAr: 'صيانة مجدولة الليلة', bodyEn: 'Short pause of 10 minutes.', bodyAr: 'توقف قصير لمدة 10 دقائق.', audience: { type: 'all' }, channels: ['in_app'], requireAck: true, tz: 'Africa/Cairo', eventAt: new Date(Date.now() + 86400000).toISOString() }).catch(() => {});
    await P.call('POST', '/platform/releases', { version: '63.0.0', environment: 'staging', notes: 'Database per company' });
    await shotTab('Health', 'Alerts', '50-health-alerts'); await shotTab('Health', 'Errors', '51-health-errors'); await shotTab('Health', 'Incidents', '52-health-incidents', 'Slow sign-in'); await shotTab('Health', 'Security', '53-health-security'); await shotTab('Health', 'Announcements', '54-health-announcements');
    await shotTab('Developer', 'Connections', '55-integrations-connections', 'Services that need an outside account'); await shotTab('Developer', 'Legal', '56-integrations-legal', 'Terms of use'); await shotTab('Developer', 'Email', '57-integrations-email'); await shotTab('Developer', 'Push', '58-integrations-push');
    await shotTab('Developer', 'Domains', '59-integrations-domains'); await shotTab('Developer', 'Releases', '60-integrations-releases', '63.0.0'); await shotTab('Developer', 'Maintenance', '61-integrations-maintenance'); await shotTab('Developer', 'Usage', '62-integrations-usage');
    log('waiting for the operations history to collect samples (one per minute)...'); for (let i = 0; i < 40 && ((await P.call('GET', '/platform/ops/history?minutes=60')).body.samples?.length ?? 0) < 3; i++) await pp.waitForTimeout(5000);
    await pp.click('button[role=tab]:has-text("Operations")'); await pp.getByText('History').first().waitFor(); await pp.waitForTimeout(800); await pp.screenshot({ path: SHOTS + '63-operations-history.png', fullPage: true });
  }
  await pp.screenshot({ path: SHOTS + 'platform-console.png' }); await pp.close(); log('platform console UI OK, operations centre loads');
}

const pages: any[] = [];
const watch = (page: any, who: string) => {
  pages.push(page);
  page.setDefaultTimeout(12_000);
  page.on('console', (m: any) => {
    const x = m.text();
    // 401/403 on /auth/me and on login attempts are expected (the browser always logs them); CSP violations and 5xx are not.
    if (/ERR_INTERNET_DISCONNECTED/.test(x)) return;
    if (/Content Security Policy/i.test(x) || /status of 5\d\d/.test(x) || (m.type() === 'error' && !/status of 40[1-4]/.test(x))) problems.push(`${who} console: ${x.slice(0, 300)}`);
  });
  page.on('pageerror', (e: any) => problems.push(`${who} pageerror: ${e.message}`));
  page.on('requestfailed', (r: any) => { if (!/ERR_INTERNET_DISCONNECTED/.test(r.failure()?.errorText ?? '')) problems.push(`${who} requestfailed: ${r.url()}`); }); // going offline on purpose is not a problem
};
browser.on('disconnected', () => {});
// tsx wraps named functions in an esbuild helper (__name) that does not exist inside the browser when Playwright serialises evaluate() callbacks.
const ctx = async (opts: object = {}) => { const c = await browser.newContext({ baseURL: BASE, deviceScaleFactor: 2, viewport: { width: 1360, height: 860 }, locale: 'ar-EG', reducedMotion: 'reduce', ...opts }); await c.addInitScript(() => { const g = Storage.prototype.getItem; Storage.prototype.getItem = function (k: string) { return k.startsWith('folio.tour.') ? '1' : k === 'folio.side.open' ? '{"navTeam":true,"navMoney":true,"navAdmin":true}' : g.call(this, k); }; });
  await c.addInitScript('window.__name = window.__name || ((f) => f);'); return c; };
const shot = (page: any, name: string) => page.screenshot({ path: `${SHOTS}${name}.png` });
const mailBody = (to: string, subject: string) => q(`select body from email_outbox where to_email='${to}' and subject='${subject}' order by id desc limit 1`);
const tokenOf = (b: string) => b.split('token=')[1].trim();
const slug = 'atelier-' + Date.now().toString(36).slice(-5); const ownerEmail = `owner@${slug}.test`; const PW = 'Str0ng-Passw0rd!';

try {
  // 1 ── owner registers a company
  const owner = await ctx({ colorScheme: 'dark' }); const op = await owner.newPage(); watch(op, 'owner');
  await op.goto('/login'); await op.waitForSelector('form'); await shot(op, '01-login-ar');
  await op.getByRole('link', { name: T.register }).click();
  const f = op.locator('form input'); await op.waitForLoadState('networkidle');
  for (let attempt = 0; attempt < 4; attempt++) { // the page may finish loading its settings and redraw while the fields are being filled: fill again until every field really holds its value
    await f.nth(0).fill('Atelier Nile Architects'); await f.nth(1).fill(slug); await f.nth(2).fill('Layla Hassan'); await f.nth(3).fill(ownerEmail); await f.nth(4).fill(PW);
    if ((await f.nth(0).inputValue()) === 'Atelier Nile Architects' && (await f.nth(1).inputValue()) === slug && (await f.nth(4).inputValue()) === PW) break; await op.waitForTimeout(400);
  }
  await shot(op, '02-register-ar'); await op.getByRole('button', { name: T.register }).click();
  await op.getByText(T.checkEmailBody).waitFor(); log('registered');

  // 2 ── verify email (token read from the dev outbox), sign in, mandatory 2FA enrolment
  await op.goto('/verify-email?token=' + tokenOf(mailBody(ownerEmail, 'Verify your email'))); await op.getByText(T.verified).waitFor();
  await op.goto('/login'); const li = op.locator('form input'); await li.nth(0).fill(ownerEmail); await li.nth(1).fill(slug); await li.nth(2).fill(PW);
  await op.getByRole('button', { name: T.signIn }).click(); await op.waitForURL('**/2fa'); await op.locator('img.qr').waitFor();
  const secret = await op.locator('input[readonly]').inputValue(); await shot(op, '03-2fa-enrol');
  await op.locator('input[inputmode=numeric]').fill(await generate({ secret })); await op.getByRole('button', { name: T.enable }).click();
  await op.getByTestId('recovery-codes').waitFor(); const codes = await op.locator('[data-testid=recovery-codes] span').allTextContents(); assert(codes.length === 10, '10 recovery codes shown');
  await shot(op, '04-recovery-codes'); await op.locator('input[type=checkbox]').check(); await op.getByRole('button', { name: T.continue }).click();
  await op.getByText(T.licenseLocked).first().waitFor(); await shot(op, '05-locked-until-licence'); log('2FA enrolled; company locked until licensed');

  // 3 ── platform activates the licence; the owner's very next navigation works
  const tid = q(`select id from tenants where slug='${slug}'`);
  // the locked owner asks to subscribe from the app itself; the operator approves after seeing the payment
  await op.getByTestId('send-request').click(); await op.getByText(T.requestSent).first().waitFor(); await shot(op, '05b-subscription-request');
  const pend = (await P.call('GET', '/platform/license-requests')).body.requests.find((r: any) => r.tenantSlug === slug && r.status === 'PENDING'); assert(pend, 'request reached the operator');
  const act = await P.call('POST', `/platform/license-requests/${pend.id}/approve`, {}); assert(act.status === 200, 'request approved ' + JSON.stringify(act.body));
  await op.reload(); await op.locator('.hero-main h1').waitFor(); await shot(op, '06-dashboard-ar-dark');

  // 4 ── client + project + time
  await op.getByRole('link', { name: T.projects }).click();
  await op.goto('/'); await op.getByTestId('new-client').click(); await op.locator('.modal input').first().fill('Delta Developments'); await op.locator('.modal button.primary').click(); await op.locator('.modal').waitFor({ state: 'detached' });
  await op.goto('/'); await op.getByTestId('new-project-dash').click(); await op.locator('.modal select').first().selectOption({ label: 'Delta Developments' });
  await op.locator('.modal input[dir=ltr]').first().fill('TOW-01'); await op.locator('.modal input[minlength="2"]').first().fill('Oasis Tower'); await op.locator('.modal input[type=number]').first().fill('250000'); await op.locator('.modal input[type=number]').nth(1).fill('900000'); await op.locator('.modal button.primary').click(); await op.locator('.modal').waitFor({ state: 'detached' });
  await op.goto('/projects'); await op.getByText('Oasis Tower').first().click(); await op.getByRole('button', { name: 'بدء', exact: true }).click(); await op.getByRole('button', { name: 'إنجاز', exact: true }).waitFor(); await shot(op, '07-projects');
  await op.getByRole('link', { name: T.time }).click(); await op.waitForURL('**/time'); await op.locator('form[aria-label] select').selectOption({ index: 0 });
  await op.locator('form[aria-label] input[pattern]').fill('2:30');
  await op.getByRole('button', { name: T.create }).click(); await op.getByText('2:30').first().waitFor();
  await op.getByRole('button', { name: T.submit }).first().click(); await op.getByText(T.SUBMITTED).first().waitFor(); log('project + time logged');

  // 5 ── employee joins through an invite link; sits in PENDING_APPROVAL
  await op.getByRole('link', { name: T.team }).click(); await op.getByRole('tab', { name: T.invites }).click(); await op.getByRole('button', { name: T.createInvite }).click();
  await op.getByTestId('invite-qr').waitFor(); assert(await op.getByTestId('invite-qr').evaluate((im: any) => im.src.startsWith('data:image/png') && im.naturalWidth >= 300), 'invite QR rendered'); await shot(op, 'invite-qr');
  const invite = await op.getByTestId('invite-url').inputValue(); assert(invite.includes('/join?slug=') && invite.includes('&code='), 'invite link'); await shot(op, '08-invite');
  const emp = await ctx({ locale: 'en-GB' }); const ep = await emp.newPage(); watch(ep, 'employee'); const empEmail = `sara@${slug}.test`;
  await ep.goto(invite.replace(BASE, '')); const jf = ep.locator('form input');
  await jf.nth(0).fill('Sara Mostafa'); await jf.nth(1).fill(empEmail); await jf.nth(2).fill(PW); await jf.nth(4).fill('Architect'); await shot(ep, '09-join-form');
  await ep.getByRole('button', { name: T.joinSubmit }).click(); await ep.getByText(T.pendingBody).first().waitFor();
  await ep.goto('/login'); const el = ep.locator('form input'); await el.nth(0).fill(empEmail); await el.nth(1).fill(slug); await el.nth(2).fill(PW); await ep.getByRole('button', { name: T.signIn }).click();
  await ep.getByText(T.emailUnverified).waitFor(); // right password, but email not verified yet
  await ep.goto('/verify-email?token=' + tokenOf(mailBody(empEmail, 'Verify your email'))); await ep.getByText(T.verified).waitFor();
  await ep.goto('/login'); await el.nth(0).fill(empEmail); await el.nth(1).fill(slug); await el.nth(2).fill(PW); await ep.getByRole('button', { name: T.signIn }).click();
  await ep.getByText(T.pendingBody).waitFor(); await shot(ep, '10-pending-approval'); log('employee waits for approval');

  // 6 ── owner approves; employee signs in, logs time, submits
  await op.reload(); await op.getByRole('tab', { name: new RegExp(T.requests) }).click(); await op.getByText('Sara Mostafa').waitFor(); await shot(op, '11-join-requests');
  await op.getByRole('button', { name: T.approve }).click(); await op.getByText('Sara Mostafa').waitFor({ state: 'detached' });
  await ep.goto('/login'); await el.nth(0).fill(empEmail); await el.nth(1).fill(slug); await el.nth(2).fill(PW); await ep.getByRole('button', { name: T.signIn }).click();
  await ep.waitForURL(BASE + '/'); await ep.locator('.hero-main h1').waitFor();
  await ep.evaluate(() => localStorage.setItem('folio.prefs', JSON.stringify({ lang: 'en', theme: 'light', accent: 'emerald', density: 'comfy' }))); await ep.reload();
  assert(!(await ep.getByRole('link', { name: E.team }).count()), 'staff cannot see the Team page'); await shot(ep, '12-employee-dashboard-en-light');
  await ep.getByRole('link', { name: E.time }).click(); await ep.locator('form[aria-label] input[pattern]').fill('1:15'); await ep.getByRole('button', { name: E.create }).click();
  await ep.getByText('1:15').first().waitFor(); await ep.getByRole('button', { name: E.submit }).first().click(); await ep.getByText(E.SUBMITTED).first().waitFor();

  // 7 ── owner approves the employee's hours; the dashboard KPI reflects approved work
  await op.getByRole('link', { name: T.time }).click(); await op.getByText(T.toApprove).waitFor(); await shot(op, '13-time-approvals');
  await op.getByRole('button', { name: T.approve }).first().click(); await op.getByText(T.toApprove).waitFor({ state: 'detached' });
  await op.getByRole('link', { name: T.dashboard }).click(); await op.getByTestId('kpi-hours').waitFor();
  const kpi = await op.getByTestId('kpi-hours').innerText(); assert(/2[.٫]5|٢[.٫]٥/.test(kpi), `owner's hours last 7 days = 2.5, got ${kpi}`);

  // 7b ── billing: one-click accounts, invoice from the approved hours, issue, partial payment
  const digits = (x: string) => x.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/٫/g, '.').replace(/٬/g, ',');
  await op.getByRole('link', { name: T.financeNav, exact: true }).click(); await op.getByRole('tab', { name: T.billing, exact: true }).click(); await op.getByRole('button', { name: T.setupAccounts }).click(); await op.getByText(T.fromProject).first().waitFor();
  await op.locator('form input[type=number]').first().fill('200'); await op.getByRole('button', { name: T.create }).click(); await op.getByText(T.DRAFT).first().waitFor();
  await op.getByRole('button', { name: T.issue }).click(); await op.getByText(new RegExp(`INV-${new Date().getUTCFullYear()}-00001`)).first().waitFor();
  const out1 = digits(await op.getByTestId('kpi-outstanding').innerText()); assert(/285/.test(out1), `outstanding = 1.25h x 200 + 14% = 285.00, got ${out1}`);
  await op.getByRole('button', { name: T.recordPayment }).click(); await op.locator('input[aria-label]').fill('100'); await op.getByRole('button', { name: T.save }).click();
  await op.waitForFunction(() => /[١1][٨8][٥5]/.test(document.querySelector('[data-testid=kpi-outstanding]')?.textContent ?? '')); await shot(op, '16-billing');
  await op.locator('a[href^="/billing/"]').first().click(); await op.waitForSelector('.invoice'); const inv = digits(await op.locator('.invoice').innerText());
  assert(/285/.test(inv) && /INV-/.test(inv) && /14/.test(inv), 'invoice detail shows number, tax and total: ' + inv.slice(0, 200)); assert(await op.getByRole('button', { name: T.print }).count() === 1, 'print button'); await shot(op, 'invoice-detail');
  await op.goBack(); await op.getByTestId('kpi-outstanding').waitFor();

  const out2 = digits(await op.getByTestId('kpi-outstanding').innerText()); assert(/185/.test(out2), `after paying 100: 185.00, got ${out2}`);
  assert((await op.getByRole('link', { name: T.financeNav, exact: true }).count()) === 1, 'owner sees one Finance entry'); assert((await op.getByRole('link', { name: T.paymentsNav, exact: true }).count()) === 0, 'payments is inside Finance, not in the sidebar'); assert(!(await ep.getByRole('link', { name: E.financeNav, exact: true }).count()), 'staff cannot see Finance');

  // 7c ── offline-first: queue while offline, survive a reload, encrypted at rest, sync back, resolve a real conflict, wipe on sign-out
  const row = (pg: any, text: string) => pg.getByRole('row').filter({ hasText: text });
  await ep.getByRole('link', { name: E.time }).click(); await ep.locator('form[aria-label] input[pattern]').waitFor();
  await ep.evaluate(async () => { await navigator.serviceWorker.ready; }); await ep.reload(); await ep.waitForFunction(() => !!navigator.serviceWorker.controller); await ep.locator('form[aria-label] input[pattern]').waitFor();
  await emp.setOffline(true); await ep.getByTestId('sync-status').getByText(E.offline).waitFor({ timeout: 8000 }).catch(() => {});
  await ep.locator('form[aria-label] input[pattern]').fill('0:45'); await ep.getByRole('button', { name: E.create }).click();
  await row(ep, '0:45').waitFor(); await ep.getByTestId('sync-pending').waitFor(); assert((await ep.getByTestId('sync-status').innerText()) === E.offline, 'shows Offline');
  assert(q(`select count(*) from time_entries where minutes = 45`) === '0', 'nothing reached the server while offline');
  await ep.reload(); await row(ep, '0:45').waitFor(); await ep.getByTestId('sync-pending').waitFor(); log('offline entry survived an offline page reload');
  const peek = await ep.evaluate(async () => new Promise<{ plain: boolean; extractable: string }>((res) => {
    const r = indexedDB.open('folio-offline-v1'); r.onsuccess = () => {
      const d = r.result; const tx = d.transaction(['outbox', 'kv', 'keys'], 'readonly'); const bins: string[] = []; let key: CryptoKey | undefined;
      const grab = (v: any) => { const walk = (x: any) => { if (x instanceof Uint8Array) bins.push(Array.from(x, (c) => String.fromCharCode(c)).join('')); else if (x && typeof x === 'object') Object.values(x).forEach(walk); }; walk(v); };
      tx.objectStore('outbox').getAll().onsuccess = (e: any) => grab(e.target.result); tx.objectStore('kv').getAll().onsuccess = (e: any) => grab(e.target.result);
      tx.objectStore('keys').get('k').onsuccess = (e: any) => { key = e.target.result; };
      tx.oncomplete = async () => { d.close(); const blob = bins.join('|'); let ex = 'extractable!'; try { await crypto.subtle.exportKey('raw', key!); } catch { ex = 'not extractable'; }
        res({ plain: /minutes|workDate|Oasis|Sara|\\"id\\"|projectId/.test(blob), extractable: ex }); };
    };
  }));
  assert(!peek.plain, 'IndexedDB holds no readable data'); assert(peek.extractable === 'not extractable', 'encryption key cannot be exported'); log('IndexedDB is encrypted; key is non-extractable');
  await emp.setOffline(false); await ep.getByTestId('sync-pending').waitFor({ state: 'detached', timeout: 20000 });
  assert(q(`select count(*) from time_entries where minutes = 45`) === '1', 'queued entry reached the server exactly once'); log('offline entry synced once');

  // two devices, same user: B edits online while A edits offline -> conflict -> A chooses "apply my change on top"
  const empB = await ctx({ locale: 'en-GB' }); const bp = await empB.newPage(); watch(bp, 'employee-B'); await bp.goto('/login'); const bl = bp.locator('form input');
  await bl.nth(0).fill(empEmail); await bl.nth(1).fill(slug); await bl.nth(2).fill(PW); await bp.getByRole('button', { name: T.signIn }).click(); await bp.waitForURL(BASE + '/');
  await bp.getByRole('link', { name: T.time }).click(); await row(bp, '0:45').waitFor();
  await emp.setOffline(true); await ep.getByTestId('sync-status').getByText(E.offline).waitFor({ timeout: 8000 }).catch(() => {});
  await row(ep, '0:45').getByRole('button', { name: E.edit }).click(); await ep.getByLabel(E.duration).last().fill('0:50'); await ep.getByRole('button', { name: E.save }).click(); await ep.getByTestId('sync-pending').waitFor();
  await row(bp, '0:45').getByRole('button', { name: T.edit }).click(); await bp.getByLabel(T.duration).last().fill('1:05'); await bp.getByRole('button', { name: T.save }).click(); await row(bp, '1:05').waitFor();
  assert(q(`select minutes from time_entries where minutes in (65, 50, 45) order by minutes desc limit 1`) === '65', 'device B won on the server');
  await emp.setOffline(false); await ep.getByTestId('sync-issues-link').waitFor({ timeout: 20000 }); await shot(ep, '17-sync-conflict');
  await ep.getByTestId('sync-issues-link').click(); await ep.getByTestId('conflict').waitFor(); await ep.getByRole('button', { name: E.retryMine }).click();
  await ep.getByTestId('sync-issues-link').waitFor({ state: 'detached', timeout: 20000 });
  assert(q(`select minutes from time_entries where minutes in (65, 50) order by minutes limit 1`) === '50', 'my change was applied on top of the server version'); log('conflict detected and resolved');

  // sign-out wipes the device (with a warning when unsynced work exists), then finishes revoking the session when back online
  await ep.getByRole('link', { name: E.time }).click(); await emp.setOffline(true); await ep.locator('form[aria-label] input[pattern]').fill('0:20'); await ep.getByRole('button', { name: E.create }).click(); await ep.getByTestId('sync-pending').waitFor();
  let warned = ''; ep.once('dialog', async (dg: any) => { warned = dg.message(); await dg.accept(); });
  await ep.getByRole('button', { name: E.signOut }).click(); await ep.waitForURL('**/login');
  assert(/1/.test(warned), 'warned about unsynced changes: ' + warned);
  const left = await ep.evaluate(async () => new Promise<number>((res) => { const r = indexedDB.open('folio-offline-v1'); r.onsuccess = () => { const tx = r.result.transaction(['outbox', 'kv', 'keys'], 'readonly'); let n = 0;
    for (const st of ['outbox', 'kv', 'keys']) tx.objectStore(st).count().onsuccess = (e: any) => { n += e.target.result; }; tx.oncomplete = () => { r.result.close(); res(n); }; }; }));
  assert(left === 0, 'local data wiped on sign-out'); assert(q(`select count(*) from time_entries where minutes = 20`) === '0', 'the unsynced entry was discarded, not sent');
  await emp.setOffline(false); await ep.reload(); await ep.waitForURL('**/login'); await ep.waitForTimeout(500);
  assert((await ep.evaluate(async () => (await fetch('/api/auth/me')).status)) === 401, 'server session revoked after offline sign-out'); log('sign-out wipe + deferred revoke OK');

  // 8 ── appearance studio + mobile
  await op.locator('.sidenav').getByRole('link', { name: T.settings }).click();
  { // company logo: a real 1x1 PNG; the server checks magic bytes and the sidebar must then show it
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    await op.setInputFiles('input[type=file]', { name: 'logo.png', mimeType: 'image/png', buffer: png }); await op.waitForSelector('aside img.logo');
    await shot(op, 'settings-company');
  }
  { // import clients from a CSV (check first, then confirm), and download an export
    await op.getByRole('tab', { name: T.dataTab }).click();
    await op.setInputFiles('input[type=file][accept*=csv]', { name: 'clients.csv', mimeType: 'text/csv', buffer: Buffer.from('name,email\nAlpha Imports,a@alpha.test\nBeta Imports,b@beta.test\n') });
    const before = q(`select count(*) from clients where name like '%Imports'`); assert(before === '0', 'nothing saved before confirmation');
    await op.getByRole('button', { name: T.previewResult }).first().click(); await op.getByRole('button', { name: new RegExp(T.confirmImport) }).first().click();
    await op.waitForFunction(() => document.body.innerText.includes('2'), null, { timeout: 8000 }); await op.waitForTimeout(500);
    assert(q(`select count(*) from clients where name like '%Imports'`) === '2', 'imported 2 clients');
    const exp = await op.evaluate(async () => { const r = await fetch('/api/export/clients'); return { s: r.status, t: await r.text() }; });
    assert(exp.s === 200 && exp.t.includes('Alpha Imports'), 'export contains imported client'); await shot(op, 'settings-data');
  }
  await op.getByRole('tab', { name: T.appearanceTab }).click(); await op.getByRole('button', { name: T.wine, exact: true }).click();
  assert((await op.evaluate(() => document.documentElement.dataset.side)) === 'wine', 'sidebar colour applied');
  await op.getByRole('button', { name: T.light, exact: true }).click(); await op.getByRole('button', { name: 'copper', exact: true }).click(); await shot(op, '14-settings-light-copper');
  assert((await op.evaluate(() => document.documentElement.dataset.theme)) === 'light', 'theme applied');
  const mob = await ctx({ viewport: { width: 390, height: 800 }, isMobile: true, colorScheme: 'dark' }); const mp = await mob.newPage(); watch(mp, 'mobile'); await mp.goto('/login'); await mp.waitForSelector('form'); await shot(mp, '15-login-mobile');

  // 9 ── office screens: dashboard clock/customise, payments, workload, lists studio, backup
  await op.goto('/'); await op.locator('.hero-main h1').waitFor(); await shot(op, '20-dashboard-hero'); await op.getByTestId('setup-checklist').waitFor(); await op.getByTestId('bell').click(); await op.getByRole('menu').waitFor(); await shot(op, '32-notifications'); await op.keyboard.press('Escape'); await op.getByTestId('account-menu').click(); await op.getByRole('menuitem', { name: T.signOut }).waitFor(); await shot(op, '33-account-menu'); await op.keyboard.press('Escape'); await op.locator('.ws').waitFor(); await op.getByTestId('company-switcher').click(); await op.getByRole('dialog').waitFor(); await shot(op, '34-company-switcher'); await op.locator('.modal .iconbtn').click(); await op.getByRole('dialog').waitFor({ state: 'detached' }); await op.getByRole('button', { name: 'تصغير القائمة' }).click(); await op.waitForTimeout(300); await shot(op, '20c-sidebar-collapsed'); await op.getByRole('button', { name: 'توسيع القائمة' }).click(); await op.goto('/settings'); await op.getByRole('tab', { name: 'لوحة التحكم والساعة' }).click(); await op.getByText('إظهار الثواني').waitFor(); await shot(op, '20d-settings-dashboard');
  // animations can be switched off from Settings
  await op.goto('/settings'); await op.getByRole('tab', { name: 'المظهر' }).click(); await op.getByRole('button', { name: 'متوقفة', exact: true }).click(); assert((await op.evaluate(() => document.documentElement.dataset.motion)) === 'off', 'animations off'); await op.locator('.seg:has(button:text("متوقفة")) button').first().click(); assert((await op.evaluate(() => document.documentElement.dataset.motion)) === 'on', 'animations on');
  // today summary: on by default, switched off from Settings, on again
  await op.goto('/'); await op.getByTestId('today-summary').waitFor(); await shot(op, '20e-today-summary');
  await op.goto('/settings'); await op.getByRole('tab', { name: 'لوحة التحكم والساعة' }).click(); await op.getByRole('switch', { name: 'ملخص اليوم' }).click();
  await op.goto('/'); await op.locator('.hero-main h1').waitFor(); assert((await op.getByTestId('today-summary').count()) === 0, 'today summary can be switched off');
  await op.goto('/settings'); await op.getByRole('tab', { name: 'لوحة التحكم والساعة' }).click(); await op.getByRole('switch', { name: 'ملخص اليوم' }).click(); await op.goto('/'); await op.getByTestId('today-summary').waitFor(); await op.keyboard.press('Control+k'); await op.getByRole('option').first().waitFor(); await op.keyboard.type('Oasis'); await op.getByRole('option', { name: /Oasis Tower/ }).waitFor(); await shot(op, '20a-palette'); await op.keyboard.press('Escape'); await op.getByTestId('customize').click(); await op.locator('.sheet').waitFor(); await op.locator('.setrow').first().click(); await shot(op, '20b-customize-sheet'); await op.keyboard.press('Escape'); await op.locator('.sheet').waitFor({ state: 'detached' });
  // clock types + glass cards, and the premium subscription page
  await op.goto('/settings'); await op.getByRole('tab', { name: 'لوحة التحكم والساعة' }).click(); await op.getByRole('button', { name: 'عقارب', exact: true }).click(); await op.goto('/'); await op.locator('.clock-analog').waitFor(); assert(await op.locator('.dash.glass').count() === 1, 'glass dashboard on by default'); await shot(op, '20f-analog-glass');
  await op.goto('/settings'); await op.getByRole('tab', { name: 'لوحة التحكم والساعة' }).click(); await op.getByRole('button', { name: 'رقمية', exact: true }).click();
  await op.goto('/license'); await op.getByTestId('licence-hero').waitFor(); await shot(op, '20g-subscription'); await op.goto('/');
  await op.goto('/projects'); await op.getByText('Oasis Tower').first().click(); await op.getByRole('button', { name: 'إنشاء جدول دفعات' }).click(); await op.getByText('دفعة').first().waitFor();
  for (let i = 0; i < 20 && Number(q(`select count(*) from payment_milestones`)) < 1; i++) await op.waitForTimeout(250); assert(Number(q(`select count(*) from payment_milestones`)) >= 1, 'payment schedule created'); await shot(op, '21-project-detail');
  await op.goto('/payments'); await op.getByText('Oasis Tower').first().waitFor(); await shot(op, '22-payments');
  await op.goto('/workload'); await op.getByText('Layla Hassan').first().waitFor(); await shot(op, '23-workload');
  await op.goto('/settings'); await op.getByRole('tab', { name: 'القوائم' }).click(); await op.getByText('مراحل المشروع').first().waitFor(); await shot(op, '24-lists-studio');
  await op.getByRole('tab', { name: new RegExp(T.dataTab) }).click(); await op.getByRole('link', { name: 'تنزيل النسخة الاحتياطية' }).waitFor(); await shot(op, '25-backup');
  log('payments, workload, lists studio and backup screens OK');
  // 9b ── a change made elsewhere (here: a raw API call, as another user or device would) shows up on an open page by itself
  const op2 = await op.context().newPage(); await op2.goto('/'); await op2.locator('.hero-main h1').waitFor();
  await op.evaluate(async () => { const c = decodeURIComponent(document.cookie.match(/(?:^|; )__Host-csrf=([^;]+)/)?.[1] ?? ''); await fetch('/api/settings/profile', { method: 'PATCH', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-csrf-token': c }, body: JSON.stringify({ displayName: 'Auto Refresh Co' }) }); });
  await op2.locator('.brandname', { hasText: 'Auto Refresh Co' }).waitFor({ timeout: 45_000 }); await op2.close(); log('changes made elsewhere appear automatically');
  // 9c2 ── responsive design: real viewport sizes, in Arabic (RTL) and English; nothing may overflow sideways
  for (const [name, w, h] of [['mobile', 390, 844], ['tablet', 820, 1100], ['laptop', 1280, 800], ['wide', 1920, 1080]] as const) {
    for (const lang of ['ar', 'en'] as const) {
      await op.setViewportSize({ width: w, height: h });
      await op.evaluate((l) => { localStorage.setItem('folio.prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('folio.prefs') ?? '{}'), lang: l })); }, lang);
      for (const [pg, path] of [['dashboard', '/'], ['projects', '/projects'], ['settings', '/settings'], ['finance', '/finance']] as const) {
        await op.goto(path); await op.locator('.main').waitFor(); await op.waitForTimeout(900);
        const over = await op.evaluate(() => { const e = document.scrollingElement!; return e.scrollWidth - window.innerWidth; });
        if (over > 1) { const bad = await op.evaluate(() => [...document.querySelectorAll('body *')].map((e) => { const r = e.getBoundingClientRect(); return { t: e.tagName + '.' + String((e as HTMLElement).className).slice(0, 40), right: Math.round(r.right), left: Math.round(r.left), w: Math.round(r.width) }; }).filter((x) => x.right > window.innerWidth + 1 || x.left < -1).sort((a, b) => b.right - a.right).slice(0, 8)); console.error('OFFENDERS', JSON.stringify(bad)); console.error('INFO', JSON.stringify(await op.evaluate(() => ['.shell', '.side', '.sidenav', '.main', '.topbar'].map((q) => { const e = document.querySelector(q) as HTMLElement | null; if (!e) return q; const c = getComputedStyle(e); const r = e.getBoundingClientRect(); return { q, w: Math.round(r.width), left: Math.round(r.left), disp: c.display, cols: c.gridTemplateColumns, minw: c.minWidth, ov: c.overflowX, dir: c.direction }; })))); }
        assert(over <= 1, `horizontal overflow ${over}px on ${pg} at ${name} (${lang})`);
        if (pg === 'dashboard' || (name === 'mobile' && pg === 'settings')) await shot(op, `40-${name}-${pg}-${lang}`);
      }
    }
  }
  await op.setViewportSize({ width: 1360, height: 860 }); await op.evaluate(() => { const p = JSON.parse(localStorage.getItem('folio.prefs') ?? '{}'); delete p.lang; localStorage.setItem('folio.prefs', JSON.stringify(p)); });
  log('responsive layouts: no horizontal overflow at 390 / 820 / 1280 / 1920 in Arabic and English');
  // 9d ── support access: the owner grants it in Settings, the developer enters from the studio link, the banner shows, the owner revokes
  await op.goto('/settings'); await op.getByRole('tab', { name: 'الأمان' }).click(); await op.getByRole('button', { name: 'السماح بالدخول' }).click(); await op.getByRole('button', { name: 'إلغاء الآن' }).waitFor();
  const sess = await P.call('POST', `/platform/tenants/${q(`select id from tenants where slug = '${slug}'`)}/support-session`, { reason: 'e2e check' }); assert(sess.status === 200, 'support link issued');
  const scx = await ctx(); const sp = await scx.newPage(); await sp.goto(sess.body.url); await sp.getByTestId('support-banner').waitFor(); await shot(sp, '26-support-session'); await scx.close();
  await op.getByRole('button', { name: 'إلغاء الآن' }).click(); await op.getByRole('button', { name: 'السماح بالدخول' }).waitFor(); await shot(op, '27-support-grant'); log('support access OK');
  // 9e ── finance overview (periods, receivables, forecast) and the client statement
  await op.goto('/finance'); await op.locator('.fin-kpis').waitFor(); await op.getByRole('button', { name: 'هذه السنة', exact: true }).click(); await op.locator('.fin-kpis').waitFor(); await op.getByText('توقع الحركة النقدية').waitFor(); await shot(op, '28-finance-overview');
  await op.goto(`/statement/${q(`select id from clients where name = 'Delta Developments'`)}`); await op.getByText('كشف حساب عميل').waitFor(); await shot(op, '29-statement');
  await op.goto('/'); log('finance overview and statement OK');
  // 9f ── quotes: build, send, accept, turn into a project
  await op.goto('/quotes'); await op.getByRole('button', { name: /عرض سعر جديد/ }).click(); await op.getByLabel('الوصف').fill('Concept design'); await op.getByLabel('سعر الوحدة').fill('5000'); await op.getByRole('button', { name: 'حفظ', exact: true }).click();
  await op.getByText(/Q-\d{4}-0001/).first().waitFor(); await shot(op, '30-quote'); await op.getByRole('button', { name: 'تعليمه كمُرسل' }).click(); await op.getByRole('button', { name: 'العميل وافق' }).click();
  await op.getByPlaceholder(/رمز المشروع/).fill('QP-001'); await op.getByRole('button', { name: 'تحويل إلى مشروع' }).click(); await op.waitForURL(/\/projects\//);
  assert(q(`select count(*) from projects where code = 'QP-001'`) === '1', 'quote became a project'); await op.goto('/quotes'); await op.getByText(/Q-\d{4}-0001/).first().click(); await op.getByRole('link', { name: 'العقد' }).click(); await op.getByTestId('contract-text').waitFor();
  assert((await op.getByTestId('contract-text').innerText()).includes('Delta Developments'), 'contract filled from the quote'); await shot(op, '31-contract'); await op.goto('/'); log('quotes and contract OK');
  // 8b ── quick add, finance, payroll, roles (owner)
  await op.goto('/'); await op.goto('/'); await op.getByTestId('new-client').click(); await op.locator('.modal input').first().fill('Quick Client Co'); await op.locator('.modal button.primary').click(); try { await op.locator('.modal').waitFor({ state: 'detached' }); } catch (e) { console.error('MODAL>>', (await op.locator('.modal').innerText()).replace(/\s+/g, ' ').slice(0, 300)); throw e; }
  assert(q(`select count(*) from clients where name = 'Quick Client Co'`) === '1', 'quick client created');
  await op.goto('/'); await op.getByTestId('new-project-dash').click(); await op.locator('.modal input[minlength="2"]').first().fill('Quick Project'); await op.locator('.modal button.primary').click(); await op.locator('.modal').waitFor({ state: 'detached' });
  assert(q(`select count(*) from projects where name = 'Quick Project'`) === '1', 'quick project created'); await shot(op, 'sidebar-fixed');
  await op.goto('/finance'); await op.getByRole('tab', { name: 'الإيرادات والمصروفات' }).click(); await op.locator('form input[type=number]').fill('5000'); await op.locator('form button.primary').click();
  await op.waitForFunction(() => document.body.innerText.includes('5,000') || document.body.innerText.includes('٥٬٠٠٠')); assert(q(`select count(*) from finance_entries where amount_minor = 500000`) === '1', 'expense recorded');
  await op.getByRole('tab', { name: 'نظرة عامة' }).click(); await op.waitForSelector('svg[role=img]'); await shot(op, 'finance-overview');
  await op.goto('/payroll'); await op.getByRole('tab', { name: 'الموظفون' }).click(); await op.getByRole('button', { name: 'تعيين' }).first().click(); await op.locator('form input[type=number]').first().fill('8000'); await op.locator('form button.primary').click();
  await op.waitForFunction(() => /8,000|٨٬٠٠٠/.test(document.body.innerText)); assert(Number(q(`select count(*) from compensation`)) >= 1, 'compensation stored');
  assert(!q(`select terms_enc from compensation limit 1`).includes('800000'), 'salary is encrypted at rest');
  await op.getByRole('tab', { name: 'مسيرات الرواتب' }).click(); await op.locator('form button.primary').first().click(); await op.getByRole('button', { name: 'اعتماد' }).waitFor(); await shot(op, 'payroll-run'); await op.getByRole('button', { name: 'اعتماد' }).click();
  await op.waitForFunction(() => document.body.innerText.includes('معتمد')); assert(q(`select status from payroll_runs limit 1`) === 'APPROVED', 'payroll run approved');
  await op.goto('/team'); await op.getByRole('tab', { name: 'الأدوار والصلاحيات' }).click(); await op.getByRole('button', { name: /دور جديد/ }).click(); await op.locator('form input[minlength="2"]').fill('Site Lead'); await op.locator('form input[type=checkbox]').nth(1).check(); await op.locator('form button.primary').click();
  await op.waitForFunction(() => document.body.innerText.includes('Site Lead')); assert(q(`select count(*) from roles where name = 'Site Lead'`) === '1', 'custom role created'); await shot(op, 'roles-matrix'); log('quick add, finance, payroll and roles OK');

  { // passkeys: add this device's unlock, sign out, then sign in with it alone (a virtual fingerprint reader stands in for the real one)
    const cdp = await op.context().newCDPSession(op); await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await op.goto('/settings'); await op.getByRole('tab', { name: T.securityTab }).click(); await op.getByTestId('passkey-add').click(); await op.getByTestId('passkey-card').getByText(/\d{4}-\d{2}-\d{2}/).waitFor();
    assert(Number(q(`select count(*) from passkeys`)) === 1, 'passkey stored (public key only)'); await shot(op, '70-passkey-added');
    await op.context().clearCookies(); await op.goto('/login'); await op.locator('input[list="known-companies"]').fill(slug); await shot(op, '71-passkey-login');
    await op.getByTestId('passkey-login').click(); await op.waitForURL((u: URL) => u.pathname === '/', { timeout: 15000 }); await op.locator('.hero-main h1').waitFor();
    assert(Number(q(`select count(*) from audit_log where action = 'auth.login_passkey'`)) >= 1, 'passkey sign-in audited'); log('passkey: added, signed out, signed in with the device alone');
  }
  if (process.env.SCREENS) { // the user's own account: Settings > Security (devices) and Settings > Legal & pricing, plus the public pages
    await op.goto('/settings'); await op.getByRole('tab', { name: T.securityTab }).click(); await op.waitForTimeout(900); await shot(op, '64-account-security-sessions');
    await op.getByRole('tab', { name: 'القانونية والأسعار' }).click(); await op.getByText('v1').first().waitFor(); await shot(op, '65-account-legal-terms'); await op.getByRole('button', { name: /الأسعار/ }).first().click(); await op.waitForTimeout(600); await shot(op, '66-account-legal-pricing');
    await op.goto('/'); await op.getByText('تم تحديث شروط الاستخدام').first().waitFor({ timeout: 40000 }).catch(() => {}); await shot(op, '67-announcement-ack-banner');
    await op.goto('/terms'); await op.waitForTimeout(500); await shot(op, '68-public-terms'); await op.goto('/pricing'); await op.waitForTimeout(500); await shot(op, '69-public-pricing'); await op.goto('/');
  }
  // 9 ── sign-out ends the session server-side; a stale refresh does not resurrect it
  await op.getByRole('button', { name: T.signOut }).click(); await op.waitForURL('**/login'); await op.goto('/'); await op.waitForURL('**/login');

  const csp = (await fetch(BASE + '/')).headers.get('content-security-policy'); assert(csp?.includes("script-src 'self'") && !csp.includes('unsafe-inline'), 'SPA CSP strict: ' + csp);
  assert((await fetch(BASE + '/api/public/config')).headers.get('content-security-policy') === "default-src 'none'; frame-ancestors 'none'", 'API CSP');
  if (problems.length) throw new Error('browser problems:\n' + [...new Set(problems)].join('\n'));
  // the sign-in page remembers which company an e-mail belongs to (on this device only)
  await op.goto('/login'); const li2 = op.locator('form input'); await li2.nth(0).fill(ownerEmail); assert((await li2.nth(1).inputValue()) === slug, 'company is filled in from the e-mail'); log('company auto-fill OK');
  log('ALL E2E STEPS PASSED; console clean; screenshots in', SHOTS);
} catch (e) {
  console.error('SERVER LOG:\n' + serverErr.slice(-3000)); console.error('E2E FAILED:', (e as Error).message); if (problems.length) console.error('browser problems so far:\n' + [...new Set(problems)].join('\n').slice(0, 1500)); try { await pages[0]?.screenshot({ path: SHOTS + 'FAIL.png' }); for (const pg of pages) console.error('page', pg.url(), '|', ((await pg.locator('body').innerText().catch(() => '')) as string).replace(/\s+/g, ' ').slice(0, 220)); } catch { /* page gone */ } if (serverErr) console.error('server stderr:', serverErr.slice(-800)); process.exitCode = 1;
} finally { await browser.close(); server.kill(); }
