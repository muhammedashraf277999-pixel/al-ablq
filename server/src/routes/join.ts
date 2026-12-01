import { requireHuman, perIdentity } from '../antibot.js';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import { HttpError } from '../errors.js';
import { email, parse, password, slug } from '../validators.js';
import { passwordProblem } from '../password.js';
import { sha256 } from '../crypto.js';
import { audit, queueMail } from '../audit.js';
import { notify, usersWith } from '../notify.js';
import { issueOneTime } from '../onetime.js';

const joinBody = z.object({
  code: z.string().min(16).max(100),
  fullName: z.string().trim().min(2).max(120),
  email,
  password,
  phone: z.string().trim().regex(/^[0-9+() -]{6,25}$/).optional(),
  jobTitle: z.string().trim().max(80).optional(),
  department: z.string().trim().max(80).optional(),
}).strict();

const MAX_PENDING = 200;

// An employee fills the company's join form. The account is created as PENDING_APPROVAL and can do
// nothing until an administrator approves it and assigns a role.
export async function joinRoutes(f: FastifyInstance, d: Deps) {
  f.post('/join/:slug', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req, reply) => {
    const { slug: s } = parse(z.object({ slug }).strict(), req.params);
    const b = parse(joinBody, req.body);
    await requireHuman(d, req); await perIdentity(d, 'join', `${s}:${(b as any).email}`, 3, 3600);
    const problem = passwordProblem(b.password);
    if (problem) throw new HttpError(400, problem);
    const tenantId = await d.db.verifyJoinCode(s, sha256(b.code));
    if (!tenantId) throw new HttpError(400, 'INVALID_JOIN_LINK');
    const hash = await d.passwords.hash(b.password);

    await d.db.withTenant(tenantId, async (ctx) => {
      const pending = Number((await sql<any>`select count(*) c from users where status = 'PENDING_APPROVAL'`.execute(ctx.trx)).rows[0].c);
      if (pending >= MAX_PENDING) throw new HttpError(429, 'TOO_MANY_PENDING_REQUESTS');
      const phone = b.phone ? await ctx.encrypt('phone', b.phone) : null;
      const ins = await sql<{ id: string }>`insert into users (tenant_id, email, full_name, password_hash, status, phone_enc, job_title, department)
        values (${tenantId}, ${b.email}, ${b.fullName}, ${hash}, 'PENDING_APPROVAL', ${phone}, ${b.jobTitle ?? null}, ${b.department ?? null})
        on conflict (tenant_id, email) do nothing returning id`.execute(ctx.trx);
      const u = ins.rows[0];
      if (!u) return; // email already registered: answer identically so accounts cannot be probed
      const token = await issueOneTime(ctx, u.id, 'verify_email', 60 * 24);
      await queueMail(ctx.trx, tenantId, b.email, 'Verify your email', `${d.cfg.APP_URL}/verify-email?token=${token}`);
      const owner = (await sql<any>`select email from users where is_owner limit 1`.execute(ctx.trx)).rows[0];
      if (owner) await queueMail(ctx.trx, tenantId, owner.email, 'New join request', `${b.fullName} asked to join. Review it in the admin console.`);
      await notify(ctx.trx, tenantId, await usersWith(ctx.trx, 'users', 'edit'), { kind: 'join.requested', title: 'New join request', body: b.fullName.slice(0, 120), link: '/team' });
      await audit(ctx.trx, tenantId, { actorType: 'USER', actorId: u.id, action: 'join.requested', entity: 'user', entityId: u.id, ip: req.ip });
    });
    return reply.code(202).send({ status: 'RECEIVED' });
  });
}
