// today: the ranked waiting list, its counts and the visit marker (spec §6.1–6.4, §9.3.1; contract 1.21). People only.
import { z } from 'zod';
import { OpError } from '../../core/errors.js';
import { today, TODAY_LIMIT_DEFAULT, type TodayItem } from '../../core/today.js';
import { defineOp } from '../define.js';
import { callerOps } from '../orient.js';
import { CursorSchema } from '../types.js';

/** An IANA time zone name the runtime knows (e.g. "Europe/Berlin", "UTC"). */
export const TzSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown time zone: give an IANA name such as Europe/Berlin.');

const Related = z.object({ kind: z.enum(['message', 'doc']), id: z.string(), title: z.string() });

const Item = z.object({
  kind: z.enum(['message', 'proposal', 'rules', 'unsorted']),
  id: z.string(),
  bucket: z.enum(['due', 'messages', 'proposals', 'old', 'unsorted']),
  /** Epoch ms: changed_at of a message, created_at of a proposal, the change of a rules row, the oldest note of the unsorted row. */
  t: z.number().int(),
  age_ms: z.number().int(),
  old: z.boolean(),
  title: z.string(),
  space: z.string(),
  from: z.string().optional(),
  snippet: z.string().optional(),
  status: z.enum(['new', 'updated', 'received', 'done', 'declined']).optional(),
  /** Head revision of a message: pass it as handoff_ack.expected_rev. */
  rev: z.number().int().optional(),
  due_at: z.number().int().optional(),
  options: z.array(z.string()).max(4).optional(),
  related: z.array(Related).max(3).optional(),
  proposal: z
    .object({
      doc_id: z.string().optional(),
      path: z.string(),
      human_required: z.boolean(),
      stale: z.boolean(),
      diff_lines: z.array(z.string()).max(6).optional(),
    })
    .optional(),
  /** 1.28: an AGENTS.md revision that waits for your approval (space_rules_approve with this rev). */
  rules: z
    .object({
      path: z.string(),
      rev: z.number().int(),
      /** Pass it to space_rules_approve with the rev. */
      content_hash: z.string(),
      /** What agents follow meanwhile: null = nothing, the same number = this text, which no space admin has approved. */
      in_force_rev: z.number().int().nullable(),
      diff_lines: z.array(z.string()).max(6).optional(),
    })
    .optional(),
  unsorted: z
    .object({
      count: z.number().int(),
      oldest_days: z.number().int(),
      spaces: z.array(z.object({ slug: z.string(), name: z.string(), home_of: z.string().optional() })).max(3),
      spaces_more: z.number().int(),
    })
    .optional(),
});

const Output = z.object({
  now: z.number().int(),
  visit: z.object({ visit_at: z.number().int().nullable(), prev_visit_at: z.number().int().nullable() }),
  counts: z.object({
    messages: z.number().int(),
    proposals: z.number().int(),
    rules: z.number().int(),
    unsorted: z.number().int(),
    total: z.number().int(),
    new_since_visit: z.number().int(),
  }),
  items: z.array(Item),
  next_cursor: z.string().optional(),
  handled_week: z.object({
    messages: z.number().int(),
    proposals: z.number().int(),
    last: z
      .object({
        kind: z.enum(['message', 'proposal']),
        id: z.string(),
        title: z.string(),
        decision: z.enum(['done', 'declined', 'accepted', 'rejected']),
        at: z.number().int(),
      })
      .optional(),
  }),
});

/** UTF-8 bytes of the body excerpts of one item: its snippet and its diff lines. */
const excerptBytes = (i: TodayItem): number =>
  (i.snippet !== undefined ? Buffer.byteLength(i.snippet, 'utf8') : 0) + (i.proposal?.diff_lines ?? i.rules?.diff_lines ?? []).reduce((n, l) => n + Buffer.byteLength(l, 'utf8'), 0);

export const todayOp = defineOp({
  name: 'today',
  summary: 'People: what waits for you, ranked, with counts and your visit marker.',
  description:
    'The Today list: messages to you that are not done (outside spaces where you are only a Guest), open proposals ' +
    'you can decide, with rules: true changed space rules (AGENTS.md) that wait for your approval, and, for curators, one row for unsorted notes older than 14 days. Ranked: due within 48 hours, ' +
    'messages, proposals, items older than 14 days, unsorted. counts cover every eligible item; pages of `limit` ' +
    'items (next_cursor while more follow). mark_visit records this load as your visit (a new visit after 30 ' +
    'minutes). handled_week counts what you answered and decided in 7 days. Times are epoch milliseconds.',
  input: z
    .object({
      mark_visit: z.boolean().optional(),
      tz: TzSchema.optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: CursorSchema.optional(),
      /** 1.28: also list space rules that wait for your approval (kind `rules`). */
      rules: z.boolean().optional(),
    })
    .strict(),
  output: Output,
  effect: 'read',
  requires: 'human',
  expose: ['rest'],
  peopleOnlyUi: true,
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => {
    // Body excerpts (snippets, diff lines) are charged to the same per-principal byte budget as `read` (§9.0.2f):
    // a caller whose `read` is byte-limited does not get excerpts here either.
    const limiter = ctx.core.limiter;
    const wait = limiter.blocked('read_bytes', ctx.principal.id);
    if (wait > 0) throw new OpError('rate_limited', { retry_after_ms: wait });
    const out = today(ctx, {
      markVisit: input.mark_visit ?? false,
      tz: input.tz,
      limit: input.limit ?? TODAY_LIMIT_DEFAULT,
      cursor: input.cursor,
      rules: input.rules ?? false,
      curator: callerOps(ctx).some((op) => op.name === 'curation_unsorted_list'),
    });
    const excerpts = out.items.reduce((n, i) => n + excerptBytes(i), 0);
    if (excerpts > 0) limiter.charge('read_bytes', ctx.principal.id, excerpts);
    return out;
  },
  // No auditDetail: the audit row carries no visit or list payload (§10.8).
  isolation: { kind: 'inputs', build: () => ({ addressed: [], broad: [{}, { limit: 200 }] }) },
});
