// digest: what happened, grouped into structured events (sentences are worded by the client), with routine events
// marked (contract 1.22; spec §6.5, §6.6, §9.3.4). People only, REST only (a UI op): unknown to every agent.
import { z } from 'zod';
import { DIGEST_KINDS, DIGEST_VERBS, digest, type DigestKind } from '../../core/digest.js';
import { defineOp } from '../define.js';
import { CursorSchema, PrincipalKindSchema, SlugSchema, TrustSchema } from '../types.js';

const Actor = z.object({
  name: z.string(),
  kind: PrincipalKindSchema.optional(),
  trust: TrustSchema.optional(),
  external: z.literal(true).optional(),
});
const DigestObject = z.object({
  kind: z.enum(['doc', 'proposal', 'message']),
  id: z.string(),
  title: z.string(),
  space: z.string(),
  path: z.string().optional(),
});
const Event = z.object({
  id: z.string(),
  actor: Actor,
  verb: z.enum(DIGEST_VERBS as [string, ...string[]]),
  objects: z.array(DigestObject),
  objects_more: z.number().int(),
  space: z.string(),
  count: z.number().int(),
  first_at: z.number().int(),
  last_at: z.number().int(),
  routine: z.boolean(),
  flagged: z.boolean(),
  from_path: z.string().optional(),
  note: z.object({ code: z.string(), args: z.array(z.string()) }).optional(),
  waiting_item: z.string().optional(),
});

export const digestOp = defineOp({
  name: 'digest',
  summary: 'What happened in a time window, grouped into events with routine ones marked (people only; the UI).',
  description:
    'Events in documents, proposals and conversations you can see now, grouped per local day (tz, an IANA name): ' +
    'documents created, edited, moved, deleted, reverted or restored; notes left in unsorted/; proposals made and ' +
    'decided; messages sent (one event per sender, thread and day). Window (since, until] in epoch ms, at most 31 ' +
    'days, by default the last 7 days. Optional filters: author (principal name), space, kinds. notable_only leaves ' +
    'out routine events; per_actor: 1 gives one row per actor (its newest notable document, note or proposal event). ' +
    'totals only with author. Days newest first; events by last_at, newest first. Paginate with cursor/next_cursor ' +
    '(limit 50 by default, max 100). Reads are never events.',
  input: z
    .object({
      since: z.number().int().min(0).optional(),
      until: z.number().int().min(0).optional(),
      author: z.string().min(1).max(64).optional(),
      space: SlugSchema.optional(),
      kinds: z
        .array(z.enum(DIGEST_KINDS as [DigestKind, ...DigestKind[]]))
        .min(1)
        .max(4)
        .optional(),
      per_actor: z.literal(1).optional(),
      notable_only: z.boolean().optional(),
      tz: z.string().min(1).max(64),
      cursor: CursorSchema.optional(),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  output: z.object({
    days: z.array(z.object({ date: z.string(), events: z.array(Event) })),
    totals: z
      .object({
        by_space: z.array(z.object({ space: z.string(), edits: z.number().int() })),
        by_space_more: z.number().int(),
        sent: z.number().int(),
        received: z.number().int(),
      })
      .optional(),
    next_cursor: z.string().optional(),
  }),
  effect: 'read',
  requires: 'human',
  expose: ['rest'],
  // People-only UI op: no legacy handoff hint, unknown to Guest-only callers (see OpDef.peopleOnlyUi).
  peopleOnlyUi: true,
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) =>
    digest(ctx, {
      since: input.since,
      until: input.until,
      author: input.author,
      space: input.space,
      kinds: input.kinds,
      perActor: input.per_actor === 1,
      notableOnly: input.notable_only,
      tz: input.tz,
      cursor: input.cursor,
      limit: input.limit ?? 50,
    }),
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({
      addressed: [
        { input: { tz: 'UTC', space: hidden.space }, missing: { tz: 'UTC', space: 'no-such-space' } },
        { input: { tz: 'UTC', space: hidden.space, per_actor: 1 }, missing: { tz: 'UTC', space: 'no-such-space', per_actor: 1 } },
      ],
      broad: [
        { tz: 'UTC' },
        { tz: 'UTC', limit: 100 },
        { tz: 'UTC', limit: 2 },
        { tz: 'UTC', kinds: ['proposals'], limit: 1 },
        { tz: 'UTC', kinds: ['mail'] },
        { tz: 'UTC', per_actor: 1, notable_only: true },
      ],
    }),
  },
});
