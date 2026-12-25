// space_rules_approve: puts a pending revision of a space's AGENTS.md in force (contract 1.28).
import { z } from 'zod';
import { withAddressHelp } from '../../core/addresshelp.js';
import { requireDoc } from '../../core/guard.js';
import { approveRules } from '../../core/rulesapproval.js';
import { defineOp } from '../define.js';
import { IdSchema } from '../types.js';
import { MISSING_ID, RevNumber, writeCtx, writeMeta } from './common.js';

export const spaceRulesApproveOp = defineOp({
  name: 'space_rules_approve',
  summary: 'Approve the current AGENTS.md of a space as its rules (needs the admin role on the space).',
  description:
    'Agents follow the newest AGENTS.md revision that a space admin wrote or approved. This approves the current ' +
    'revision as it is. Read it whole first (compare with diff) and pass the id and rev you read: if the file changed ' +
    'since, you get conflict "stale" and nothing is approved (content_hash of that revision, optional, is checked too). In an executable space only a person can approve. To ' +
    'refuse a change, revert the file to the revision in force.',
  input: z.object({ id: IdSchema, rev: RevNumber, content_hash: z.string().max(128).optional(), ...writeMeta }).strict(),
  output: z.object({ id: z.string(), space: z.string(), rev: z.number().int(), unchanged: z.literal(true).optional() }),
  effect: 'write',
  requires: 'any',
  expose: ['mcp', 'mcpl', 'rest'],
  featureSet: 'brain.review',
  idempotent: true,
  handler: (ctx, input) => withAddressHelp(ctx, { ref: { id: input.id } }, () => approveRules(writeCtx(ctx, 'space_rules_approve', input.request_id), input.id, input.rev, input.content_hash)),
  replayCheck: (ctx, output) => {
    const { id } = output as { id: string };
    withAddressHelp(ctx, { ref: { id } }, () => requireDoc(ctx, { id }, 'read'));
  },
  render: (o) => `${o.unchanged ? 'Unchanged, approved already' : 'Approved'}: ${o.space}/AGENTS.md rev ${o.rev}.`,
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({ addressed: hidden.docIds.map((id) => ({ input: { id, rev: 1 }, missing: { id: MISSING_ID, rev: 1 } })), broad: [] }),
  },
});
