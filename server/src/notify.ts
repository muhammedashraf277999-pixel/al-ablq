import { sql } from 'kysely';
import type { Trx } from './db.js';

export interface Note { kind: string; title: string; body?: string; link?: string }
let hook: ((tenantId: string, userIds: string[], n: Note) => void) | undefined;
/** Lets the app attach push delivery without notify() knowing about Firebase. */
export const onNotify = (f: typeof hook) => { hook = f; };
export async function notify(trx: Trx, tenantId: string, userIds: string[], n: Note) {
  for (const u of new Set(userIds)) await sql`insert into notifications (tenant_id, user_id, kind, title, body, link) values (${tenantId}, ${u}, ${n.kind}, ${n.title}, ${n.body ?? null}, ${n.link ?? null})`.execute(trx);
  hook?.(tenantId, [...new Set(userIds)], n);
}
/** Active users who hold a permission (owners always do). */
export async function usersWith(trx: Trx, screen: string, action: string): Promise<string[]> {
  return (await sql<{ id: string }>`select u.id from users u left join roles r on r.id = u.role_id and r.tenant_id = u.tenant_id
    where u.status = 'ACTIVE' and (u.is_owner or coalesce(r.permissions -> ${screen}::text, '[]'::jsonb) ? ${action}::text)`.execute(trx)).rows.map((r) => r.id);
}
