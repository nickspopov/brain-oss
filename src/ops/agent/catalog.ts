// catalog: the finite sets the UI pickers offer, as data (contract 1.23). People only (UI op, REST only).
// Operations come from the caller's own tool set (callerOps), the rest are code constants; nothing is read
// from tenant data.
import { z } from 'zod';
import { ROLES } from '../../core/access/resolve.js';
import { AUDIT_OUTCOMES, familyOf, OP_FAMILIES } from '../../core/audit.js';
import { hasAdminCapability } from '../../core/guard.js';
import { LADDER_OF } from '../../core/members.js';
import { HARNESSES, type Transport } from '../admin/connect.js';
import { defineOp } from '../define.js';
import { callerOps } from '../orient.js';
import { TrustSchema } from '../types.js';

const TRANSPORTS = ['http', 'stdio'] as const satisfies readonly Transport[];
/** The review modes of a space (`spaces.review_mode`). */
const REVIEW_MODES = ['off', 'limited', 'all'] as const;

export const catalogOp = defineOp({
  name: 'catalog',
  summary: 'The fixed choices for pickers: your operations by family, roles, harnesses, transports (people only).',
  description:
    'Takes no input. Returns the operations you can call (name, family, effect) and the same grouped by family, ' +
    'the outcome codes (admins only), the agent harnesses and transports, the roles with their ladder names, the ' +
    'review modes and the trust levels. Constants and your own tool set only; no data of the instance.',
  input: z.object({}).strict(),
  output: z.object({
    ops: z.array(z.object({ name: z.string(), family: z.enum(OP_FAMILIES), effect: z.enum(['read', 'write', 'admin']) })),
    families: z.array(z.object({ family: z.enum(OP_FAMILIES), ops: z.array(z.string()) })),
    outcomes: z.array(z.string()).optional(),
    harnesses: z.array(z.string()),
    transports: z.array(z.string()),
    roles: z.array(z.object({ role: z.string(), ladder: z.string() })),
    review_modes: z.array(z.string()),
    trust: z.array(z.string()),
  }),
  effect: 'read',
  requires: 'human',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  // People-only UI op: no legacy handoff hint, unknown to Guest-only callers (see OpDef.peopleOnlyUi).
  peopleOnlyUi: true,
  handler: (ctx) => {
    const ops = callerOps(ctx).map((o) => ({ name: o.name, family: familyOf(o.name), effect: o.effect }));
    const families = OP_FAMILIES.map((family) => ({ family, ops: ops.filter((o) => o.family === family).map((o) => o.name) })).filter((f) => f.ops.length > 0);
    return {
      ops,
      families,
      ...(hasAdminCapability(ctx.caller.principal) ? { outcomes: [...AUDIT_OUTCOMES] } : {}),
      harnesses: [...HARNESSES],
      transports: [...TRANSPORTS],
      roles: ROLES.map((role) => ({ role, ladder: LADDER_OF[role] })),
      review_modes: [...REVIEW_MODES],
      trust: [...TrustSchema.options],
    };
  },
  isolation: { kind: 'inputs', build: () => ({ addressed: [], broad: [{}] }) },
});
