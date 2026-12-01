import { sql } from 'kysely';
import type { Trx, PlatformSettings } from './db.js';

export type LicenseState = 'ACTIVE' | 'EXPIRING' | 'READ_ONLY' | 'LOCKED';
export interface LicenseInfo {
  state: LicenseState;
  expiresAt: string | null;
  readOnlyUntil: string | null;
  daysLeft: number | null;
  maxUsers: number;
  planName: string | null;
  features: Record<string, unknown>;
}
export interface SubRow { expires_at: Date; max_users: number; plan_name: string; features: Record<string, unknown> }

const DAY = 86_400_000;

/** Pure function: the only place the license lifecycle is decided. */
export function computeLicense(sub: SubRow | null, now: Date, s: Pick<PlatformSettings, 'readonlyGraceDays' | 'reminderDays'>): LicenseInfo {
  if (!sub) return { state: 'LOCKED', expiresAt: null, readOnlyUntil: null, daysLeft: null, maxUsers: 0, planName: null, features: {} };
  const exp = new Date(sub.expires_at);
  const until = new Date(exp.getTime() + s.readonlyGraceDays * DAY);
  const base = { expiresAt: exp.toISOString(), readOnlyUntil: until.toISOString(), maxUsers: sub.max_users, planName: sub.plan_name, features: sub.features };
  const daysLeft = Math.ceil((exp.getTime() - now.getTime()) / DAY);
  if (now < exp) {
    const widest = Math.max(0, ...s.reminderDays);
    return { ...base, daysLeft, state: daysLeft <= widest ? 'EXPIRING' : 'ACTIVE' };
  }
  return { ...base, daysLeft, state: now < until ? 'READ_ONLY' : 'LOCKED' };
}

/** Subscription in force now: the started, non-cancelled one with the latest expiry. */
export async function loadLicense(trx: Trx, now: Date, s: PlatformSettings): Promise<LicenseInfo> {
  const q = sql<SubRow>`select expires_at, max_users, plan_name, features from subscriptions
    where status = 'ACTIVE' and starts_at <= ${now} order by expires_at desc limit 1`;
  return computeLicense((await q.execute(trx)).rows[0] ?? null, now, s);
}
