// digest (contract 1.22; spec §6.5, §6.6, §9.3.4): what happened, grouped into structured events the client words as
// sentences, with routine events marked. People only (the op is `requires: 'human'`).
//
// Every field comes from a public projection of a row the caller can read now (§9.0.2b), and everything is filtered
// before it is grouped, counted, marked routine or paged (§9.0.2c):
// - documents and notes: `feed(ctx, …, excludeMessages)` rows, projected like `activity` (current doc id, title, space
//   and path; `prev_path` only where `filterRevisions` kept it; the raw `space_id` of a blanked row is never read);
//   actor kind/trust from that row's author projection (`revInfo.author`);
// - proposals: `visibleProposals` consumed to exhaustion, fields from `proposalOut` (author / decided_by);
// - mail: visible envelopes in the caller's inbox spaces minus message-only spaces (§9.0.2g), only the `read.handoff`
//   fields (from, to, thread_id, external_from) plus the title and `id_at` (the ULID time of the message id), which
//   dates, windows and groups every mail event. Mail actors carry no kind or trust, mail is never routine, and there is
//   no resolver, resolution time or `mail.closed` event.
// There are no reads of any kind here (no `reads` kind; read marks and visits are never consulted).
import { createHash } from 'node:crypto';
import { decodeTime } from 'ulid';
import type { RevisionKind } from '../store/revisions.js';
import type { Kind, Trust } from '../store/types.js';
import { openCursor, sealCursor } from './cursor.js';
import { invalidInput } from './errors.js';
import {
  atLeast,
  candidateSpaceIds,
  feed,
  isMessageOnly,
  visibleProposals,
  visibleProtectedPaths,
  visibleSpaceIdsBySlug,
  type AccessContext,
  type FeedRow,
  type ProposalAccess,
} from './guard.js';
import { boxMessages, type MessageListRow } from './inbox.js';
import { sendableRecipients } from './messages.js';
import { pathKey } from './paths.js';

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
  /** Order of the visible rows (internal only; never output). */
  seq: number;
  docId: string;
  kind: RevisionKind;
  authorName: string;
  authorKind: Kind;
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
 * Routine (§6.5): only an agent's doc/note event can be routine, and only through R1–R3; any never-routine rule wins.
 * `group` = the event's own rows (oldest first); `visible` = every row this call may return (look-back included).
 */
export function isRoutineDocEvent(verb: DigestVerb, group: readonly RoutineRow[], visible: readonly RoutineRow[], facts: RoutineFacts): boolean {
  const first = group[0];
  if (!first) return false;
  // Never routine: by a person (or anything but an agent), flagged, protected path or AGENTS.md, deletion/revert/restore.
  if (first.authorKind !== 'agent') return false;
  if (group.some((r) => r.attention)) return false;
  if (facts.protectedPath || isAgentsMd(first.path)) return false;
  const before = (r: RoutineRow) => r.seq < first.seq && r.at >= first.at - WEEK_MS;
  switch (verb) {
    case 'doc.edited':
      // R1: living document — a visible agent revision of the same document in the 7 days before.
      return visible.some((r) => r.docId === first.docId && r.authorKind === 'agent' && before(r));
    case 'doc.created':
    case 'note.left': {
      // R2: series — the author has ≥ 2 visible creations in the same current folder in the 7 days before
      // (otherwise: a creation outside a series, never routine).
      const folder = folderOf(first.path);
      const docs = new Set<string>();
      for (const r of visible) {
        if (r.kind === 'create' && r.authorName === first.authorName && r.docId !== first.docId && r.spaceId === first.spaceId && folderOf(r.path) === folder && before(r)) {
          docs.add(r.docId);
        }
      }
      return docs.size >= 2;
    }
    case 'doc.moved': {
      // R3: sorting — an agent's move whose visible prev_path is under unsorted/.
      const prev = group.find((r) => r.kind === 'move')?.prevPath ?? null;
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

/**
 * Visible feed rows (documents, no messages) with `created_at` in (from, to], oldest first. The scan starts at the
 * lowest revision position written in the window (an internal bound, never output), so revisions imported with older
 * times further up the log cannot end it early; rows outside the window are then dropped by time.
 */
function feedWindow(ctx: AccessContext, from: number, to: number, spaceIds: readonly string[] | undefined): FeedRow[] {
  const low = (ctx.core.db.prepare('SELECT MIN(seq) AS s FROM revisions WHERE created_at > ?').get(from) as { s: number | null }).s;
  if (low === null) return [];
  const out: FeedRow[] = [];
  let after = low - 1;
  for (;;) {
    const rows = feed(ctx, { afterSeq: after, order: 'asc', spaceIds, excludeMessages: true, limit: FEED_BATCH });
    if (rows.length === 0) return out;
    for (const r of rows) if (r.created_at > from && r.created_at <= to) out.push(r);
    after = rows[rows.length - 1]!.seq;
  }
}

/** Every proposal visible to the caller (`visibleProposals` consumed to exhaustion; no scan position is used). */
function allProposals(ctx: AccessContext, spaceIds: readonly string[]): ProposalAccess[] {
  const out: ProposalAccess[] = [];
  let before: number | undefined;
  for (;;) {
    const page = visibleProposals(ctx, { spaceIds, beforeOrd: before, limit: Number.MAX_SAFE_INTEGER });
    out.push(...page.items);
    if (page.nextOrd === undefined) return out;
    before = page.nextOrd;
  }
}

/**
 * Visible messages in the caller's inbox spaces, message-only spaces removed first (§9.0.2g).
 * Interim for W3's `messagesIn(ctx, {since, until})` in inbox.ts (W3 owns that file): the same private `visible()`
 * predicate through `boxMessages(ctx, 'all', true)`, then the window by `id_at`.
 */
function mailIn(ctx: AccessContext, since: number, until: number, spaceIds: readonly string[] | undefined): (MessageListRow & { id_at: number })[] {
  const only = spaceIds ? new Set(spaceIds) : undefined;
  const out: (MessageListRow & { id_at: number })[] = [];
  for (const m of boxMessages(ctx, 'all', true)) {
    const space = ctx.snapshot.spaceById.get(m.space_id);
    if (!space || isMessageOnly(ctx, space)) continue;
    if (only && !only.has(m.space_id)) continue;
    const at = idAt(m.doc_id);
    if (at === undefined || at <= since || at > until) continue;
    out.push({ ...m, id_at: at });
  }
  return out;
}

/**
 * Ids of the items now in the caller's eligible waiting list (Today S1 and S2, §6.1), for `waiting_item`.
 * Interim for W2's `today` eligibility (src/core/today.ts): S1 = unresolved messages to the caller outside
 * message-only spaces (`boxMessages(ctx, 'in', false)`); S2 = open proposals by others the caller administers,
 * target space not archived and target document live.
 */
function waitingIds(ctx: AccessContext, proposals: readonly ProposalAccess[]): Set<string> {
  const out = new Set<string>();
  for (const m of boxMessages(ctx, 'in', false)) {
    const space = ctx.snapshot.spaceById.get(m.space_id);
    if (space && !isMessageOnly(ctx, space)) out.add(m.doc_id);
  }
  for (const a of proposals) {
    const p = a.proposal;
    if (p.status !== 'open' || p.author_id === ctx.principal.id || !atLeast(a.role, 'admin')) continue;
    if (a.space.archived_at !== null) continue;
    if (p.doc_id !== null && (!a.doc || a.doc.deleted_at !== null)) continue;
    out.add(p.id);
  }
  return out;
}

// --- digest --------------------------------------------------------------------------------------------------------

interface Entry {
  date: string;
  event: DigestEvent;
  mail: boolean;
}

export function digest(ctx: AccessContext, input: DigestInput): DigestOut {
  const now = ctx.core.now();
  const until = input.until ?? now;
  const since = input.since ?? until - WEEK_MS;
  if (since >= until) throw invalidInput('since', 'since must be before until.');
  if (until - since > MAX_WINDOW_MS) throw invalidInput('since', 'The window until − since is at most 31 days.');
  const dayOf = dayFormatter(input.tz);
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
  const offset = input.cursor !== undefined ? openCursor(ctx, 'digest', input.cursor, params) : 0;
  const withTotals = input.author !== undefined;
  const emptyTotals: DigestTotals = { by_space: [], by_space_more: 0, sent: 0, received: 0 };

  // A space filter that is unknown or invisible ≡ a missing slug: nothing.
  const spaceIds = input.space !== undefined ? visibleSpaceIdsBySlug(ctx, [input.space]) : undefined;
  if (spaceIds !== undefined && spaceIds.length === 0) return { days: [], ...(withTotals ? { totals: emptyTotals } : {}) };

  const slugOf = (spaceId: string) => ctx.snapshot.spaceById.get(spaceId)?.slug ?? '';
  const externalNames = new Set(sendableRecipients(ctx).filter((r) => r.external).map((r) => r.name));
  const actorOut = (name: string, kind: Kind | undefined, trust: Trust | undefined, externalRow: boolean): DigestActor => ({
    name,
    ...(kind !== undefined ? { kind } : {}),
    ...(trust !== undefined ? { trust } : {}),
    ...(externalRow || externalNames.has(name) ? { external: true as const } : {}),
  });
  const proposals = allProposals(ctx, candidateSpaceIds(ctx));
  const waiting = waitingIds(ctx, proposals);
  const entries: Entry[] = [];

  // Documents and notes.
  if (kinds.has('docs') || kinds.has('notes')) {
    const rows = feedWindow(ctx, since - WEEK_MS, until, spaceIds);
    const routineRows: RoutineRow[] = rows.map((r) => ({
      seq: r.seq,
      docId: r.doc_id,
      kind: r.kind,
      authorName: r.author_name,
      authorKind: r.author_kind,
      at: r.created_at,
      spaceId: r.doc_space_id,
      path: r.doc_path,
      prevPath: r.prev_path,
      attention: r.attention === 1,
    }));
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
        routine: isRoutineDocEvent(g.verb, g.routine, routineRows, { protectedPath }),
        flagged,
        ...(fromPath ? { from_path: fromPath } : {}),
        ...(restored ? { note: noteOf('doc.restored', []) } : {}),
      };
      entries.push({ date: g.date, event, mail: false });
    }
  }

  // Proposals: made at created_at, decided at decided_at; never routine.
  if (kinds.has('proposals')) {
    const only = spaceIds ? new Set(spaceIds) : undefined;
    for (const a of proposals) {
      if (only && !only.has(a.space.id)) continue;
      const p = a.proposal;
      const object: DigestObject = { kind: 'proposal', id: p.id, title: a.doc?.title ?? a.path.split('/').pop() ?? a.path, space: a.space.slug, path: a.path };
      const add = (verb: DigestVerb, at: number, actor: DigestActor, note?: DigestEvent['note']) => {
        if (at <= since || at > until) return;
        const date = dayOf(at);
        entries.push({
          date,
          mail: false,
          event: {
            id: eventId(verb, actor.name, [p.id], date),
            actor,
            verb,
            objects: [object],
            objects_more: 0,
            space: a.space.slug,
            count: 1,
            first_at: at,
            last_at: at,
            routine: false,
            flagged: false,
            ...(note ? { note } : {}),
            ...(waiting.has(p.id) ? { waiting_item: p.id } : {}),
          },
        });
      };
      add('proposal.made', p.created_at, actorOut(p.author_name, p.author_kind, p.author_trust, false));
      if (p.status !== 'open' && p.decided_at !== null && p.decider_name !== null) {
        add(
          'proposal.decided',
          p.decided_at,
          actorOut(p.decider_name, p.decider_kind ?? undefined, p.decider_trust ?? undefined, false),
          noteOf(`proposal.${p.status}`, []),
        );
      }
    }
  }

  // Mail: one event per sender, thread and local day of id_at; never routine, no kind/trust.
  const mail = kinds.has('mail') ? mailIn(ctx, since, until, spaceIds) : [];
  {
    const groups = new Map<string, { date: string; rows: (MessageListRow & { id_at: number })[] }>();
    for (const m of mail) {
      const date = dayOf(m.id_at);
      const key = JSON.stringify([m.sender_name, m.thread_id, date]);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { date, rows: [] }));
      g.rows.push(m);
    }
    for (const g of groups.values()) {
      const rows = [...g.rows].sort((a, b) => b.id_at - a.id_at || (a.doc_id < b.doc_id ? -1 : a.doc_id > b.doc_id ? 1 : 0));
      const newest = rows[0]!;
      const sender = newest.sender_name;
      const received = mail.filter((m) => m.thread_id === newest.thread_id && m.recipient_name === sender && dayOf(m.id_at) === g.date);
      const until_ = Math.max(...rows.map((m) => m.id_at), ...received.map((m) => m.id_at));
      const waitingHit = rows.find((m) => waiting.has(m.doc_id));
      const event: DigestEvent = {
        id: eventId('mail.thread', sender, rows.map((m) => m.doc_id), g.date),
        actor: actorOut(sender, undefined, undefined, rows.some((m) => m.sender_external === 1)),
        verb: 'mail.thread',
        objects: rows.slice(0, OBJECTS_CAP).map((m) => ({ kind: 'message' as const, id: m.doc_id, title: m.title, space: m.space_slug })),
        objects_more: Math.max(0, rows.length - OBJECTS_CAP),
        space: newest.space_slug,
        count: rows.length,
        first_at: Math.min(...rows.map((m) => m.id_at)),
        last_at: newest.id_at,
        routine: false,
        flagged: false,
        note: noteOf('mail.thread', [String(rows.length), String(received.length), String(until_)]),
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
    totals = {
      by_space: bySpace.slice(0, BY_SPACE_CAP),
      by_space_more: Math.max(0, bySpace.length - BY_SPACE_CAP),
      sent: mail.filter((m) => m.sender_name === input.author).length,
      received: mail.filter((m) => m.recipient_name === input.author).length,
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
  let bytes = ENVELOPE_BYTES + Buffer.byteLength(JSON.stringify({ days: [], ...(totals ? { totals } : {}), next_cursor: 'x'.repeat(96) }), 'utf8');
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
    ...(i < eligible.length ? { next_cursor: sealCursor(ctx, 'digest', i, params) } : {}),
  };
}
