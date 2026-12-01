import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql } from 'kysely';
import { start, owner, uniq } from './helpers.js';
import { Leader } from '../src/leader.js';
import { runRetention } from '../src/retention.js';
import type { App } from '../src/app.js';

let app: App; let own: pg.Pool;
beforeAll(async () => { app = await start(); own = owner(); });
afterAll(async () => { await app.close(); await own.end(); });

describe('job leader election', () => {
  it('only one process leads, it keeps the lock, and another takes over after a stop or a crash', async () => {
    const key = 'leader:test:' + uniq(); const events: string[] = [];
    const a = new Leader(app.deps.redis, key, 1500, (x) => events.push('a' + x)); const b = new Leader(app.deps.redis, key, 1500, (x) => events.push('b' + x));
    expect(await a.tick()).toBe(true); expect(await b.tick()).toBe(false); expect(await a.tick()).toBe(true);     // renewal keeps it
    expect(await b.tick()).toBe(false);
    await a.stop(); expect(await b.tick()).toBe(true);                                                           // clean hand-over, no waiting for the lock to expire
    // a crashed leader never releases: its lock simply runs out
    await new Promise((r) => setTimeout(r, 1700)); const c = new Leader(app.deps.redis, key, 1500); expect(await c.tick()).toBe(true); expect(await b.tick()).toBe(false); expect(b.is).toBe(false);
    await c.stop(); expect(events).toEqual(['atrue', 'afalse', 'btrue', 'bfalse']);
  });
  it('steps down when Redis cannot be reached (never two leaders)', async () => {
    const dead: any = { eval: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); } }; const l = new Leader(dead, 'x'); l.is = true; expect(await l.tick()).toBe(false); expect(l.is).toBe(false);
  });
});

describe('retention', () => {
  it('removes only old finished rows and keeps everything recent, unsent or unread', async () => {
    const db = app.deps.db.platform; const tag = uniq('ret'); const old = new Date(Date.now() - 400 * 86_400_000), recent = new Date(Date.now() - 2 * 86_400_000);
    const mail = async (to: string, sentAt: Date | null, attempts: number, createdAt: Date) => { await sql`insert into email_outbox (tenant_id, to_email, subject, body, sent_at, attempts, created_at) values (null, ${to}, 's', 'b', ${sentAt}, ${attempts}, ${createdAt})`.execute(db); };
    await mail(`${tag}-oldsent@x.test`, old, 0, old); await mail(`${tag}-newsent@x.test`, recent, 0, recent); await mail(`${tag}-oldunsent@x.test`, null, 0, old); await mail(`${tag}-olddead@x.test`, null, 8, old);
    const r = await runRetention(app.deps);
    const left = (await sql<any>`select to_email from email_outbox where to_email like ${tag + '%'}`.execute(db)).rows.map((x: any) => x.to_email.slice(tag.length + 1)).sort();
    expect(left).toEqual(['newsent@x.test', 'oldunsent@x.test']);        // old+sent and old+dead go; recent and still-unsent stay
    expect(r.emailSent).toBeGreaterThanOrEqual(1); expect(r.emailDead).toBeGreaterThanOrEqual(1);
    await sql`delete from email_outbox where to_email like ${tag + '%'}`.execute(db).catch(() => {});
  });
});
