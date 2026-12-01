import { z } from 'zod';
import { HttpError } from './errors.js';

export const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/);
export const password = z.string().min(1).max(128);
export const uuid = z.uuid();

export const SCREENS = ['users', 'roles', 'audit', 'license', 'settings', 'clients', 'projects', 'time', 'expenses', 'ledger', 'billing', 'attendance', 'documents', 'finance', 'payroll', 'payments'] as const;
export const ACTIONS = ['view', 'create', 'edit', 'delete', 'export'] as const;
export type Perms = Partial<Record<(typeof SCREENS)[number], (typeof ACTIONS)[number][]>>;
export const perms = z.partialRecord(z.enum(SCREENS), z.array(z.enum(ACTIONS)).max(ACTIONS.length));

export type Screen = (typeof SCREENS)[number];
export type Action = (typeof ACTIONS)[number];

/** Every request body goes through here with a .strict() schema: unknown keys (role, tenant_id, plan_id...) are rejected. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw new HttpError(400, 'VALIDATION', r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  return r.data;
}

/** true when every permission in `want` is also held in `have` (stops privilege escalation by role assignment). */
export function isSubset(want: Perms, have: Perms): boolean {
  return Object.entries(want).every(([s, acts]) => (acts ?? []).every((a) => (have[s as keyof Perms] ?? []).includes(a)));
}
