// admin_home_space_create: the home-space template (design §4.2) for an existing agent principal.
// dry_run (default true) returns the exact plan and changes nothing; dry_run: false applies it in one transaction.
import { z } from 'zod';
import { adminPrincipalList } from '../../core/admin.js';
import { notFound } from '../../core/errors.js';
import { createHomeSpace, planHomeSpace } from '../../core/hometemplate.js';
import { findPrincipal } from '../../core/principals.js';
import { defineOp } from '../define.js';
import { ADMIN, ADMIN_ISOLATION, NameSchema, PrincipalViewSchema, RequestId, principalOut } from './common.js';

const PlanSchema = z.object({
  principal: z.string(),
  space: z.string(),
  messages: z.boolean(),
  agents_md: z.object({ path: z.string(), bytes: z.number().int() }),
  grants: z.array(z.object({ subject: z.object({ type: z.enum(['principal', 'group']), name: z.string() }), role: z.literal('admin') })),
  home_space: z.object({ from: z.string().nullable(), to: z.string() }),
  conflicts: z.array(z.string()),
});

export const adminHomeSpaceCreateOp = defineOp({
  name: 'admin_home_space_create',
  summary: 'Create the home space agent-<principal> for an existing agent; dry_run (default) shows the plan only (admin).',
  description:
    'Home-space template for an existing internal agent: space agent-<principal> with messages off and a starter ' +
    'AGENTS.md (unsorted/ layout), an explicit admin grant for the principal, an admin grant for the group curators, ' +
    'and the principal\'s home_space set to it — all in one transaction. dry_run (default true) returns the exact ' +
    'plan (space, grants, home_space change, conflicts) and changes nothing; dry_run: false applies it. Refused for ' +
    'humans, the system principal and external agents; refused with conflict space_exists when the space already exists.',
  input: z.object({ principal: NameSchema, dry_run: z.boolean().optional(), ...RequestId }).strict(),
  output: z.object({ dry_run: z.boolean(), applied: z.boolean(), plan: PlanSchema, principal: PrincipalViewSchema.optional() }),
  ...ADMIN,
  idempotent: true,
  handler: (ctx, i) => {
    const row = findPrincipal(ctx.core, i.principal);
    if (!row) throw notFound();
    if (i.dry_run ?? true) return { dry_run: true, applied: false, plan: planHomeSpace(ctx.core, row) };
    const { plan } = createHomeSpace(ctx, row, i.request_id ?? null);
    const view = adminPrincipalList(ctx, true).find((p) => p.id === row.id)!;
    return { dry_run: false, applied: true, plan, principal: principalOut(view) };
  },
  auditDetail: (i, o) => ({ principal: i.principal, dry_run: o.dry_run, space: o.plan.space, conflicts: o.plan.conflicts.length }),
  render: (o) =>
    o.applied
      ? `Created home space ${o.plan.space} for ${o.plan.principal}.`
      : `Plan (dry run, nothing changed): create ${o.plan.space} for ${o.plan.principal}; ` +
        `${o.plan.grants.map((g) => `${g.subject.type} ${g.subject.name}: ${g.role}`).join(', ')}; ` +
        `home_space ${o.plan.home_space.from ?? 'none'} -> ${o.plan.home_space.to}.` +
        (o.plan.conflicts.length > 0 ? ` Conflicts: ${o.plan.conflicts.join(' ')}` : ' No conflicts.'),
  isolation: ADMIN_ISOLATION,
});
