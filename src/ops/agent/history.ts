// history: document revisions, newest first; with `summary`, a fold over the same public projection (contract 1.22).
import { z } from 'zod';
import type { RevInfoOut } from '../../core/docview.js';
import { withAddressHelp } from '../../core/addresshelp.js';
import type { AccessContext, DocRefInput } from '../../core/guard.js';
import { historyOf } from '../../core/revisions.js';
import { documentAddress } from '../aliases.js';
import { defineOp } from '../define.js';
import { CursorSchema, RevInfoSchema } from '../types.js';
import { addressedDocRefs, docRef, refOf } from './common.js';
import { quoted } from './llmtext.js';

/** The summary covers at most the newest this many revisions (`partial: true` beyond; spec §9.0.2f, §9.2). */
export const SUMMARY_MAX_REVISIONS = 10_000;
export const SUMMARY_AUTHORS_CAP = 20;
export const SUMMARY_WEEKS_CAP = 104;
export const SUMMARY_WEEK_AUTHORS_CAP = 5;
/** Page size of the internal walk over `history` pages (the op's own maximum). */
const SUMMARY_PAGE = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

const HistorySummarySchema = z.object({
  total: z.number().int(),
  first_at: z.string(),
  by_author: z.array(z.object({ name: z.string(), count: z.number().int() })),
  authors_more: z.number().int(),
  by_week: z.array(
    z.object({
      week_start: z.string(),
      count: z.number().int(),
      authors: z.array(z.string()),
      authors_more: z.number().int(),
    }),
  ),
  weeks_more: z.number().int(),
  partial: z.literal(true).optional(),
});
export type HistorySummary = z.infer<typeof HistorySummarySchema>;

/** Monday 00:00 UTC of the week of an ISO time, as an ISO time. */
export function weekStart(isoTime: string): string {
  const t = Date.parse(isoTime);
  const day = Math.floor(t / DAY_MS);
  // 1970-01-01 was a Thursday: (day + 3) mod 7 = days since Monday.
  const monday = day - ((((day + 3) % 7) + 7) % 7);
  return new Date(monday * DAY_MS).toISOString();
}

const byCountThenName = (a: { name: string; count: number }, b: { name: string; count: number }): number =>
  b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The fold of `summary` over revisions exactly as `history` returns them (names and times as projected; no joins to
 * principals, hidden paths or activity). `partial` = the input is the newest SUMMARY_MAX_REVISIONS of a longer history.
 */
export function foldHistory(revisions: readonly RevInfoOut[], partial: boolean): HistorySummary {
  const authors = new Map<string, number>();
  const weeks = new Map<string, Map<string, number>>();
  let first: string | undefined;
  for (const r of revisions) {
    authors.set(r.author.name, (authors.get(r.author.name) ?? 0) + 1);
    const w = weekStart(r.created_at);
    let m = weeks.get(w);
    if (!m) weeks.set(w, (m = new Map()));
    m.set(r.author.name, (m.get(r.author.name) ?? 0) + 1);
    if (first === undefined || Date.parse(r.created_at) < Date.parse(first)) first = r.created_at;
  }
  const byAuthor = [...authors.entries()].map(([name, count]) => ({ name, count })).sort(byCountThenName);
  const byWeek = [...weeks.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([week_start, m]) => {
      const names = [...m.entries()].map(([name, count]) => ({ name, count })).sort(byCountThenName);
      return {
        week_start,
        count: names.reduce((n, x) => n + x.count, 0),
        authors: names.slice(0, SUMMARY_WEEK_AUTHORS_CAP).map((x) => x.name),
        authors_more: Math.max(0, names.length - SUMMARY_WEEK_AUTHORS_CAP),
      };
    });
  return {
    total: revisions.length,
    first_at: first ?? '',
    by_author: byAuthor.slice(0, SUMMARY_AUTHORS_CAP),
    authors_more: Math.max(0, byAuthor.length - SUMMARY_AUTHORS_CAP),
    by_week: byWeek.slice(0, SUMMARY_WEEKS_CAP),
    weeks_more: Math.max(0, byWeek.length - SUMMARY_WEEKS_CAP),
    ...(partial ? { partial: true as const } : {}),
  };
}

/** `history` pages walked from the head (the same access check and projection on each page), newest first. */
export function historySummary(ctx: AccessContext, ref: DocRefInput): HistorySummary {
  const revisions: RevInfoOut[] = [];
  let cursor: string | undefined;
  let more = false;
  for (;;) {
    const page = historyOf(ctx, ref, cursor, Math.min(SUMMARY_PAGE, SUMMARY_MAX_REVISIONS - revisions.length));
    revisions.push(...page.revisions);
    cursor = page.next_cursor;
    if (cursor === undefined) break;
    if (revisions.length >= SUMMARY_MAX_REVISIONS) {
      more = true;
      break;
    }
  }
  return foldHistory(revisions, more);
}

export const historyOp = defineOp({
  name: 'history',
  summary: 'List the revisions of a document, newest first.',
  description:
    'Returns the revisions of a document (by id, space+path, or path="space/file.md" alone; deleted documents by id); needs read on it. Fields: rev, kind (create, update, ' +
    'move, delete, restore, revert…), author with trust, message, time, size and content hash. Revisions never change; ' +
    'read a past one with read(rev) and roll back with revert(to_rev). Paginate with cursor/next_cursor (limit 50, max 200).',
  input: z
    .object({
      ...docRef,
      cursor: CursorSchema.optional(),
      limit: z.number().int().min(1).max(200).optional(),
      summary: z
        .boolean()
        .optional()
        .describe(
          'Also return summary: totals by author and by week (Monday 00:00 UTC) over the whole history, at most the newest 10,000 revisions (partial: true beyond).',
        ),
    })
    .strict(),
  aliases: [documentAddress],
  output: z.object({ revisions: z.array(RevInfoSchema), next_cursor: z.string().optional(), summary: HistorySummarySchema.optional() }),
  effect: 'read',
  requires: 'any',
  expose: ['mcp', 'mcpl', 'rest'],
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => {
    const out = withAddressHelp(ctx, { ref: refOf(input) }, () => historyOf(ctx, refOf(input), input.cursor, input.limit ?? 50));
    return input.summary === true ? { ...out, summary: historySummary(ctx, refOf(input)) } : out;
  },
  render: (o) =>
    o.revisions
      .map((r) => `rev ${r.rev} ${r.kind} by ${r.author.name} (${r.author.trust}) ${r.created_at}${r.message ? ` message ${quoted(r.message)}` : ''}`)
      .join('\n') + (o.next_cursor ? `\nnext_cursor: ${o.next_cursor}` : ''),
  // Every addressed form also with `summary: true` (1.22): a hidden document's summary ≡ a missing one's.
  isolation: { kind: 'inputs', build: (hidden) => ({ addressed: [...addressedDocRefs(hidden), ...addressedDocRefs(hidden, { summary: true })], broad: [] }) },
});
