// Today (spec §6.1–6.4, §9.3.1): the ranked list of what waits for the caller, its counts, the visit marker and
// the week's handled work; and `recents` (§9.3.3), the caller's own read marks. Every field comes from a projection
// the caller already receives (§9.0.2b); every count, rank, bucket and cursor is computed over the eligible
// (visible) set only (§9.0.2c); mail in a space where the caller is message-only (Guest, external) is removed before
// anything is computed (§9.0.2g).
import { linksFrom, type ItemLink } from '../store/itemlinks.js';
import { messageMetaOf, type MessageMeta } from '../store/messagemeta.js';
import { readMarksOf } from '../store/readmarks.js';
import { getDocView } from '../store/documents.js';
import { openCursor, sealCursor } from './cursor.js';
import { bodyText } from './documents.js';
import {
  atLeast,
  candidateSpaceIds,
  isMessageOnly,
  readableDocViews,
  requireDoc,
  requireProposal,
  revisionsOf,
  visibleProposals,
  type AccessContext,
  type DocumentView,
  type ProposalAccess,
} from './guard.js';
import { boxMessages, getMessage, statusOf, visibleMessage, type MessageListRow, type MessageStatus } from './inbox.js';
import { homeOwners } from './pins.js';
import { getProposal } from './proposals.js';
import { unsortedRows } from './unsorted.js';
import { todayVisit, type Visit } from './visits.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** An item is old (bucket 4, compact) at this age. */
export const OLD_MS = 14 * DAY;
/** Due soon: `due_at ≤ now + 48 h` (overdue included). */
export const DUE_SOON_MS = 48 * HOUR;
/** S3: unsorted notes older than this many days. */
export const UNSORTED_DAYS = 14;
/** `handled_week` and the fallback window of `new_since_visit` without a previous visit. */
export const WEEK_MS = 7 * DAY;
/** A `today` page: at most this many bytes of JSON (ends at the last whole item). */
export const TODAY_PAGE_BYTES = 256 * 1024;
/** Room kept for the response envelope around `result` (REST `{ok, result}`, notes, hints). */
const ENVELOPE_RESERVE = 4 * 1024;
export const SNIPPET_MAX_CP = 300;
export const DIFF_MAX_LINES = 6;
export const DIFF_LINE_MAX_CP = 200;
export const UNSORTED_SPACES_CAP = 3;
export const TODAY_LIMIT_DEFAULT = 50;

// --- ranking (§6.2), pure -------------------------------------------------------------------------------------------

export type ItemKind = 'message' | 'proposal' | 'unsorted';
export type Bucket = 'due' | 'messages' | 'proposals' | 'old' | 'unsorted';

export interface Rankable {
  kind: ItemKind;
  id: string;
  /** `changed_at` of a message, `created_at` of a proposal, the oldest note of the unsorted row. */
  t: number;
  /** Only messages carry one (explicit `due_at`, never parsed from text). */
  due_at?: number | undefined;
}

const BUCKET_ORDER: readonly Bucket[] = ['due', 'messages', 'proposals', 'old', 'unsorted'];
const KIND_ORDER: Record<ItemKind, number> = { message: 0, proposal: 1, unsorted: 2 };

export const isOld = (t: number, now: number): boolean => now - t >= OLD_MS;

export function bucketOf(r: Rankable, now: number): Bucket {
  if (r.kind === 'unsorted') return 'unsorted';
  if (r.due_at !== undefined && r.due_at <= now + DUE_SOON_MS) return 'due';
  if (isOld(r.t, now)) return 'old';
  return r.kind === 'message' ? 'messages' : 'proposals';
}

/**
 * §6.2: the concatenation of the five buckets; due soon by `due_at` ascending, the others by `t` descending; equal
 * keys → message before proposal → id ascending.
 */
export function rankItems<T extends Rankable>(items: readonly T[], now: number): (T & { bucket: Bucket })[] {
  const tagged = items.map((r) => ({ ...r, bucket: bucketOf(r, now) }));
  return tagged.sort((a, b) => {
    const ba = BUCKET_ORDER.indexOf(a.bucket);
    const bb = BUCKET_ORDER.indexOf(b.bucket);
    if (ba !== bb) return ba - bb;
    const key = a.bucket === 'due' ? a.due_at! - b.due_at! : b.t - a.t;
    if (key !== 0) return key;
    if (a.kind !== b.kind) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

// --- text bounds ----------------------------------------------------------------------------------------------------

/** At most `max` code points (never splits a surrogate pair, so never a UTF-8 code point). */
export function cutCodePoints(s: string, max: number): string {
  let n = 0;
  let i = 0;
  while (i < s.length && n < max) {
    const c = s.codePointAt(i)!;
    i += c > 0xffff ? 2 : 1;
    n++;
  }
  return s.slice(0, i);
}

const codePoints = (s: string): number => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

/** One line from the start of a message body (the `# title` heading left out), ≤ 300 code points. */
export function todaySnippet(text: string): string {
  const body = text.replace(/^\uFEFF?#[^\n]*\n/, '');
  return cutCodePoints(body.replace(/\s+/g, ' ').trim(), SNIPPET_MAX_CP);
}

/**
 * Changed lines of a unified diff, all or nothing: present only when there are at most 6 changed lines and each is
 * at most 200 code points; undefined otherwise (the UI then shows "Open document").
 */
export function diffLinesOf(diff: string): string[] | undefined {
  const lines = diff.split('\n');
  const start = lines.findIndex((l) => l.startsWith('@@'));
  if (start < 0) return [];
  // After the first hunk header every '+'/'-' line is a change (a removed '-- x' line reads '--- x').
  const changed = lines.slice(start).filter((l) => l.startsWith('+') || l.startsWith('-'));
  if (changed.length > DIFF_MAX_LINES) return undefined;
  if (changed.some((l) => codePoints(l) > DIFF_LINE_MAX_CP)) return undefined;
  return changed;
}

const baseName = (path: string): string => {
  const last = path.slice(path.lastIndexOf('/') + 1);
  const dot = last.lastIndexOf('.');
  return dot > 0 ? last.slice(0, dot) : last;
};

// --- sources --------------------------------------------------------------------------------------------------------

/** Mail of a space that is message-only for the caller, or archived, is not on Today (§6.1 S1, §6.4, §9.0.2g). */
function mailSpaceEligible(ctx: AccessContext, spaceId: string): boolean {
  const space = ctx.snapshot.spaceById.get(spaceId);
  return space !== undefined && space.archived_at === null && !isMessageOnly(ctx, space);
}

/**
 * S1: `boxMessages(ctx, 'in', false)` — the caller's unresolved inbound mail through the 1.20 mail predicate — minus
 * every row in a space that is message-only for the caller (and archived spaces), before anything is counted.
 */
export function waitingMessages(ctx: AccessContext): MessageListRow[] {
  return boxMessages(ctx, 'in', false).filter((r) => mailSpaceEligible(ctx, r.space_id));
}

/**
 * S2: open proposals the caller can decide, from the authorized proposal scan consumed to exhaustion (the scan
 * positions stay internal): role ≥ admin on the target, author ≠ caller, target space not archived, target document
 * live when the proposal has one (a creation has none).
 */
export function decidableProposals(ctx: AccessContext): ProposalAccess[] {
  return allVisibleProposals(ctx, 'open').filter(
    (a) =>
      atLeast(a.role, 'admin') &&
      a.proposal.author_id !== ctx.principal.id &&
      a.space.archived_at === null &&
      (a.proposal.doc_id === null || (a.doc !== undefined && a.doc.deleted_at === null)),
  );
}

function allVisibleProposals(ctx: AccessContext, status: 'open' | 'accepted' | 'rejected'): ProposalAccess[] {
  const spaceIds = candidateSpaceIds(ctx);
  const out: ProposalAccess[] = [];
  let beforeOrd: number | undefined;
  for (;;) {
    const page = visibleProposals(ctx, { spaceIds, status, limit: 200, beforeOrd });
    out.push(...page.items);
    if (page.nextOrd === undefined) return out;
    beforeOrd = page.nextOrd;
  }
}

export interface RelatedOut {
  kind: 'message' | 'doc';
  id: string;
  title: string;
}

/**
 * The related resolver for a reader (§9.2), local to Today until W3's `src/core/related.ts` lands (integration
 * point: replace with that resolver). First the target's space: any target in a space that is message-only for the
 * caller is dropped; then a message (or a document backed by a message) through `visibleMessage`, a plain document
 * through `requireDoc(…, 'read')`, live only. Failed targets are dropped silently, in stored order, with no count.
 */
export function resolveRelated(ctx: AccessContext, links: readonly ItemLink[]): RelatedOut[] {
  const out: RelatedOut[] = [];
  for (const l of links) {
    const d = getDocView(ctx.core.db, l.id);
    const space = d ? ctx.snapshot.spaceById.get(d.space_id) : undefined;
    if (!d || !space || isMessageOnly(ctx, space)) continue;
    if (getMessage(ctx.core.db, l.id)) {
      const m = visibleMessage(ctx, l.id);
      if (m) out.push({ kind: 'message', id: l.id, title: m.title });
      continue;
    }
    if (l.kind === 'message') continue;
    try {
      const { doc } = requireDoc(ctx, { id: l.id }, 'read');
      out.push({ kind: 'doc', id: l.id, title: doc.title });
    } catch {
      // Hidden, trashed or missing: dropped with no remnant.
    }
  }
  return out;
}

// --- the op ---------------------------------------------------------------------------------------------------------

export interface UnsortedSpaceOut {
  slug: string;
  name: string;
  home_of?: string;
}

export interface TodayItem {
  kind: ItemKind;
  id: string;
  bucket: Bucket;
  t: number;
  age_ms: number;
  old: boolean;
  title: string;
  space: string;
  from?: string;
  snippet?: string;
  status?: MessageStatus;
  rev?: number;
  due_at?: number;
  options?: string[];
  related?: RelatedOut[];
  proposal?: { doc_id?: string; path: string; human_required: boolean; stale: boolean; diff_lines?: string[] };
  unsorted?: { count: number; oldest_days: number; spaces: UnsortedSpaceOut[]; spaces_more: number };
}

export interface HandledWeek {
  messages: number;
  proposals: number;
  last?: { kind: 'message' | 'proposal'; id: string; title: string; decision: 'done' | 'declined' | 'accepted' | 'rejected'; at: number };
}

export interface TodayOut {
  now: number;
  visit: Visit;
  counts: { messages: number; proposals: number; unsorted: number; total: number; new_since_visit: number };
  items: TodayItem[];
  next_cursor?: string;
  handled_week: HandledWeek;
}

export interface TodayInput {
  markVisit: boolean;
  tz?: string | undefined;
  limit: number;
  cursor?: string | undefined;
  /** `curation_unsorted_list` is in the caller's tool set (decided by ops/, which owns the tool set). */
  curator: boolean;
}

type Candidate = Rankable &
  ({ src: 'message'; row: MessageListRow; meta: MessageMeta | undefined } | { src: 'proposal'; a: ProposalAccess } | { src: 'unsorted'; item: TodayItem });

function unsortedCandidate(ctx: AccessContext, now: number): Candidate | undefined {
  const rows = unsortedRows(ctx, { olderThanDays: UNSORTED_DAYS, now });
  if (rows.length === 0) return undefined;
  const perSpace = new Map<string, { slug: string; name: string; id: string; count: number }>();
  for (const { space } of rows) {
    const s = perSpace.get(space.id);
    if (s) s.count++;
    else perSpace.set(space.id, { slug: space.slug, name: space.name, id: space.id, count: 1 });
  }
  // Most notes first, then slug; the rest is counted in spaces_more.
  const sorted = [...perSpace.values()].sort((a, b) => b.count - a.count || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const homes = homeOwners(ctx);
  const oldest = rows[0]!.doc.created_at;
  const count = rows.length;
  const item: TodayItem = {
    kind: 'unsorted',
    id: 'unsorted',
    bucket: 'unsorted',
    t: oldest,
    age_ms: now - oldest,
    old: isOld(oldest, now),
    title: `${count} unsorted note${count === 1 ? '' : 's'} older than ${UNSORTED_DAYS} days`,
    space: sorted[0]!.slug,
    unsorted: {
      count,
      oldest_days: Math.max(0, Math.floor((now - oldest) / DAY)),
      spaces: sorted.slice(0, UNSORTED_SPACES_CAP).map((s) => ({ slug: s.slug, name: s.name, ...(homes.has(s.id) ? { home_of: homes.get(s.id)! } : {}) })),
      spaces_more: Math.max(0, sorted.length - UNSORTED_SPACES_CAP),
    },
  };
  return { kind: 'unsorted', id: 'unsorted', t: oldest, src: 'unsorted', item };
}

function messageItem(ctx: AccessContext, c: Candidate & { src: 'message' }, bucket: Bucket, now: number): TodayItem {
  const r = c.row;
  let snippet: string | undefined;
  try {
    const { doc } = requireDoc(ctx, { id: r.doc_id }, 'read');
    const text = doc.kind === 'text' ? bodyText(ctx, doc.content_hash) : undefined;
    if (text !== undefined) snippet = todaySnippet(text);
  } catch {
    snippet = undefined;
  }
  const related = resolveRelated(ctx, linksFrom(ctx.core.db, r.doc_id));
  return {
    kind: 'message',
    id: r.doc_id,
    bucket,
    t: r.changed_at,
    age_ms: now - r.changed_at,
    old: isOld(r.changed_at, now),
    title: r.title,
    space: r.space_slug,
    from: r.sender_name,
    ...(snippet ? { snippet } : {}),
    status: statusOf(r),
    rev: r.head_rev,
    ...(c.meta?.due_at != null ? { due_at: c.meta.due_at } : {}),
    ...(c.meta?.options != null ? { options: c.meta.options } : {}),
    ...(related.length > 0 ? { related } : {}),
  };
}

function proposalItem(ctx: AccessContext, a: ProposalAccess, bucket: Bucket, now: number): TodayItem {
  const p = a.proposal;
  let diffLines: string[] | undefined;
  try {
    const detail = getProposal(ctx, p.id);
    // A truncated diff is never shown as empty.
    if (!detail.diff_truncated) diffLines = diffLinesOf(detail.diff);
  } catch {
    diffLines = undefined;
  }
  const stale = a.doc !== undefined && (a.doc.deleted_at !== null || a.doc.head_rev !== p.base_rev);
  return {
    kind: 'proposal',
    id: p.id,
    bucket,
    t: p.created_at,
    age_ms: now - p.created_at,
    old: isOld(p.created_at, now),
    title: a.doc?.title ?? baseName(a.path),
    space: a.space.slug,
    from: p.author_name,
    proposal: {
      ...(p.doc_id !== null ? { doc_id: p.doc_id } : {}),
      path: a.path,
      human_required: a.space.executable === 1 && p.author_trust !== 'admin',
      stale,
      ...(diffLines !== undefined ? { diff_lines: diffLines } : {}),
    },
  };
}

/**
 * `handled_week` (§9.3.1): the caller's own current resolutions (recipient = caller, resolved by the caller, still
 * resolved for the current content, within 7 days, outside message-only spaces) and the proposals the caller decided
 * in 7 days among the visible ones; `last` is the newest of both with its title re-read now.
 */
function handledWeek(ctx: AccessContext, now: number): HandledWeek {
  const me = ctx.principal.id;
  const since = now - WEEK_MS;
  const msgs = boxMessages(ctx, 'in', true).filter((r) => {
    const s = statusOf(r);
    return (
      mailSpaceEligible(ctx, r.space_id) &&
      (s === 'done' || s === 'declined') &&
      r.resolved_by === me &&
      r.resolved_at !== null &&
      r.resolved_at >= since
    );
  });
  const props = [...allVisibleProposals(ctx, 'accepted'), ...allVisibleProposals(ctx, 'rejected')].filter(
    (a) => a.proposal.decided_by === me && a.proposal.decided_at !== null && a.proposal.decided_at >= since,
  );
  type Last = NonNullable<HandledWeek['last']>;
  const candidates: (Last & { order: number })[] = [
    ...msgs.map((r) => ({ kind: 'message' as const, id: r.doc_id, title: '', decision: statusOf(r) as 'done' | 'declined', at: r.resolved_at!, order: 0 })),
    ...props.map((a) => ({
      kind: 'proposal' as const,
      id: a.proposal.id,
      title: '',
      decision: a.proposal.status as 'accepted' | 'rejected',
      at: a.proposal.decided_at!,
      order: 1,
    })),
  ].sort((a, b) => b.at - a.at || a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let last: Last | undefined;
  for (const c of candidates) {
    const title = currentTitle(ctx, c.kind, c.id);
    if (title === undefined) continue;
    last = { kind: c.kind, id: c.id, title, decision: c.decision, at: c.at };
    break;
  }
  return { messages: msgs.length, proposals: props.length, ...(last ? { last } : {}) };
}

function currentTitle(ctx: AccessContext, kind: 'message' | 'proposal', id: string): string | undefined {
  if (kind === 'message') return visibleMessage(ctx, id)?.title;
  try {
    const a = requireProposal(ctx, id, 'read');
    const docId = a.proposal.doc_id;
    const doc = docId !== null ? readableDocViews(ctx, [docId])[0] : undefined;
    return doc?.title ?? baseName(a.path);
  } catch {
    return undefined;
  }
}

const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** `today`: see the module comment and spec §9.3.1. */
export function today(ctx: AccessContext, input: TodayInput): TodayOut {
  const now = ctx.core.now();
  const params = { limit: input.limit, tz: input.tz ?? null };
  const offset = input.cursor === undefined ? 0 : openCursor(ctx, 'today', input.cursor, params);
  const visit = todayVisit(ctx, input.markVisit, now);

  const messages = waitingMessages(ctx);
  const meta = messageMetaOf(
    ctx.core.db,
    messages.map((r) => r.doc_id),
  );
  const proposals = decidableProposals(ctx);
  const unsorted = input.curator ? unsortedCandidate(ctx, now) : undefined;
  const candidates: Candidate[] = [
    ...messages.map((row): Candidate => {
      const m = meta.get(row.doc_id);
      return { kind: 'message', id: row.doc_id, t: row.changed_at, ...(m?.due_at != null ? { due_at: m.due_at } : {}), src: 'message', row, meta: m };
    }),
    ...proposals.map((a): Candidate => ({ kind: 'proposal', id: a.proposal.id, t: a.proposal.created_at, src: 'proposal', a })),
    ...(unsorted ? [unsorted] : []),
  ];
  const ranked = rankItems(candidates, now);
  // "New" = t > prev_visit_at; with no previous visit, within the last 7 days.
  const newAfter = visit.prev_visit_at ?? now - WEEK_MS;
  const counts = {
    messages: messages.length,
    proposals: proposals.length,
    unsorted: unsorted ? 1 : 0,
    total: messages.length + proposals.length + (unsorted ? 1 : 0),
    new_since_visit: ranked.filter((c) => c.t > newAfter).length,
  };
  const handled_week = handledWeek(ctx, now);

  // The page: ≤ limit items and ≤ 256 KB, ending at the last whole item; at least one item when any is left.
  const shell = { now, visit, counts, items: [], next_cursor: 'x'.repeat(128), handled_week };
  let budget = TODAY_PAGE_BYTES - ENVELOPE_RESERVE - jsonBytes(shell);
  const items: TodayItem[] = [];
  for (let i = offset; i < ranked.length && items.length < input.limit; i++) {
    const c = ranked[i]!;
    const item =
      c.src === 'message' ? messageItem(ctx, c, c.bucket, now) : c.src === 'proposal' ? proposalItem(ctx, c.a, c.bucket, now) : c.item;
    const size = jsonBytes(item) + 1;
    if (items.length > 0 && size > budget) break;
    items.push(item);
    budget -= size;
  }
  const next = offset + items.length;
  return {
    now,
    visit,
    counts,
    items,
    ...(next < ranked.length ? { next_cursor: sealCursor(ctx, 'today', next, params) } : {}),
    handled_week,
  };
}

// --- recents (§9.3.3) ---------------------------------------------------------------------------------------------

export interface RecentOut {
  doc: { id: string; space: string; path: string; title: string; rev: number; updated_at: number };
  read_rev: number;
  read_at: number;
  new_revisions: number;
}

/**
 * The caller's own read marks, newest read first: marks within 180 days → without message documents and spaces that
 * are message-only for the caller → `readableDocViews` → live only → order (read_at desc, doc id) → page.
 * `new_revisions` counts revisions after the mark in the document's public history.
 */
export function recents(ctx: AccessContext, input: { limit: number; cursor?: string | undefined }): { items: RecentOut[]; next_cursor?: string } {
  const now = ctx.core.now();
  const params = { limit: input.limit };
  const offset = input.cursor === undefined ? 0 : openCursor(ctx, 'recents', input.cursor, params);
  if (ctx.principal.kind !== 'human') return { items: [] };
  const marks = readMarksOf(ctx.core.db, ctx.principal.id, now).filter((m) => getMessage(ctx.core.db, m.doc_id) === undefined);
  const views = new Map(readableDocViews(ctx, marks.map((m) => m.doc_id)).map((d) => [d.id, d]));
  const eligible: { mark: (typeof marks)[number]; doc: DocumentView }[] = [];
  for (const mark of marks) {
    const doc = views.get(mark.doc_id);
    if (!doc || doc.deleted_at !== null) continue;
    const space = ctx.snapshot.spaceById.get(doc.space_id);
    if (!space || isMessageOnly(ctx, space)) continue;
    eligible.push({ mark, doc });
  }
  const page = eligible.slice(offset, offset + input.limit);
  const items = page.map(({ mark, doc }): RecentOut => {
    const space = ctx.snapshot.spaceById.get(doc.space_id)!;
    const after = Math.max(0, doc.head_rev - mark.rev);
    const newer = after === 0 ? 0 : revisionsOf(ctx, { space, doc, role: 'read' }, doc.head_rev + 1, after).filter((r) => r.rev > mark.rev).length;
    return {
      doc: { id: doc.id, space: space.slug, path: doc.path, title: doc.title, rev: doc.head_rev, updated_at: doc.updated_at },
      read_rev: mark.rev,
      read_at: mark.read_at,
      new_revisions: newer,
    };
  });
  const next = offset + page.length;
  return { items, ...(next < eligible.length ? { next_cursor: sealCursor(ctx, 'recents', next, params) } : {}) };
}
