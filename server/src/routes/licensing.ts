// The customer side of buying a subscription: see the plans, send a request with the payment reference, withdraw it.
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Guard } from '../guard.js';
import { HttpError, conflict, notFound } from '../errors.js';
import { parse, uuid } from '../validators.js';
import { audit } from '../audit.js';

const reqBody = z.object({ planId: uuid, months: z.union([z.literal(3), z.literal(6), z.literal(12), z.literal(24), z.literal(36)]), paymentRef: z.string().trim().max(120).optional(), note: z.string().trim().max(500).optional() }).strict();
const idParam = z.object({ id: uuid }).strict();
const dto = (r: any) => ({ id: r.id, planName: r.plan_name, months: r.months, priceMinor: Number(r.price_minor), currency: r.currency, paymentRef: r.payment_ref, note: r.note, status: r.status, createdAt: r.created_at, decidedAt: r.decided_at, decisionNote: r.decision_note });

export async function licensingRoutes(f: FastifyInstance, d: Deps, guard: Guard) {
  // Owner only, and reachable while the licence is locked: that is exactly when it is needed.
  const g = { preHandler: guard({ ownerOnly: true, allowLocked: true, allowReadOnly: true }) };

  f.get('/license/offers', g, async (req) => {
    const a = req.auth!; const plans = await d.db.activePlans(); const s = await d.db.platformSettings();
    const requests = await d.db.withTenant(a.tenantId, async ({ trx }) => (await sql<any>`select r.*, p.name as plan_name from license_requests r join subscription_plans p on p.id = r.plan_id order by r.created_at desc limit 20`.execute(trx)).rows.map(dto));
    return { paymentInstructions: s.paymentInstructions, supportContact: s.supportContact, requests,
      plans: plans.map((p: any) => ({ id: p.id, name: p.name, currency: p.currency, maxUsers: p.max_users, features: p.features,
        prices: Object.fromEntries([['3', p.price_3m_minor], ['6', p.price_6m_minor], ['12', p.price_12m_minor], ['24', p.price_24m_minor], ['36', p.price_36m_minor]].filter(([, v]) => v != null).map(([k, v]) => [k, Number(v)])) })) };
  });

  f.post('/license/requests', { ...g, config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    const a = req.auth!; const b = parse(reqBody, req.body);
    const plan = (await d.db.activePlans()).find((p: any) => p.id === b.planId) as any;
    if (!plan) throw new HttpError(400, 'PLAN_NOT_AVAILABLE');
    const price = plan[`price_${b.months}m_minor`]; if (price == null) throw new HttpError(400, 'DURATION_NOT_OFFERED');
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      let id: string;
      try {
        id = (await sql<any>`insert into license_requests (tenant_id, plan_id, months, price_minor, currency, payment_ref, note, requested_by)
          values (${a.tenantId}, ${plan.id}, ${b.months}, ${Number(price)}, ${plan.currency}, ${b.paymentRef ?? null}, ${b.note ?? null}, ${a.userId}) returning id`.execute(trx)).rows[0].id;
      } catch (e: any) { if (e?.code === '23505') throw conflict('REQUEST_ALREADY_PENDING'); throw e; }
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'license.requested', entity: 'license_request', entityId: id, after: { plan: plan.name, months: b.months }, ip: a.ip });
      return reply.code(201).send({ id });
    });
  });

  f.post('/license/requests/:id/cancel', g, async (req) => {
    const a = req.auth!; const { id } = parse(idParam, req.params);
    return d.db.withTenant(a.tenantId, async ({ trx }) => {
      if (!(await sql`update license_requests set status = 'CANCELLED' where id = ${id} and status = 'PENDING' returning id`.execute(trx)).rows.length) throw notFound();
      await audit(trx, a.tenantId, { actorType: 'USER', actorId: a.userId, action: 'license.request_cancelled', entity: 'license_request', entityId: id, ip: a.ip });
      return { id, status: 'CANCELLED' };
    });
  });
}
