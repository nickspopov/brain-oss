// space_rules_approve: puts a pending revision of a space's AGENTS.md in force (contract 1.28).
import { z } from 'zod';
import { approveRules } from '../../core/rulesapproval.js';
import { defineOp } from '../define.js';
import { SlugSchema } from '../types.js';
import { RevNumber, writeCtx, writeMeta } from './common.js';

export const spaceRulesApproveOp = defineOp({
  name: 'space_rules_approve',
  summary: 'Approve the current AGENTS.md of a space as its rules (needs the admin role on the space).',
  description:
    'Agents follow the newest AGENTS.md revision that a space admin wrote or approved. This approves the current ' +
    'revision as it is. Read it first (compare with diff) and pass its number as rev: if the file changed since, you ' +
    'get conflict "stale" and nothing is approved. In an executable space only a person can approve text of an ' +
    'author whose trust is not admin. To refuse a change, revert the file to the revision in force.',
  input: z.object({ space: SlugSchema, rev: RevNumber, ...writeMeta }).strict(),
  output: z.object({ space: z.string(), rev: z.number().int(), unchanged: z.literal(true).optional() }),
  effect: 'write',
  requires: 'any',
  expose: ['mcp', 'mcpl', 'rest'],
  featureSet: 'brain.review',
  idempotent: true,
  handler: (ctx, input) => approveRules(writeCtx(ctx, 'space_rules_approve', input.request_id), input.space, input.rev),
  render: (o) => (o.unchanged ? `Unchanged: ${o.space}/AGENTS.md rev ${o.rev} is in force already.` : `Approved: ${o.space}/AGENTS.md rev ${o.rev} is in force.`),
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({ addressed: [{ input: { space: hidden.space, rev: 1 }, missing: { space: 'no-such-space', rev: 1 } }], broad: [] }),
  },
});
