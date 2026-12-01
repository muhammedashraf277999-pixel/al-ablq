// Issues (or renews) a subscription from the command line, for the operator. Same rules as the console: renewal starts at the previous expiry.
// Usage:  tsx scripts/issue-license.ts <company-slug> <plan-code> <3|6|12|24|36> [payment-reference]
//         tsx scripts/issue-license.ts --plans            (list plans)      tsx scripts/issue-license.ts --tenants   (list companies)
// In Docker: docker compose exec app node --import tsx scripts/issue-license.ts my-company pro 12 "InstaPay 12345"
import pg from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { grantSubscription } from '../src/subscriptions.js';

const url = process.env.PLATFORM_DATABASE_URL; if (!url) { console.error('PLATFORM_DATABASE_URL is required'); process.exit(1); }
const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) });
const [a, b, c, ...rest] = process.argv.slice(2);
try {
  if (a === '--plans') { for (const p of (await sql<any>`select code, name, currency, max_users, active, price_3m_minor, price_6m_minor, price_12m_minor, price_24m_minor, price_36m_minor from subscription_plans order by sort_order`.execute(db)).rows) console.log(`${p.code}\t${p.name}\t${p.max_users} users\t${p.active ? 'active' : 'hidden'}\t3m=${p.price_3m_minor / 100} 6m=${p.price_6m_minor / 100} 12m=${p.price_12m_minor / 100}${p.price_24m_minor != null ? ` 24m=${p.price_24m_minor / 100}` : ''}${p.price_36m_minor != null ? ` 36m=${p.price_36m_minor / 100}` : ''} ${p.currency}`); }
  else if (a === '--tenants') { for (const t of (await sql<any>`select slug, name, status from tenants order by created_at desc`.execute(db)).rows) console.log(`${t.slug}\t${t.name}\t${t.status}`); }
  else {
    const months = Number(c); if (!a || !b || ![3, 6, 12, 24, 36].includes(months)) { console.error('usage: issue-license.ts <company-slug> <plan-code> <3|6|12|24|36> [payment-reference]'); process.exit(1); }
    const row = await db.transaction().execute(async (trx) => {
      const t = (await sql<any>`select id from tenants where slug = ${a} for update`.execute(trx)).rows[0]; if (!t) throw new Error(`no company with slug "${a}" (try --tenants)`);
      const plan = (await sql<any>`select * from subscription_plans where code = ${b}`.execute(trx)).rows[0]; if (!plan) throw new Error(`no plan "${b}" (try --plans)`);
      const price = plan[`price_${months}m_minor`]; if (price == null) throw new Error(`plan "${b}" has no ${months}-month price`);
      return { ...(await grantSubscription(trx, { tenantId: t.id, plan, months, price: Number(price), kind: 'MANUAL', paymentRef: rest.join(' ') || null })), price: Number(price), currency: plan.currency };
    });
    console.log(`Licence issued: ${a} / ${b} / ${months} months, ${row.price / 100} ${row.currency}\n  valid ${row.starts_at.toISOString().slice(0, 10)} -> ${row.expires_at.toISOString().slice(0, 10)}`);
  }
} catch (e: any) { console.error('Error:', e.message); process.exitCode = 1; } finally { await db.destroy(); }
