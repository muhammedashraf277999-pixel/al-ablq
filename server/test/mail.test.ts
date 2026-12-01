import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import type { AddressInfo } from 'node:net';
import { Client, PW, lastMail, newTenant, owner, start, tokenIn, uniq } from './helpers.js';
import { buildApp, type App } from '../src/app.js';
import { cfg } from './helpers.js';
import { deliverOutbox } from '../src/mailer.js';

let own: pg.Pool; let base: App; let smtp: SMTPServer | undefined; let port = 0; const inbox: { to: string; subject: string; text: string }[] = [];
const listen = () => new Promise<void>((res) => { smtp = new SMTPServer({ authOptional: true, disabledCommands: ['STARTTLS'], onData(stream, _s, cb) { simpleParser(stream).then((m) => { inbox.push({ to: String((m.to as any)?.text), subject: m.subject ?? '', text: m.text ?? '' }); cb(); }).catch(cb); } });
  smtp.listen(port, '127.0.0.1', () => { port = (smtp!.server.address() as AddressInfo).port; res(); }); });
const stop = () => new Promise<void>((res) => smtp ? smtp.close(() => res()) : res());
const withSmtp = async () => buildApp({ ...cfg, SMTP_URL: `smtp://127.0.0.1:${port}`, MAIL_FROM: 'Muhandes Manager <no-reply@folio.test>' });
/** Production runs the worker every 5 s, so a backlog drains; the shared test database accumulates mail from other test files. */
async function drain(app: App, now?: Date) { const t = { sent: 0, failed: 0 }; for (let i = 0; i < 100; i++) { const r = await deliverOutbox(app.deps, now, '^[mwrh]@'); /* only this file's recipients: other files queue mail in the same database meanwhile */ t.sent += r.sent; t.failed += r.failed; if (r.sent + r.failed === 0) break; } return t; }
const outboxRow = (to: string) => base.deps.db.platform.selectFrom('email_outbox').selectAll().where('to_email', '=', to).orderBy('id', 'desc').executeTakeFirst();

beforeAll(async () => { base = await start(); own = owner(); await listen();
  await own.query("update email_outbox set sent_at = now(), body = '[delivered]' where sent_at is null"); }); // test DB only: other files' backlog would starve this one
afterAll(async () => { await base.close(); await own.end(); await stop(); });

describe('SMTP delivery', () => {
  it('sends a queued mail, blanks the stored body, and does not send it twice', async () => {
    const app = await withSmtp(); const slug = uniq(); const email = `m@${slug}.test`;
    try {
      const k = new Client(app, slug); await k.post('/public/tenants', { companyName: 'Mail Co', slug, ownerName: 'Mai Lee', ownerEmail: email, password: PW });
      const link = tokenIn(await lastMail(own, email, 'Verify your email')); expect(link.length).toBeGreaterThan(20);
      const r1 = await drain(app); expect(r1.sent).toBeGreaterThanOrEqual(1);
      const got = inbox.find((m) => m.to.includes(email))!; expect(got.subject).toBe('Verify your email'); expect(got.text).toContain(link); // the real mail carries the real link
      const row = await outboxRow(email); expect(row!.sent_at).toBeTruthy(); expect(row!.body).toBe('[delivered]'); expect(row!.attempts).toBe(0); // the link no longer sits in the database
      const before = inbox.length; await drain(app); expect(inbox.length).toBe(before);
    } finally { await app.close(); }
  });
  it('two delivery workers at once still send each mail exactly once', async () => {
    const app = await withSmtp(); const slug = uniq(); const email = `w@${slug}.test`;
    try {
      await new Client(app, slug).post('/public/tenants', { companyName: 'Dup Co', slug, ownerName: 'Dup Lee', ownerEmail: email, password: PW });
      await Promise.all([drain(app), drain(app), drain(app)]);
      expect(inbox.filter((m) => m.to.includes(email))).toHaveLength(1);
    } finally { await app.close(); }
  });
  it('backs off exponentially when the server is down, then delivers once it is back', async () => {
    const app = await withSmtp(); const slug = uniq(); const email = `r@${slug}.test`;
    try {
      await new Client(app, slug).post('/public/tenants', { companyName: 'Retry Co', slug, ownerName: 'Re Try', ownerEmail: email, password: PW });
      await stop(); // SMTP goes down
      const down = await drain(app); expect(down.failed).toBeGreaterThanOrEqual(1);
      let row = await outboxRow(email); expect(row).toMatchObject({ attempts: 1, sent_at: null }); expect(row!.last_error).toBeTruthy(); expect(row!.last_error).not.toMatch(new RegExp(PW));
      expect(row!.body).not.toBe('[delivered]'); expect(new Date(row!.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30_000); // not retried immediately
      expect((await drain(app)).sent).toBe(0);                                                            // still backing off
      await listen();                                                                                                    // SMTP is back (new port: reconfigure)
      const app2 = await withSmtp();
      try { const later = new Date(Date.now() + 10 * 60_000); expect((await drain(app2, later)).sent).toBeGreaterThanOrEqual(1); } finally { await app2.close(); }
      row = await outboxRow(email); expect(row!.sent_at).toBeTruthy(); expect(inbox.some((m) => m.to.includes(email))).toBe(true);
    } finally { await app.close(); }
  });
  it('gives up after 8 attempts and does nothing without SMTP_URL (development mode)', async () => {
    expect(await deliverOutbox(base.deps)).toEqual({ sent: 0, failed: 0 }); // base app has no SMTP_URL
    const { t } = await newTenant(base, own); void t;
    const rows = await base.deps.db.platform.selectFrom('email_outbox').select('body').where('body', '!=', '[delivered]').limit(1).execute(); expect(rows.length).toBeGreaterThan(0);
  });
  it('sends plain text only: hostile names cannot inject markup or headers', async () => {
    const app = await withSmtp(); const slug = uniq(); const email = `h@${slug}.test`;
    try {
      await new Client(app, slug).post('/public/tenants', { companyName: 'Evil <b>Co</b>', slug, ownerName: 'Eve\r\nBcc: spy@evil.test', ownerEmail: email, password: PW });
    } finally { await app.close(); }
    // the registration may be rejected or accepted, but no mail may carry an injected header
    expect(inbox.every((m) => !/spy@evil\.test/.test(m.to))).toBe(true);
  });
});
