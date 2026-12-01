// Pure operation rules shared by the cloud server and the Master Node agent: no database code in here.
// The cloud applies them to PostgreSQL; the node applies them to its encrypted local replica (UX only: the cloud re-validates).
import { z } from 'zod';
import { isUuidV7 } from './uuid7.js';
import type { Action, Perms, Screen } from './validators.js';

export type Entity = 'client' | 'project' | 'time_entry' | 'expense';
export const SCREEN: Record<Entity, Screen> = { client: 'clients', project: 'projects', time_entry: 'time', expense: 'expenses' };

const v7 = z.string().refine(isUuidV7, 'must be a UUIDv7');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)), 'invalid date');
/** Work and spend dates must be plausible: not older than ~13 months, not later than tomorrow (server UTC). */
const plausible = (d: string) => { const t = Date.parse(d), now = Date.now(); return t >= now - 400 * 86_400_000 && t <= now + 2 * 86_400_000; };
const recent = date.refine(plausible, 'date out of range');
const minor = z.number().int().min(0).max(999_999_999_999_999);
const text = (n: number) => z.string().trim().max(n);

// All `data` schemas are strict and contain ONLY client-editable fields. Ownership, status, version and tenant are server-set.
export const schemas = {
  client: {
    create: z.object({ name: text(160).min(2), email: z.email().max(254).optional(), phone: z.string().regex(/^[0-9+() -]{6,25}$/).optional(), taxId: text(40).optional(), notes: text(2000).optional() }).strict(),
    update: z.object({ name: text(160).min(2), email: z.email().max(254).nullable(), phone: z.string().regex(/^[0-9+() -]{6,25}$/).nullable(), taxId: text(40).nullable(), notes: text(2000).nullable() }).partial().strict(),
  },
  project: {
    create: z.object({ clientId: v7, code: z.string().regex(/^[A-Za-z0-9._-]{2,30}$/), name: text(160).min(2), startOn: date.optional(), endOn: date.optional(), budgetMinor: minor.default(0), contractMinor: minor.default(0), currency: z.string().regex(/^[A-Z]{3}$/),
      phase: text(60).optional(), specialty: text(60).optional(), projectType: text(60).optional(), managerId: v7.optional(), progressPct: z.number().int().min(0).max(100).default(0) }).strict(),
    update: z.object({ name: text(160).min(2), startOn: date.nullable(), endOn: date.nullable(), budgetMinor: minor, contractMinor: minor, phase: text(60).nullable(), specialty: text(60).nullable(), projectType: text(60).nullable(),
      managerId: v7.nullable(), progressPct: z.number().int().min(0).max(100) }).partial().strict(),
  },
  time_entry: {
    create: z.object({ projectId: v7, workDate: recent, minutes: z.number().int().min(1).max(1440), note: text(1000).optional() }).strict(),
    update: z.object({ workDate: recent, minutes: z.number().int().min(1).max(1440), note: text(1000).nullable() }).partial().strict(),
  },
  expense: {
    create: z.object({ projectId: v7, spentOn: recent, amountMinor: minor.min(1), currency: z.string().regex(/^[A-Z]{3}$/), category: text(60).min(2), note: text(1000).optional() }).strict(),
    update: z.object({ spentOn: recent, amountMinor: minor.min(1), category: text(60).min(2), note: text(1000).nullable() }).partial().strict(),
  },
} as const;

// project actions: from -> to
export const PROJECT_FLOW: Record<string, { from: string[]; to: string }> = {
  start: { from: ['PLANNED'], to: 'ACTIVE' }, hold: { from: ['ACTIVE'], to: 'ON_HOLD' }, resume: { from: ['ON_HOLD'], to: 'ACTIVE' },
  complete: { from: ['ACTIVE'], to: 'DONE' }, cancel: { from: ['PLANNED', 'ACTIVE', 'ON_HOLD'], to: 'CANCELLED' },
};

const base = { opId: v7, entity: z.enum(['client', 'project', 'time_entry', 'expense']), id: v7 };
export const opSchema = z.discriminatedUnion('op', [
  z.object({ ...base, op: z.literal('create'), data: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ...base, op: z.literal('update'), baseVersion: z.number().int().min(1), data: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ...base, op: z.literal('delete'), baseVersion: z.number().int().min(1) }).strict(),
  z.object({ ...base, op: z.literal('transition'), baseVersion: z.number().int().min(1), action: z.enum(['submit', 'withdraw', 'approve', 'reject', 'start', 'hold', 'resume', 'complete', 'cancel']) }).strict(),
  z.object({ ...base, op: z.literal('restore'), baseVersion: z.number().int().min(1) }).strict(), // undo of a delete, within a short window
]);
export type Op = z.infer<typeof opSchema>;
export const syncBody = z.object({ ops: z.array(z.unknown()).min(1).max(100) }).strict();
export const ownRows = (e: Entity) => e === 'time_entry' || e === 'expense';
/** Permission check on a plain actor (cloud session, or the snapshot inside a LAN grant). */
export const canDo = (a: { isOwner: boolean; permissions: Perms }, s: Screen, act: Action) => a.isOwner || (a.permissions[s] ?? []).includes(act);
/** Status a record ends up in after a transition (project lifecycle and timesheet/expense approvals). */
export const NEXT_STATUS: Record<string, string> = { submit: 'SUBMITTED', withdraw: 'DRAFT', approve: 'APPROVED', reject: 'REJECTED', start: 'ACTIVE', hold: 'ON_HOLD', resume: 'ACTIVE', complete: 'DONE', cancel: 'CANCELLED' };
