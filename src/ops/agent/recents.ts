// recents: what you read, and what changed since (spec §9.3.3; contract 1.21). People only; your own read marks.
import { z } from 'zod';
import { recents } from '../../core/today.js';
import { defineOp } from '../define.js';
import { CursorSchema } from '../types.js';

export const recentsOp = defineOp({
  name: 'recents',
  summary: 'People: documents you read completely, newest first, with how many revisions came since.',
  description:
    'Your own reading list: live documents you can still read that you read completely in the last 180 days ' +
    '(messages are never listed), newest read first. read_rev is the revision you read, new_revisions how many ' +
    'revisions followed. Times are epoch milliseconds. Page with cursor.',
  input: z.object({ limit: z.number().int().min(1).max(20).optional(), cursor: CursorSchema.optional() }).strict(),
  output: z.object({
    items: z.array(
      z.object({
        doc: z.object({ id: z.string(), space: z.string(), path: z.string(), title: z.string(), rev: z.number().int(), updated_at: z.number().int() }),
        read_rev: z.number().int(),
        read_at: z.number().int(),
        new_revisions: z.number().int(),
      }),
    ),
    next_cursor: z.string().optional(),
  }),
  effect: 'read',
  requires: 'human',
  expose: ['rest'],
  peopleOnlyUi: true,
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => recents(ctx, { limit: input.limit ?? 8, cursor: input.cursor }),
  // No auditDetail: the audit row carries no read-mark payload (§10.8).
  isolation: { kind: 'inputs', build: () => ({ addressed: [], broad: [{}, { limit: 20 }] }) },
});
