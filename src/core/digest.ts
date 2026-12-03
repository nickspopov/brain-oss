// digest (contract 1.22; spec §6.5, §6.6, §9.3.4): what happened, grouped into structured events the client words as
// sentences, with routine events marked. People only (the op is `requires: 'human'`).
//
// Every field comes from a public projection of a row the caller can read now (§9.0.2b), and everything is filtered
// before it is grouped, counted, marked routine or paged (§9.0.2c). Only the sources a call asks for are read.
// - documents and notes: the `feed` projection (its permission filter, `readableDocsFilter`, with the time window in
//   the same SQL, per batch of visible spaces), projected like `activity` (current doc id, title, space and path;
//   `prev_path` only where `filterRevisions` kept it; the raw `space_id` of a blanked row is never read); actor
//   kind/trust from that row's author projection. Rows are in public order (time, document id, revision), never in
//   log order;
// - proposals: made or decided in the window, each checked as `visibleProposals` checks a row, and kept only when the
//   target's *current* space is one of the caller's visible spaces; fields from `proposalOut` (author / decided_by,
//   path; the object is labelled by the last segment of that path);
// - mail: visible envelopes in the caller's visible inbox spaces minus message-only spaces (§9.0.2g), only the
//   `read.handoff` fields (from, to, thread_id, external_from) plus the title and `id_at` (the ULID time of the message
//   id), which dates, windows and groups every mail event. Mail actors carry no kind or trust, mail is never routine,
//   and there is no resolver, resolution time or `mail.closed` event.
// There are no reads of any kind here (no `reads` kind; read marks and visits are never consulted).
import { createHash } from 'node:crypto';
import { decodeTime, encodeTime } from 'ulid';
import { feedRows, type RevisionKind } from '../store/revisions.js';
import type { SqlFilter } from '../store/search.js';
import type { Kind, Trust } from '../store/types.js';
import { openCursor, sealCursor } from './cursor.js';
import { invalidInput, OpError } from './errors.js';
import {
  atLeast,
  candidateSpaceIds,
  filterDocs,
  filterRevisions,
  isMessageOnly,
  readableDocsFilter,
  requireProposal,
  visibleProtectedPaths,
  visibleSpaceIdsBySlug,
  visibleSpaces,
  type AccessContext,
  type FeedRow,
  type ProposalAccess,
} from './guard.js';
import { isInboxSpace } from './handoff.js';
import { visibleMessages, type MessageListRow } from './inbox.js';
import { sendableRecipients } from './messages.js';
import { pathKey } from './paths.js';
import { proposalOut } from './proposalview.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Default window and the look-back of the routine rules R1/R2. */
export const WEEK_MS = 7 * DAY_MS;
/** Longest window `until − since`. */
export const MAX_WINDOW_MS = 31 * DAY_MS;
/** `objects` per event; the rest is counted in `objects_more`. */
export const OBJECTS_CAP = 5;
/** `totals.by_space` entries; the rest is counted in `by_space_more`. */
export const BY_SPACE_CAP = 5;
/** `note.args`: at most 4 values of at most 120 code points. */
export const NOTE_ARGS_CAP = 4;
export const NOTE_ARG_MAX = 120;
/** A page is at most this many bytes of JSON (§9.0.2f). */
export const PAGE_BYTES = 256 * 1024;
/** Kept free in the page budget for the response envelope. */
const ENVELOPE_BYTES = 1024;
const FEED_BATCH = 1000;
const UNSORTED = 'unsorted/';

export type DigestKind = 'docs' | 'proposals' | 'mail' | 'notes';
export const DIGEST_KINDS: readonly DigestKind[] = ['docs', 'proposals', 'mail', 'notes'];
export type DigestVerb =
  | 'doc.created'
  | 'doc.edited'
  | 'doc.moved'
  | 'doc.deleted'
  | 'doc.reverted'
  | 'proposal.made'
  | 'proposal.decided'
  | 'mail.thread'
  | 'note.left';
export const DIGEST_VERBS: readonly DigestVerb[] = [
  'doc.created',
  'doc.edited',
  'doc.moved',
  'doc.deleted',
  'doc.reverted',
  'proposal.made',
  'proposal.decided',
  'mail.thread',
  'note.left',
];

export interface DigestActor {
  name: string;
  kind?: Kind;
  trust?: Trust;
  external?: true;
}

export interface DigestObject {
  kind: 'doc' | 'proposal' | 'message';
  id: string;
  title: string;
  space: string;
  path?: string;
}

export interface DigestEvent {
  id: string;
  actor: DigestActor;
  verb: DigestVerb;
  objects: DigestObject[];
  objects_more: number;
  space: string;
  count: number;
  first_at: number;
  last_at: number;
  routine: boolean;
  flagged: boolean;
  from_path?: string;
  note?: { code: string; args: string[] };
  waiting_item?: string;
}

export interface DigestDay {
  date: string;
  events: DigestEvent[];
}

export interface DigestTotals {
  by_space: { space: string; edits: number }[];
  by_space_more: number;
  sent: number;
  received: number;
}

export interface DigestOut {
  days: DigestDay[];
  totals?: DigestTotals;
  next_cursor?: string;
}

export interface DigestInput {
  since?: number | undefined;
  until?: number | undefined;
  author?: string | undefined;
  space?: string | undefined;
  kinds?: readonly DigestKind[] | undefined;
  perActor?: boolean | undefined;
  notableOnly?: boolean | undefined;
  tz: string;
  cursor?: string | undefined;
  limit: number;
  /** Page budget in bytes; PAGE_BYTES unless a test sets a smaller one (not an op input). */
  pageBytes?: number | undefined;
}

// --- Pure parts (unit-tested in test/unit/digest-routine.test.ts) ------------------------------------------------

/** The verb of a document revision; a creation under `unsorted/` (current path) is a note left there. */
export function verbOf(kind: RevisionKind, currentPath: string): DigestVerb {
  switch (kind) {
    case 'create':
      return isUnsorted(currentPath) ? 'note.left' : 'doc.created';
    case 'update':
    case 'import':
      return 'doc.edited';
    case 'move':
      return 'doc.moved';
    case 'delete':
    case 'expire':
      return 'doc.deleted';
    case 'restore':
    case 'revert':
    case 'undo':
      return 'doc.reverted';
  }
}

export const isUnsorted = (path: string): boolean => pathKey(path).startsWith(UNSORTED);

/** The folder of a path ('' at the root), compared by path key. */
export function folderOf(path: string): string {
  const key = pathKey(path);
  const i = key.lastIndexOf('/');
  return i < 0 ? '' : key.slice(0, i + 1);
}

const isAgentsMd = (path: string): boolean => {
  const key = pathKey(path);
  return key === 'agents.md' || key.endsWith('/agents.md');
};

/** One visible document revision as the routine rules see it (all fields from the caller's feed projection). */
export interface RoutineRow {
  docId: string;
  /** Revision number of the document (public, `revInfo.rev`): the tie-break of equal times within a document. */
  rev: number;
  kind: RevisionKind;
  authorName: string;
  authorKind: Kind;
  /** Public time of the revision (`created_at`); rows are ordered by (at, docId, rev), never by log position. */
  at: number;
  /** Current space and path of the document. */
  spaceId: string;
  path: string;
  /** `prev_path` as `filterRevisions` left it (null when hidden or not a move). */
  prevPath: string | null;
  attention: boolean;
}

export interface RoutineFacts {
  /** The document's current path is a protected path the caller can see. */
  protectedPath: boolean;
}

/**
 * Public chronological order of revisions: time, then document id, then revision number. The log position (`seq`)
 * is never used: an import keeps revision times without inserting in time order.
 */
export function comparePublic(a: { at: number; docId: string; rev: number }, b: { at: number; docId: string; rev: number }): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a.docId !== b.docId) return a.docId < b.docId ? -1 : 1;
  return a.rev - b.rev;
}

/** The visible rows indexed for R1 (agent rows per document) and R2 (creations per author, space and current folder). */
export interface RoutineIndex {
  agentRowsByDoc: Map<string, RoutineRow[]>;
  creationsBy: Map<string, RoutineRow[]>;
}

const creationKey = (authorName: string, spaceId: string, path: string): string => JSON.stringify([authorName, spaceId, folderOf(path)]);

/** One pass over the visible rows (look-back included). */
export function routineIndex(rows: readonly RoutineRow[]): RoutineIndex {
  const agentRowsByDoc = new Map<string, RoutineRow[]>();
  const creationsBy = new Map<string, RoutineRow[]>();
  const push = (m: Map<string, RoutineRow[]>, k: string, r: RoutineRow) => {
    const l = m.get(k);
    if (l) l.push(r);
    else m.set(k, [r]);
  };
  for (const r of rows) {
    if (r.authorKind === 'agent') push(agentRowsByDoc, r.docId, r);
    if (r.kind === 'create') push(creationsBy, creationKey(r.authorName, r.spaceId, r.path), r);
  }
  return { agentRowsByDoc, creationsBy };
}

/**
 * Routine (§6.5): only an agent's doc/note event can be routine, and only through R1–R3; any never-routine rule wins.
 * `group` = the event's own rows; `visible` = every row this call may return (look-back included), or its index.
 * "Before" = earlier in the public order (`comparePublic`) and at most 7 days before the event's earliest row.
 */
export function isRoutineDocEvent(verb: DigestVerb, group: readonly RoutineRow[], visible: readonly RoutineRow[] | RoutineIndex, facts: RoutineFacts): boolean {
  if (group.length === 0) return false;
  const first = group.reduce((a, b) => (comparePublic(b, a) < 0 ? b : a));
  // Never routine: by a person (or anything but an agent), flagged, protected path or AGENTS.md, deletion/revert/restore.
  if (first.authorKind !== 'agent') return false;
  if (group.some((r) => r.attention)) return false;
  if (facts.protectedPath || isAgentsMd(first.path)) return false;
  const index = Array.isArray(visible) ? routineIndex(visible as readonly RoutineRow[]) : (visible as RoutineIndex);
  const before = (r: RoutineRow) => comparePublic(r, first) < 0 && r.at >= first.at - WEEK_MS;
  switch (verb) {
    case 'doc.edited':
      // R1: living document — a visible agent revision of the same document in the 7 days before.
      return (index.agentRowsByDoc.get(first.docId) ?? []).some(before);
    case 'doc.created':
    case 'note.left': {
      // R2: series — the author has ≥ 2 visible creations in the same current folder in the 7 days before
      // (otherwise: a creation outside a series, never routine).
      const docs = new Set<string>();
      for (const r of index.creationsBy.get(creationKey(first.authorName, first.spaceId, first.path)) ?? []) {
        if (r.docId !== first.docId && before(r)) docs.add(r.docId);
      }
      return docs.size >= 2;
    }
    case 'doc.moved': {
      // R3: sorting — an agent's move whose visible prev_path is under unsorted/.
      const prev = [...group].sort(comparePublic).find((r) => r.kind === 'move')?.prevPath ?? null;
      return prev !== null && isUnsorted(prev);
    }
    default:
      return false;
  }
}

/** Opaque event id: a hash of the event's own visible key (verb, actor name, object ids, local day). */
export function eventId(verb: DigestVerb, actor: string, objectIds: readonly string[], date: string): string {
  return createHash('sha256')
    .update(JSON.stringify([verb, actor, [...objectIds].sort(), date]))
    .digest('base64url')
    .slice(0, 22);
}

/** Order of the eligible list: days newest first; inside a day `last_at` desc, then `id` asc. */
export function compareEvents(a: { date: string; event: DigestEvent }, b: { date: string; event: DigestEvent }): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  if (a.event.last_at !== b.event.last_at) return b.event.last_at - a.event.last_at;
  return a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0;
}

/** Cuts a string to at most `max` code points (never inside a code point). */
export function cutCodePoints(s: string, max: number): string {
  const cps = [...s];
  return cps.length <= max ? s : cps.slice(0, max).join('');
}

/** A fixed template note: at most 4 server-built arguments of at most 120 code points each (no indicator). */
export function noteOf(code: string, args: readonly string[]): { code: string; args: string[] } {
  return { code, args: args.slice(0, NOTE_ARGS_CAP).map((a) => cutCodePoints(a, NOTE_ARG_MAX)) };
}

/** Local calendar day (YYYY-MM-DD) in an IANA time zone; `invalid_input` on an unknown zone. */
export function dayFormatter(tz: string): (ms: number) => string {
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw invalidInput('tz', 'Unknown time zone: use an IANA name such as Europe/Berlin.');
  }
  return (ms) => {
    const parts = f.formatToParts(new Date(ms));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  };
}

/** The time encoded in a ULID message id (`id_at`, §9.0.2g); undefined for an id that is not a ULID. */
export function idAt(id: string): number | undefined {
  try {
    return decodeTime(id);
  } catch {
    return undefined;
  }
}

// --- Sources -------------------------------------------------------------------------------------------------------

/** Visible spaces per guarded feed query: bounds the SQL expression depth (one OR term per space). */
export const SPACE_BATCH = 100;

/**
 * Visible feed rows (documents, no messages) with `created_at` in (from, to], in public order (time, document id,
 * revision). The time bounds are part of the guarded query itself (the permission filter of `feed`, `readableDocsFilter`,
 * in the same SQL), so whether and how a query runs never depends on rows the caller cannot read; the visible spaces are
 * queried in batches of SPACE_BATCH so the expression depth stays bounded however many spaces the caller can read.
 * Then, as `feed` does, `filterDocs` on the current location and `filterRevisions` on earlier ones.
 */
function feedWindow(ctx: AccessContext, from: number, to: number, spaceIds: readonly string[]): FeedRow[] {
  const out: FeedRow[] = [];
  for (let i = 0; i < spaceIds.length; i += SPACE_BATCH) {
    const part = spaceIds.slice(i, i + SPACE_BATCH);
    const access = readableDocsFilter(ctx, part);
    const filter: SqlFilter = { sql: `(${access.sql}) AND r.created_at > ? AND r.created_at <= ?`, params: [...access.params, from, to] };
    let after: number | undefined;
    for (;;) {
      const rows = feedRows(ctx.core.db, { filter, spaceIds: part, ...(after !== undefined ? { afterSeq: after } : {}), order: 'asc', excludeMessages: true, limit: FEED_BATCH });
      const keep = new Set(
        filterDocs(
          ctx,
          rows.map((r) => ({ space_id: r.doc_space_id, path_key: r.doc_path_key, doc_id: r.doc_id, seq: r.seq })),
        ).map((r) => r.seq),
      );
      out.push(...(filterRevisions(ctx, rows.filter((r) => keep.has(r.seq))) as FeedRow[]));
      if (rows.length < FEED_BATCH) break;
      after = rows[rows.length - 1]!.seq;
    }
  }
  return out.sort((a, b) => comparePublic({ at: a.created_at, docId: a.doc_id, rev: a.rev }, { at: b.created_at, docId: b.doc_id, rev: b.rev }));
}

const ID_BATCH = 500;

/**
 * Proposals made or decided in (since, until] that the caller can see now. Candidates are narrowed by time and by the
 * spaces `visibleProposals` lists (`candidateSpaceIds`), then every one goes through the exact per-row check of
 * `visibleProposals`/`proposal_get` (`requireProposal`); there is no scan cap, so denied rows never end the walk.
 */
function windowProposals(ctx: AccessContext, since: number, until: number): ProposalAccess[] {
  const spaceIds = candidateSpaceIds(ctx);
  const out: ProposalAccess[] = [];
  for (let i = 0; i < spaceIds.length; i += ID_BATCH) {
    const part = spaceIds.slice(i, i + ID_BATCH);
    const ids = ctx.core.db
      .prepare(
        `SELECT id FROM proposals WHERE space_id IN (${part.map(() => '?').join(', ')})
           AND ((created_at > ? AND created_at <= ?) OR (decided_at > ? AND decided_at <= ?)) ORDER BY rowid DESC`,
      )
      .all(...part, since, until, since, until) as { id: string }[];
    for (const { id } of ids) {
      try {
        out.push(requireProposal(ctx, id, 'read'));
      } catch (e) {
        if (e instanceof OpError && e.code === 'not_found') continue;
        throw e;
      }
    }
  }
  return out;
}

type MailRow = MessageListRow & { id_at: number };

/**
 * Visible messages with `id_at` in (since, until] in the given inbox spaces (already without message-only spaces,
 * §9.0.2g). Interim for W3's windowed `messagesIn` (W3 owns inbox.ts): candidates are narrowed by space and by the
 * time prefix of the ULID id (case-insensitive, as `decodeTime` reads it), then each row goes through the private
 * `visible()` predicate of the inbox (`visibleMessages`), and `id_at` is decoded and checked exactly.
 */
function mailIn(ctx: AccessContext, since: number, until: number, spaceIds: readonly string[]): MailRow[] {
  const lo = encodeTime(since + 1, 10);
  const hi = encodeTime(until + 1, 10);
  const out: MailRow[] = [];
  for (const spaceId of spaceIds) {
    const ids = (
      ctx.core.db
        .prepare(
          `SELECT m.doc_id AS id FROM handoff_messages m JOIN documents d ON d.id = m.doc_id
           WHERE m.tenant_id = ? AND d.space_id = ? AND d.deleted_at IS NULL AND length(m.doc_id) = 26
             AND upper(substr(m.doc_id, 1, 10)) >= ? AND upper(substr(m.doc_id, 1, 10)) < ?`,
        )
        .all(ctx.core.tenantId, spaceId, lo, hi) as { id: string }[]
    ).map((r) => r.id);
    for (const m of visibleMessages(ctx, ids).values()) {
      if (m.space_id !== spaceId) continue;
      const at = idAt(m.doc_id);
      if (at === undefined || at <= since || at > until) continue;
      out.push({ ...m, id_at: at });
    }
  }
  return out;
}

/**
 * Today's waiting list, per item (S1 and S2, §6.1), for `waiting_item`. Interim for W2's `today` eligibility
 * (src/core/today.ts): S1 = an unresolved message to the caller (only rows of eligible mail reach this), S2 = an open
 * proposal by someone else that the caller administers, target space not archived and target document live.
 */
const isWaitingMessage = (ctx: AccessContext, m: MessageListRow): boolean =>
  m.recipient_id === ctx.principal.id && !(m.resolution !== null && m.resolved_rev !== null && m.resolved_rev >= m.content_rev);

function isWaitingProposal(ctx: AccessContext, a: ProposalAccess): boolean {
  const p = a.proposal;
  if (p.status !== 'open' || p.author_id === ctx.principal.id || !atLeast(a.role, 'admin')) return false;
  if (a.space.archived_at !== null) return false;
  return p.doc_id === null || (a.doc !== undefined && a.doc.deleted_at === null);
}

/** The label of a proposal object: the last segment of its public path (`proposalOut.path`; it has no title). */
export const proposalLabel = (path: string): string => path.split('/').filter((s) => s !== '').pop() ?? path;

// --- digest --------------------------------------------------------------------------------------------------------

interface Entry {
  date: string;
  event: DigestEvent;
  mail: boolean;
}

const badCursor = () => invalidInput('cursor', 'Cursor is invalid.');

export function digest(ctx: AccessContext, input: DigestInput): DigestOut {
  const kinds = new Set<DigestKind>(input.kinds && input.kinds.length > 0 ? input.kinds : DIGEST_KINDS);
  const params = {
    s: input.since ?? null,
    u: input.until ?? null,
    a: input.author ?? null,
    sp: input.space ?? null,
    k: [...kinds].sort(),
    pa: input.perActor ? 1 : 0,
    n: input.notableOnly ? 1 : 0,
    tz: input.tz,
  };
  // The window is resolved once, on the first page, and carried in the cursor (a default `until` = now would
  // otherwise move between pages); each page then re-runs authorization over that fixed window.
  let until: number;
  let cursorParts: [string, string] | undefined;
  if (input.cursor !== undefined) {
    const parts = input.cursor.split('.');
    if (parts.length !== 2) throw badCursor();
    cursorParts = [parts[0]!, parts[1]!];
    until = openCursor(ctx, 'digest.window', cursorParts[0], params);
  } else {
    until = input.until ?? ctx.core.now();
  }
  const since = input.since ?? until - WEEK_MS;
  if (since >= until) throw invalidInput('since', 'since must be before until.');
  if (until - since > MAX_WINDOW_MS) throw invalidInput('since', 'The window until − since is at most 31 days.');
  const windowParams = { ...params, rs: since, ru: until };
  const offset = cursorParts ? openCursor(ctx, 'digest', cursorParts[1], windowParams) : 0;
  const dayOf = dayFormatter(input.tz);
  const withTotals = input.author !== undefined;
  const emptyTotals: DigestTotals = { by_space: [], by_space_more: 0, sent: 0, received: 0 };

  // A space filter that is unknown or invisible ≡ a missing slug: nothing.
  const visible = visibleSpaces(ctx);
  const visibleIds = new Set(visible.map((v) => v.space.id));
  const only = input.space !== undefined ? new Set(visibleSpaceIdsBySlug(ctx, [input.space])) : undefined;
  if (only !== undefined && only.size === 0) return { days: [], ...(withTotals ? { totals: emptyTotals } : {}) };
  const eligibleSpace = (id: string): boolean => visibleIds.has(id) && (only === undefined || only.has(id));

  const slugOf = (spaceId: string) => ctx.snapshot.spaceById.get(spaceId)?.slug ?? '';
  const externalNames = new Set(sendableRecipients(ctx).filter((r) => r.external).map((r) => r.name));
  const actorOut = (name: string, kind: Kind | undefined, trust: Trust | undefined, externalRow: boolean): DigestActor => ({
    name,
    ...(kind !== undefined ? { kind } : {}),
    ...(trust !== undefined ? { trust } : {}),
    ...(externalRow || externalNames.has(name) ? { external: true as const } : {}),
  });
  const entries: Entry[] = [];

  // Documents and notes (only when asked for).
  if (kinds.has('docs') || kinds.has('notes')) {
    const rows = feedWindow(
      ctx,
      since - WEEK_MS,
      until,
      visible.map((v) => v.space.id).filter(eligibleSpace),
    );
    const routineRows: RoutineRow[] = rows.map((r) => ({
      docId: r.doc_id,
      rev: r.rev,
      kind: r.kind,
      authorName: r.author_name,
      authorKind: r.author_kind,
      at: r.created_at,
      spaceId: r.doc_space_id,
      path: r.doc_path,
      prevPath: r.prev_path,
      attention: r.attention === 1,
    }));
    const index = routineIndex(routineRows);
    const groups = new Map<string, { verb: DigestVerb; date: string; rows: FeedRow[]; routine: RoutineRow[] }>();
    rows.forEach((r, i) => {
      if (r.created_at <= since) return;
      const verb = verbOf(r.kind, r.doc_path);
      if (!kinds.has(verb === 'note.left' ? 'notes' : 'docs')) return;
      const date = dayOf(r.created_at);
      const key = JSON.stringify([verb, r.author_name, r.doc_id, date]);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { verb, date, rows: [], routine: [] }));
      g.rows.push(r);
      g.routine.push(routineRows[i]!);
    });
    const protectedBySpace = new Map<string, Set<string>>();
    const protectedKeys = (spaceId: string): Set<string> => {
      let s = protectedBySpace.get(spaceId);
      if (!s) {
        const space = ctx.snapshot.spaceById.get(spaceId);
        s = new Set(space ? visibleProtectedPaths(ctx, space).map(pathKey) : []);
        protectedBySpace.set(spaceId, s);
      }
      return s;
    };
    for (const g of groups.values()) {
      // Rows are in public order: the first is the earliest, the last the latest.
      const first = g.rows[0]!;
      const last = g.rows[g.rows.length - 1]!;
      const flagged = g.rows.some((r) => r.attention === 1);
      const protectedPath = protectedKeys(first.doc_space_id).has(pathKey(first.doc_path));
      const fromPath = g.verb === 'doc.moved' ? g.rows.find((r) => r.kind === 'move' && r.prev_path)?.prev_path : undefined;
      const restored = g.verb === 'doc.reverted' && g.rows.some((r) => r.kind === 'restore');
      const space = slugOf(first.doc_space_id);
      const event: DigestEvent = {
        id: eventId(g.verb, first.author_name, [first.doc_id], g.date),
        actor: actorOut(last.author_name, last.author_kind, last.author_trust, false),
        verb: g.verb,
        objects: [{ kind: 'doc', id: first.doc_id, title: first.doc_title, space, path: first.doc_path }],
        objects_more: 0,
        space,
        count: g.rows.length,
        first_at: first.created_at,
        last_at: last.created_at,
        routine: isRoutineDocEvent(g.verb, g.routine, index, { protectedPath }),
        flagged,
        ...(fromPath ? { from_path: fromPath } : {}),
        ...(restored ? { note: noteOf('doc.restored', []) } : {}),
      };
      entries.push({ date: g.date, event, mail: false });
    }
  }

  // Proposals (only when asked for): made at created_at, decided at decided_at; never routine. Every field comes from
  // `proposalOut`; the target's *current* space must be one the caller can see (an addressed read, such as a
  // message-only member's own folder, is not a discovery right, §9.0.2g) and must pass the space filter.
  if (kinds.has('proposals')) {
    for (const a of windowProposals(ctx, since, until)) {
      if (!eligibleSpace(a.space.id)) continue;
      const out = proposalOut(a);
      const object: DigestObject = { kind: 'proposal', id: out.id, title: proposalLabel(out.path), space: out.space, path: out.path };
      const waiting = isWaitingProposal(ctx, a);
      const add = (verb: DigestVerb, at: number, actor: DigestActor, note?: DigestEvent['note']) => {
        if (at <= since || at > until) return;
        const date = dayOf(at);
        entries.push({
          date,
          mail: false,
          event: {
            id: eventId(verb, actor.name, [out.id], date),
            actor,
            verb,
            objects: [object],
            objects_more: 0,
            space: out.space,
            count: 1,
            first_at: at,
            last_at: at,
            routine: false,
            flagged: false,
            ...(note ? { note } : {}),
            ...(waiting ? { waiting_item: out.id } : {}),
          },
        });
      };
      add('proposal.made', Date.parse(out.created_at), actorOut(out.author.name, out.author.kind, out.author.trust, false));
      if (out.status !== 'open' && out.decided_at !== undefined && out.decided_by !== undefined) {
        add(
          'proposal.decided',
          Date.parse(out.decided_at),
          actorOut(out.decided_by.name, out.decided_by.kind, out.decided_by.trust, false),
          noteOf(`proposal.${out.status}`, []),
        );
      }
    }
  }

  // Mail (only when asked for): one event per sender, thread and local day of id_at; never routine, no kind/trust.
  const mailSpaces = visible.filter((v) => isInboxSpace(v.space) && !isMessageOnly(ctx, v.space) && eligibleSpace(v.space.id)).map((v) => v.space.id);
  const mail = kinds.has('mail') ? mailIn(ctx, since, until, mailSpaces) : [];
  {
    // One pass: groups by sender/thread/day, and per thread/recipient/day the count and latest id_at.
    const groups = new Map<string, { date: string; rows: MailRow[] }>();
    const toward = new Map<string, { n: number; last: number }>();
    for (const m of mail) {
      const date = dayOf(m.id_at);
      const key = JSON.stringify([m.sender_name, m.thread_id, date]);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { date, rows: [] }));
      g.rows.push(m);
      const tk = JSON.stringify([m.thread_id, m.recipient_name, date]);
      const t = toward.get(tk);
      if (t) {
        t.n++;
        if (m.id_at > t.last) t.last = m.id_at;
      } else toward.set(tk, { n: 1, last: m.id_at });
    }
    for (const g of groups.values()) {
      const rows = g.rows.sort((a, b) => b.id_at - a.id_at || (a.doc_id < b.doc_id ? -1 : a.doc_id > b.doc_id ? 1 : 0));
      const newest = rows[0]!;
      const oldest = rows[rows.length - 1]!;
      const sender = newest.sender_name;
      const received = toward.get(JSON.stringify([newest.thread_id, sender, g.date]));
      const until_ = Math.max(newest.id_at, received?.last ?? newest.id_at);
      const waitingHit = rows.find((m) => isWaitingMessage(ctx, m));
      const event: DigestEvent = {
        id: eventId(
          'mail.thread',
          sender,
          rows.map((m) => m.doc_id),
          g.date,
        ),
        actor: actorOut(sender, undefined, undefined, rows.some((m) => m.sender_external === 1)),
        verb: 'mail.thread',
        objects: rows.slice(0, OBJECTS_CAP).map((m) => ({ kind: 'message' as const, id: m.doc_id, title: m.title, space: m.space_slug })),
        objects_more: Math.max(0, rows.length - OBJECTS_CAP),
        space: newest.space_slug,
        count: rows.length,
        first_at: oldest.id_at,
        last_at: newest.id_at,
        routine: false,
        flagged: false,
        note: noteOf('mail.thread', [String(rows.length), String(received?.n ?? 0), String(until_)]),
        ...(waitingHit ? { waiting_item: waitingHit.doc_id } : {}),
      };
      entries.push({ date: g.date, event, mail: true });
    }
  }

  // Filters (actor name), then totals, then notable_only / per_actor; all over the eligible set.
  let eligible = input.author !== undefined ? entries.filter((e) => e.event.actor.name === input.author) : entries;
  let totals: DigestTotals | undefined;
  if (withTotals) {
    const edits = new Map<string, number>();
    for (const e of eligible) {
      if (e.mail || e.event.verb.startsWith('proposal.')) continue;
      edits.set(e.event.space, (edits.get(e.event.space) ?? 0) + e.event.count);
    }
    const bySpace = [...edits.entries()]
      .map(([space, n]) => ({ space, edits: n }))
      .sort((a, b) => b.edits - a.edits || (a.space < b.space ? -1 : a.space > b.space ? 1 : 0));
    let sent = 0;
    let received = 0;
    for (const m of mail) {
      if (m.sender_name === input.author) sent++;
      if (m.recipient_name === input.author) received++;
    }
    totals = {
      by_space: bySpace.slice(0, BY_SPACE_CAP),
      by_space_more: Math.max(0, bySpace.length - BY_SPACE_CAP),
      sent,
      received,
    };
  }
  if (input.notableOnly || input.perActor) eligible = eligible.filter((e) => !e.event.routine);
  eligible.sort(compareEvents);
  if (input.perActor) {
    // One row per actor: its newest notable doc, note or proposal event (mail never makes a row).
    const seen = new Set<string>();
    eligible = eligible
      .filter((e) => !e.mail)
      .sort((a, b) => b.event.last_at - a.event.last_at || (a.event.id < b.event.id ? -1 : 1))
      .filter((e) => (seen.has(e.event.actor.name) ? false : (seen.add(e.event.actor.name), true)))
      .sort(compareEvents);
  }

  // The page: at most `limit` events and PAGE_BYTES of JSON; it ends at the last whole event that fits.
  const days: DigestDay[] = [];
  const cursorWidth = sealCursor(ctx, 'digest.window', until, params).length + 1 + sealCursor(ctx, 'digest', 0, windowParams).length;
  let bytes = ENVELOPE_BYTES + Buffer.byteLength(JSON.stringify({ days: [], ...(totals ? { totals } : {}), next_cursor: 'x'.repeat(cursorWidth) }), 'utf8');
  let i = offset;
  let taken = 0;
  for (; i < eligible.length && taken < input.limit; i++) {
    const e = eligible[i]!;
    const lastDay = days[days.length - 1];
    const newDay = !lastDay || lastDay.date !== e.date;
    const cost = Buffer.byteLength(JSON.stringify(e.event), 'utf8') + 1 + (newDay ? Buffer.byteLength(JSON.stringify({ date: e.date, events: [] }), 'utf8') + 1 : 0);
    if (bytes + cost > (input.pageBytes ?? PAGE_BYTES) && taken > 0) break;
    bytes += cost;
    taken++;
    if (newDay) days.push({ date: e.date, events: [e.event] });
    else lastDay.events.push(e.event);
  }
  return {
    days,
    ...(totals ? { totals } : {}),
    ...(i < eligible.length ? { next_cursor: `${sealCursor(ctx, 'digest.window', until, params)}.${sealCursor(ctx, 'digest', i, windowParams)}` } : {}),
  };
}
