// The one place a subscription is created: used by the operator console, by approved customer requests and by the issue-license script.
import { sql, type Transaction } from 'kysely';
import { audit } from './audit.js';
import { jsonb } from './db.js';

export interface PlanRow { id: string; name: string; currency: string; max_users: number; features: unknown; [k: string]: unknown }
/** Renewal starts at the previous expiry (paying late never gifts free days); a long-dead licence restarts from now. Caller holds a transaction and the tenant row lock. */
export async function grantSubscription(trx: Transaction<any>, o: { tenantId: string; plan: PlanRow; months: number; price: number; kind: 'PAID' | 'MANUAL'; paymentRef?: string | null; adminId?: string | null; ip?: string }) {
  const last = (await sql<any>`select max(expires_at) as e from subscriptions where tenant_id = ${o.tenantId} and status = 'ACTIVE'`.execute(trx)).rows[0]?.e;
  const row = (await sql<any>`with s as (select case when ${last}::timestamptz is not null
        and ${last}::timestamptz + make_interval(months => ${o.months}) > now() then ${last}::timestamptz else now() end as st)
    insert into subscriptions (tenant_id, plan_id, kind, plan_name, price_minor, currency, max_users, features, months, starts_at, expires_at, payment_ref, created_by)
    select ${o.tenantId}, ${o.plan.id}, ${o.kind}, ${o.plan.name}, ${o.price}, ${o.plan.currency}, ${o.plan.max_users}, ${jsonb(o.plan.features)}, ${o.months},
           s.st, s.st + make_interval(months => ${o.months}), ${o.paymentRef ?? null}, ${o.adminId ?? null} from s
    returning id, starts_at, expires_at`.execute(trx)).rows[0];
  await audit(trx, o.tenantId, { actorType: o.adminId ? 'PLATFORM_ADMIN' : 'SYSTEM', actorId: o.adminId ?? undefined, action: 'subscription.created', entity: 'subscription', entityId: row.id,
    after: { plan: o.plan.name, months: o.months, price: o.price, currency: o.plan.currency, kind: o.kind, startsAt: row.starts_at, expiresAt: row.expires_at }, ip: o.ip });
  return row as { id: string; starts_at: Date; expires_at: Date };
}
