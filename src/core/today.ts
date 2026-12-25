// Today (spec §6.1–6.4, §9.3.1): the ranked list of what waits for the caller, its counts, the visit marker and
// the week's handled work; and `recents` (§9.3.3), the caller's own read marks. Every field comes from a projection
// the caller already receives (§9.0.2b); every count, rank, bucket and cursor is computed over the eligible
// (visible) set only (§9.0.2c); mail in a space where the caller is message-only (Guest, external) is removed before
// anything is computed (§9.0.2g).
import { linksFrom } from '../store/itemlinks.js';
import { messageMetaOf, type MessageMeta } from '../store/messagemeta.js';
import { readMarksOf } from '../store/readmarks.js';
import { getDocLocation } from '../store/documents.js';
import type { SpaceRow } from '../store/types.js';
import { openCursor, sealCursor } from './cursor.js';
import { bodyText } from './documents.js';
import {
  atLeast,
  candidateSpaceIds,
  isMessageOnly,
  readableDocViews,
  requireDoc,
  revisionsOf,
  visibleProposals,
  visibleSpaces,
  type AccessContext,
  type DocumentView,
  type ProposalAccess,
} from './guard.js';
import { boxMessages, getMessage, isResolved, statusOf, visibleMessage, type MessageListRow, type MessageStatus } from './inbox.js';
import { homeOwners } from './pins.js';
import { getProposal } from './proposals.js';
import { proposalOut } from './proposalview.js';
import { canApproveRules, spaceRules, type SpaceRules } from './rules.js';
import { relatedOut, resolveAll, type RelatedOut } from './related.js';
import { boundedPatch } from './textdiff.js';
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

export type ItemKind = 'message' | 'proposal' | 'rules' | 'unsorted';
export type Bucket = 'due' | 'messages' | 'proposals' | 'old' | 'unsorted';

export interface Rankable {
  kind: ItemKind;
  id: string;
  /** `changed_at` of a message, `created_at` of a proposal, the pending revision's time of a rules row, the oldest note of the unsorted row. */
  t: number;
  /** Only messages carry one (explicit `due_at`, never parsed from text). */
  due_at?: number | undefined;
}

const BUCKET_ORDER: readonly Bucket[] = ['due', 'messages', 'proposals', 'old', 'unsorted'];
const KIND_ORDER: Record<ItemKind, number> = { message: 0, proposal: 1, rules: 2, unsorted: 3 };

export const isOld = (t: number, now: number): boolean => now - t >= OLD_MS;

export function bucketOf(r: Rankable, now: number): Bucket {
  if (r.kind === 'unsorted') return 'unsorted';
  if (r.due_at !== undefined && r.due_at <= now + DUE_SOON_MS) return 'due';
  if (isOld(r.t, now)) return 'old';
  return r.kind === 'message' ? 'messages' : 'proposals';
}

/**
 * §6.2: the concatenation of the five buckets; due soon by `due_at` ascending, the others by `t` descending; equal
 * keys → message, proposal, rules → id ascending. Rules that wait for approval rank among the proposals.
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

const WHITESPACE = /\s/;

/**
 * One line from the start of a message body (the `# title` heading left out), ≤ 300 code points: whitespace runs fold
 * to one space, leading and trailing whitespace is dropped. Equal to `body.replace(/\s+/g, ' ').trim()` cut at 300 code
 * points, but it stops as soon as the snippet is full, so a long body is never normalized as a whole.
 */
export function todaySnippet(text: string): string {
  const heading = /^\uFEFF?#[^\n]*\n/.exec(text);
  let i = heading ? heading[0].length : 0;
  let out = '';
  let n = 0;
  let space = false;
  while (i < text.length && n < SNIPPET_MAX_CP) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    i += ch.length;
    if (WHITESPACE.test(ch)) {
      space = out.length > 0;
      continue;
    }
    if (space) {
      out += ' ';
      space = false;
      if (++n >= SNIPPET_MAX_CP) break;
    }
    out += ch;
    n++;
  }
  return out;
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

/** A space where the caller's mail can be on Today: not archived and not message-only (§6.1 S1, §6.4, §9.0.2g). */
function spaceEligible(ctx: AccessContext, space: SpaceRow | undefined): space is SpaceRow {
  return space !== undefined && space.archived_at === null && !isMessageOnly(ctx, space);
}

/** Mail of a space that is message-only for the caller, or archived, is not on Today (§6.1 S1, §6.4, §9.0.2g). */
function mailSpaceEligible(ctx: AccessContext, spaceId: string): boolean {
  return spaceEligible(ctx, ctx.snapshot.spaceById.get(spaceId));
}

/**
 * The space a document is in now, from its location only (no title, body or other content is fetched): the
 * preliminary message-only exclusion runs on this before any exact-row check reads the document (§9.2, §9.3.3).
 */
function spaceOfDoc(ctx: AccessContext, docId: string): SpaceRow | undefined {
  const loc = getDocLocation(ctx.core.db, docId);
  return loc ? ctx.snapshot.spaceById.get(loc.space_id) : undefined;
}

/** The exact source document of a message, read live through `requireDoc` (§9.0.2a), or undefined. */
function exactDoc(ctx: AccessContext, docId: string): DocumentView | undefined {
  try {
    return requireDoc(ctx, { id: docId }, 'read').doc;
  } catch {
    return undefined;
  }
}

export interface WaitingMessage {
  row: MessageListRow;
  /** The message's own document, already checked as that exact row (`requireDoc` read, live). */
  doc: DocumentView;
}

/**
 * S1: `boxMessages(ctx, 'in', false)` — the caller's unresolved inbound mail through the 1.20 mail predicate — minus
 * every row in a space that is message-only for the caller (and archived spaces), and every row whose own document
 * fails the exact-row check, before anything is counted.
 */
export function waitingMessages(ctx: AccessContext): WaitingMessage[] {
  const out: WaitingMessage[] = [];
  for (const row of boxMessages(ctx, 'in', false)) {
    const w = waitingMessageOf(ctx, row);
    if (w) out.push(w);
  }
  return out;
}

/**
 * S1 for one row (shared with digest's `waiting_item`): a message to the caller, not resolved at its current content
 * (the row-level form of `boxMessages(ctx, 'in', false)`), in a space whose mail can be on Today, whose own document
 * passes the exact-row check; otherwise undefined.
 */
export function waitingMessageOf(ctx: AccessContext, row: MessageListRow): WaitingMessage | undefined {
  if (row.recipient_id !== ctx.principal.id || isResolved(statusOf(row))) return undefined;
  if (!mailSpaceEligible(ctx, row.space_id)) return undefined;
  const doc = exactDoc(ctx, row.doc_id);
  return doc ? { row, doc } : undefined;
}

/**
 * S2: open proposals the caller can decide, from the authorized proposal scan consumed to exhaustion (the scan
 * positions stay internal): role ≥ admin on the target (the `requireProposal(…, 'admin')` check of each exact row),
 * author ≠ caller, target space not archived and not message-only, target document live when the proposal has one
 * (a creation has none).
 */
export function decidableProposals(ctx: AccessContext): ProposalAccess[] {
  return allVisibleProposals(ctx, 'open').filter((a) => isDecidable(ctx, a));
}

/** S2 for one proposal the caller can see (shared with digest's `waiting_item`): the conditions of `decidableProposals`. */
export function isDecidable(ctx: AccessContext, a: ProposalAccess): boolean {
  return (
    a.proposal.status === 'open' &&
    atLeast(a.role, 'admin') &&
    a.proposal.author_id !== ctx.principal.id &&
    spaceEligible(ctx, a.space) &&
    (a.proposal.doc_id === null || (a.doc !== undefined && a.doc.deleted_at === null))
  );
}

interface PendingRules {
  space: SpaceRow;
  rules: SpaceRules & { pending: NonNullable<SpaceRules['pending']> };
}

/** S4 (1.28): the spaces whose newest AGENTS.md revision waits for an approval the caller can give. */
function approvableRules(ctx: AccessContext): PendingRules[] {
  const out: PendingRules[] = [];
  for (const { space } of visibleSpaces(ctx)) {
    if (!spaceEligible(ctx, space)) continue;
    const rules = spaceRules(ctx, space);
    if (rules?.pending && canApproveRules(ctx, space, rules)) out.push({ space, rules: { ...rules, pending: rules.pending } });
  }
  return out;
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

export type { RelatedOut };

/**
 * `related` of a message as Today shows it (§9.2). The exact source comes first: unless the source message is visible
 * to the caller (`visibleMessage`) in a space where its mail may be shown, its links are never read and the answer is
 * `undefined`. Then the stored links go through W3's resolver (`resolveAll`, core/related.ts) — the one resolver that
 * `handoff_inbox`, `read` and the conversations use: targets in a message-only space dropped first, messages through
 * `visibleMessage`, plain documents through `requireDoc(…, 'read')`, live only; failed targets dropped silently, in
 * stored order, with no count.
 */
export function relatedOf(ctx: AccessContext, sourceId: string): RelatedOut[] | undefined {
  const source = visibleMessage(ctx, sourceId);
  if (!source || !mailSpaceEligible(ctx, source.space_id)) return undefined;
  return resolveAll(ctx, linksFrom(ctx.core.db, sourceId)).map(relatedOut);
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
  /** `rev` waits for approval; agents follow `in_force_rev` (null: no rules; the same number: rules nobody has approved yet). */
  rules?: { path: string; rev: number; content_hash: string; in_force_rev: number | null; diff_lines?: string[] };
}

export interface HandledWeek {
  messages: number;
  proposals: number;
  last?: { kind: 'message' | 'proposal'; id: string; title: string; decision: 'done' | 'declined' | 'accepted' | 'rejected'; at: number };
}

export interface TodayOut {
  now: number;
  visit: Visit;
  counts: { messages: number; proposals: number; rules: number; unsorted: number; total: number; new_since_visit: number };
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
  /** The client knows rows of kind `rules` (an older one would take them for messages). */
  rules: boolean;
}

type Candidate = Rankable &
  ({ src: 'message'; m: WaitingMessage; meta: MessageMeta | undefined } | { src: 'proposal'; a: ProposalAccess } | { src: 'rules'; r: PendingRules } | { src: 'unsorted'; item: TodayItem });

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

/** A waiting message on the page. Its source was checked as that exact row before it was counted (`waitingMessages`). */
function messageItem(ctx: AccessContext, c: Candidate & { src: 'message' }, bucket: Bucket, now: number): TodayItem {
  const { row: r, doc } = c.m;
  const text = doc.kind === 'text' ? bodyText(ctx, doc.content_hash) : undefined;
  const snippet = text !== undefined ? todaySnippet(text) : undefined;
  const related = relatedOf(ctx, r.doc_id) ?? [];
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

interface ProposalPreview {
  stale: boolean;
  diff_lines?: string[];
}

/**
 * `stale` and `diff_lines` of `proposal_get` (`getProposal`) for an open proposal, cached by everything they depend
 * on (the proposal's content and base, the target document's content, head and state), so a repeated Today load
 * does not compute the same diffs again. Looked up only after the row passed S2's exact checks; the value is a
 * function of content the caller may read, never of who asks.
 */
const PREVIEW_CACHE_MAX = 1000;
const previewCache = new Map<string, ProposalPreview>();

function proposalPreview(ctx: AccessContext, a: ProposalAccess): ProposalPreview {
  const p = a.proposal;
  const d = a.doc;
  const key = [ctx.core.tenantId, p.id, p.status, p.content_hash, p.base_rev, a.path, d?.content_hash ?? '', d?.head_rev ?? '', d?.deleted_at ?? ''].join('\u0000');
  const hit = previewCache.get(key);
  if (hit) {
    previewCache.delete(key);
    previewCache.set(key, hit);
    return hit;
  }
  const detail = getProposal(ctx, p.id);
  // A truncated diff is never shown as empty.
  const lines = detail.diff_truncated ? undefined : diffLinesOf(detail.diff);
  const out: ProposalPreview = { stale: detail.stale, ...(lines !== undefined ? { diff_lines: lines } : {}) };
  previewCache.set(key, out);
  if (previewCache.size > PREVIEW_CACHE_MAX) previewCache.delete(previewCache.keys().next().value!);
  return out;
}

/** A decidable proposal on the page: the fields of `proposalOut`, `stale` and the diff of `proposal_get`. */
function proposalItem(ctx: AccessContext, a: ProposalAccess, bucket: Bucket, now: number): TodayItem {
  const out = proposalOut(a);
  const p = a.proposal;
  const preview = proposalPreview(ctx, a);
  return {
    kind: 'proposal',
    id: out.id,
    bucket,
    t: p.created_at,
    age_ms: now - p.created_at,
    old: isOld(p.created_at, now),
    // S2 keeps only proposals whose target document is live; a creation has none and is named by its path.
    title: a.doc?.title ?? baseName(out.path),
    space: out.space,
    from: out.author.name,
    proposal: {
      ...(out.doc_id !== undefined ? { doc_id: out.doc_id } : {}),
      path: out.path,
      human_required: out.human_required,
      stale: preview.stale,
      ...(preview.diff_lines !== undefined ? { diff_lines: preview.diff_lines } : {}),
    },
  };
}

/** Rules waiting for approval on the page: who changed them and, when it is short, the diff from the revision in force. */
function rulesItem(ctx: AccessContext, { space, rules }: PendingRules, bucket: Bucket, now: number): TodayItem {
  const { doc, inForce, pending } = rules;
  const diff =
    // Against a text that nobody approved a diff would hide what else approving puts in force.
    inForce && !inForce.unapproved
      ? boundedPatch(doc.path, inForce.rev, pending.rev, bodyText(ctx, inForce.content_hash) ?? '', bodyText(ctx, doc.content_hash) ?? '')
      : undefined;
  const lines = diff !== undefined ? diffLinesOf(diff) : undefined;
  return {
    kind: 'rules',
    id: doc.id,
    bucket,
    t: doc.updated_at,
    age_ms: now - doc.updated_at,
    old: isOld(doc.updated_at, now),
    title: doc.title,
    space: space.slug,
    from: pending.author.name,
    rules: { path: doc.path, rev: pending.rev, content_hash: doc.content_hash, in_force_rev: inForce?.rev ?? null, ...(lines !== undefined ? { diff_lines: lines } : {}) },
  };
}

type Handled = NonNullable<HandledWeek['last']>;

/**
 * A message as a handled row, or nothing: recipient = caller (the box), resolved by the caller, still resolved for
 * the current content, within the week, in a space where the caller's mail may be shown. The row comes from the
 * 1.20 mail predicate, which checks that exact row and its live document; the title is that row's.
 */
function handledMessage(ctx: AccessContext, r: MessageListRow, since: number): Handled | undefined {
  const s = statusOf(r);
  if (s !== 'done' && s !== 'declined') return undefined;
  if (r.resolved_by !== ctx.principal.id || r.resolved_at === null || r.resolved_at < since) return undefined;
  if (!mailSpaceEligible(ctx, r.space_id)) return undefined;
  return { kind: 'message', id: r.doc_id, title: r.title, decision: s, at: r.resolved_at };
}

/**
 * A decided proposal as a handled row, or nothing: decided by the caller within the week; visible to the caller as
 * that exact row (`proposalAccessOf` of the scan, i.e. `requireProposal(…, 'read')`); its **current** target space
 * neither archived nor message-only for the caller; and, when the proposal has a document, that document live and
 * readable now, whose current title is the row's title. Only a proposal without a document (a rejected creation) is
 * named by its path.
 */
function handledProposal(ctx: AccessContext, a: ProposalAccess, since: number): Handled | undefined {
  const p = a.proposal;
  if (p.status !== 'accepted' && p.status !== 'rejected') return undefined;
  if (p.decided_by !== ctx.principal.id || p.decided_at === null || p.decided_at < since) return undefined;
  if (!spaceEligible(ctx, a.space)) return undefined;
  let title: string;
  if (p.doc_id === null) title = baseName(a.path);
  else {
    if (!a.doc || a.doc.deleted_at !== null || a.doc.id !== p.doc_id) return undefined;
    const doc = readableDocViews(ctx, [p.doc_id])[0];
    if (!doc || doc.deleted_at !== null) return undefined;
    title = doc.title;
  }
  return { kind: 'proposal', id: p.id, title, decision: p.status, at: p.decided_at };
}

/**
 * `handled_week` (§9.3.1): every candidate is projected to an eligible handled row or to nothing first; the counts
 * and `last` (the newest; equal times: message first, then id) are taken from that same set.
 */
function handledWeek(ctx: AccessContext, now: number): HandledWeek {
  const since = now - WEEK_MS;
  const msgs: Handled[] = [];
  for (const r of boxMessages(ctx, 'in', true)) {
    const h = handledMessage(ctx, r, since);
    if (h) msgs.push(h);
  }
  const props: Handled[] = [];
  for (const a of [...allVisibleProposals(ctx, 'accepted'), ...allVisibleProposals(ctx, 'rejected')]) {
    const h = handledProposal(ctx, a, since);
    if (h) props.push(h);
  }
  const order = (h: Handled) => (h.kind === 'message' ? 0 : 1);
  const last = [...msgs, ...props].sort((a, b) => b.at - a.at || order(a) - order(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
  return { messages: msgs.length, proposals: props.length, ...(last ? { last } : {}) };
}

const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** `today`: see the module comment and spec §9.3.1. */
export function today(ctx: AccessContext, input: TodayInput): TodayOut {
  const now = ctx.core.now();
  const params = { limit: input.limit, tz: input.tz ?? null, ...(input.rules ? { rules: true } : {}) };
  const offset = input.cursor === undefined ? 0 : openCursor(ctx, 'today', input.cursor, params);
  const visit = todayVisit(ctx, input.markVisit, now);

  const messages = waitingMessages(ctx);
  const meta = messageMetaOf(
    ctx.core.db,
    messages.map((m) => m.row.doc_id),
  );
  const proposals = decidableProposals(ctx);
  const rules = input.rules ? approvableRules(ctx) : [];
  const unsorted = input.curator ? unsortedCandidate(ctx, now) : undefined;
  const candidates: Candidate[] = [
    ...messages.map((m): Candidate => {
      const mm = meta.get(m.row.doc_id);
      return { kind: 'message', id: m.row.doc_id, t: m.row.changed_at, ...(mm?.due_at != null ? { due_at: mm.due_at } : {}), src: 'message', m, meta: mm };
    }),
    ...proposals.map((a): Candidate => ({ kind: 'proposal', id: a.proposal.id, t: a.proposal.created_at, src: 'proposal', a })),
    ...rules.map((r): Candidate => ({ kind: 'rules', id: r.rules.doc.id, t: r.rules.doc.updated_at, src: 'rules', r })),
    ...(unsorted ? [unsorted] : []),
  ];
  const ranked = rankItems(candidates, now);
  // "New" = t > prev_visit_at; with no previous visit, within the last 7 days.
  const newAfter = visit.prev_visit_at ?? now - WEEK_MS;
  const counts = {
    messages: messages.length,
    proposals: proposals.length,
    rules: rules.length,
    unsorted: unsorted ? 1 : 0,
    total: messages.length + proposals.length + rules.length + (unsorted ? 1 : 0),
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
      c.src === 'message'
        ? messageItem(ctx, c, c.bucket, now)
        : c.src === 'proposal'
          ? proposalItem(ctx, c.a, c.bucket, now)
          : c.src === 'rules'
            ? rulesItem(ctx, c.r, c.bucket, now)
            : c.item;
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
  // Order of work (§9.3.3): own marks within 180 days → without message documents and without documents now in a
  // space that is message-only for the caller (from the location only) → `readableDocViews` → live only.
  const marks = readMarksOf(ctx.core.db, ctx.principal.id, now).filter((m) => {
    if (getMessage(ctx.core.db, m.doc_id) !== undefined) return false;
    const space = spaceOfDoc(ctx, m.doc_id);
    return space !== undefined && !isMessageOnly(ctx, space);
  });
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
