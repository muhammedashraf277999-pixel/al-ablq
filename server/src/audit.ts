import { sql, type Kysely } from 'kysely';
import { jsonb, type Trx } from './db.js';

export interface AuditEvent {
  actorType: 'USER' | 'PLATFORM_ADMIN' | 'SYSTEM';
  actorId?: string | null;
  action: string;
  entity?: string;
  entityId?: string;
  before?: unknown;
  after?: unknown; // never put secrets, hashes or tokens here
  ip?: string;
}

/** Append-only. The hash chain is computed by a database trigger, not by this code. */
export async function audit(db: Trx | Kysely<any>, tenantId: string | null, e: AuditEvent) {
  await sql`insert into audit_log (tenant_id, actor_type, actor_id, action, entity, entity_id, before, after, ip)
    values (${tenantId}, ${e.actorType}, ${e.actorId ?? null}, ${e.action}, ${e.entity ?? null}, ${e.entityId ?? null},
            ${e.before === undefined ? null : jsonb(e.before)}, ${e.after === undefined ? null : jsonb(e.after)}, ${e.ip ?? null})`
    .execute(db as any);
}

/** Dev transport: writes to email_outbox. Production replaces this with SMTP; never log message bodies. */
/** Called when mail is queued for a company: tells the mail worker which company database to look at soon, so it does not have to scan all of them every few seconds. */
let hintSink: ((tenantId: string) => void) | null = null;
export const setMailHintSink = (fn: ((tenantId: string) => void) | null) => { hintSink = fn; };
export async function queueMail(db: Trx | Kysely<any>, tenantId: string | null, to: string, subject: string, body: string) {
  await sql`insert into email_outbox (tenant_id, to_email, subject, body) values (${tenantId}, ${to}, ${subject}, ${body})`.execute(db as any);
  if (tenantId && hintSink) { const h = hintSink; h(tenantId); setTimeout(() => h(tenantId), 1500).unref(); }   // once now and once again after the transaction has surely committed
}
