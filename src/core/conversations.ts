// conversations and conversation_get (contract 1.22, spec §9.3.5–9.3.6): the thread index and one thread with bodies.
// Both are human-only UI reads. Mail comes only from inbox spaces in the caller's visibleSpaces (message-only spaces —
// Guest, external — are skipped before anything is counted or paged, §9.0.2g), each row through the private `visible()`
// of inbox.ts (live document, inbox space, role per row) and then the one exact-id live-read check `liveReadable` —
// a refused row is removed before anything is matched, grouped, counted, ranked, paged or linked. Each call runs in
// one read transaction (one consistent view for that check and the body reader). Every thread field is built from the caller's eligible rows
// only and per message only what `read` returns for that row (read.handoff fields, the document's title and
// updated_at) plus `id_at`, the time decoded from the message id — the one creation clock of these views. No resolver,
// no resolution time. Links (`related`, `related_docs`) are stored ids resolved for this reader (core/related.ts).
import { decodeTime } from 'ulid';
import { readTextBlob } from './blobs.js';
import { sliceUtf8 } from './content.js';
import { openCursor, sealCursor } from './cursor.js';
import { iso } from './docview.js';
import { notFound, OpError } from './errors.js';
import { isMessageOnly, requireDoc, type AccessContext } from './guard.js';
import { isResolved, isWaiting, liveReadable, messagesIn, statusOf, threadsFor, visibleMessage, type MessageListRow, type MessageStatus } from './inbox.js';
import { getMessageMeta } from '../store/messagemeta.js';
import { linksFrom } from '../store/itemlinks.js';
import { resolveRelated } from './related.js';

/** Bounds (§9.0.2f). */
export const SNIPPET_CP = 300;
export const RELATED_MAX = 3;
export const CONVERSATIONS_PAGE_BYTES = 256 * 1024;
export const THREAD_PAGE_BYTES = 512 * 1024;
export const BODY_MAX_BYTES = 64 * 1024;
export const PARTICIPANTS_MAX = 10;
export const RELATED_PARTICIPANTS_MAX = 2;
/** Body prefix read for a snippet: a heading line (a title is ≤ 1,500 bytes) and 300 code points (≤ 1,200 bytes). */
export const SNIPPET_READ_BYTES = 8 * 1024;
/**
 * Bytes the REST adapter adds around a result: `{"ok":true,"result":` + `}`. The people-only UI ops carry no legacy
 * `handoff` hint (`OpDef.peopleOnlyUi`), so this is the whole envelope; the page budgets bound the finished HTTP body.
 */
export const REST_ENVELOPE_BYTES = Buffer.byteLength('{"ok":true,"result":}', 'utf8');

/** The time encoded in a message id (ULID): send time here, import time after import(as-new), the original after restore. */
export function idAt(id: string): number {
  try {
    return decodeTime(id);
  } catch {
    return 0;
  }
}

/** `updated_at` of the message documents (the `read` projection's doc.updated_at), by id. */
function updatedAtOf(ctx: AccessContext, rows: readonly MessageListRow[]): Map<string, number> {
  const out = new Map<string, number>();
  const ids = [...new Set(rows.map((r) => r.doc_id))];
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const found = ctx.core.db.prepare(`SELECT id, updated_at FROM documents WHERE id IN (${part.map(() => '?').join(', ')})`).all(...part) as {
      id: string;
      updated_at: number;
    }[];
    for (const r of found) out.set(r.id, r.updated_at);
  }
  return out;
}

/** The newest `updated_at` of these rows (0 for none): a loop, never `Math.max(...rows)` (argument-count limit). */
export function newestUpdate(rows: readonly MessageListRow[], updated: Map<string, number>): number {
  let max = 0;
  for (const r of rows) {
    const t = updated.get(r.doc_id) ?? 0;
    if (t > max) max = t;
  }
  return max;
}

/** Names in order of first appearance (sender, then recipient of each row, oldest first). */
function participantsOf(rows: readonly MessageListRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) for (const n of [r.sender_name, r.recipient_name]) if (!out.includes(n)) out.push(n);
  return out;
}

/** At most `max` code points, never splitting one (the ellipsis counts towards the limit). */
export function cutCodePoints(text: string, max: number): string {
  const cps = [...text];
  return cps.length <= max ? text : `${cps.slice(0, max - 1).join('')}…`;
}

/** Start of a message body as one line, heading skipped, ≤ 300 code points. */
export function snippet300(text: string | undefined): string {
  if (text === undefined) return '';
  const body = text.replace(/^\uFEFF?#[^\n]*\n/, '');
  return cutCodePoints(body.replace(/\s+/g, ' ').trim(), SNIPPET_CP);
}

export type ThreadState = 'waiting' | 'open' | 'closed';

interface ThreadCore {
  thread_id: string;
  rows: MessageListRow[];
  title: string;
  space: string;
  participants: string[];
  count: number;
  last_at: number;
  last_from: string;
  state: ThreadState;
  waiting_on?: string;
  waiting_since?: number;
}

/**
 * Thread fields from the eligible rows only (oldest first): title = the subject of the oldest visible message (by id_at,
 * then id; never a hidden root's); state from the visible rows' status (closed when none is open; waiting when the newest
 * open one is not received at its current content, open when it is); waiting_on = recipient of the newest open visible
 * message, from its envelope only.
 */
export function threadCore(thread_id: string, rows: MessageListRow[], updated: Map<string, number>): ThreadCore {
  const first = rows[0]!;
  const newest = rows[rows.length - 1]!;
  const open = rows.filter((r) => !isResolved(statusOf(r)));
  const newestOpen = open[open.length - 1];
  const state: ThreadState = !newestOpen ? 'closed' : isWaiting(statusOf(newestOpen)) ? 'waiting' : 'open';
  return {
    thread_id,
    rows,
    title: first.title,
    space: first.space_slug,
    participants: participantsOf(rows),
    count: rows.length,
    last_at: newestUpdate(rows, updated),
    last_from: newest.sender_name,
    state,
    ...(newestOpen ? { waiting_on: newestOpen.recipient_name, waiting_since: updated.get(newestOpen.doc_id) ?? 0 } : {}),
  };
}

/** Distinct resolved link targets of these source rows, in the order (source id_at, source id, stored ord). */
function linkTargets(ctx: AccessContext, sources: readonly MessageListRow[], ownThread: string) {
  const threads: { thread_id: string }[] = [];
  const docs: { id: string; title: string; space: string; path: string }[] = [];
  for (const src of sources) {
    for (const l of linksFrom(ctx.core.db, src.doc_id)) {
      const t = resolveRelated(ctx, l);
      if (!t) continue;
      // A message target passes the same exact live-read check as every row of these views, or it is no link at all.
      if (t.kind === 'message' && !liveReadable(ctx, t.row)) continue;
      if (t.kind === 'message') {
        const tid = t.row.thread_id;
        // One hop, deduplicated by thread; a link back into this thread is a cycle and is cut.
        if (tid !== ownThread && !threads.some((x) => x.thread_id === tid)) threads.push({ thread_id: tid });
      } else if (!docs.some((d) => d.id === t.id)) {
        docs.push({ id: t.id, title: t.title, space: t.space, path: t.path });
      }
    }
  }
  return { threads, docs };
}

// --- The one body reader and the page builder ------------------------------------------------------------------

export interface LiveBody {
  text: string;
  truncated: boolean;
  /** UTF-8 bytes of `text`: what the caller's `read_bytes` budget is charged. */
  bytes: number;
}

/**
 * The one body reader of the mail views — `conversation_get` bodies and `conversations` snippets (§9.3.5–9.3.6): the
 * exact document id of an eligible row through `requireDoc(ctx, {id}, 'read')` at its live head, at most `maxBytes`
 * cut at a code-point boundary. Side-effect free: no read state (`noteRead`), no read mark, no audit target; callers
 * charge `bytes` to `read_bytes`. Returns `undefined` when the guard refuses the row (or answers for another document):
 * callers fail closed and never emit the row's metadata with an empty body.
 */
export function readLiveBody(ctx: AccessContext, row: Pick<MessageListRow, 'doc_id'>, maxBytes: number): LiveBody | undefined {
  let access;
  try {
    access = requireDoc(ctx, { id: row.doc_id }, 'read');
  } catch (err) {
    if (err instanceof OpError) return undefined;
    throw err;
  }
  if (access.doc.id !== row.doc_id) return undefined;
  if (access.doc.kind !== 'text') return { text: '', truncated: false, bytes: 0 };
  const part = sliceUtf8(readTextBlob(ctx.core, access.doc.content_hash) ?? '', 0, maxBytes);
  return { text: part.text, truncated: part.next !== undefined, bytes: Buffer.byteLength(part.text, 'utf8') };
}

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/**
 * One page built item by item under a hard byte budget on the finished REST body (`REST_ENVELOPE_BYTES` + the JSON of
 * `shape(items, cursor)`), with the real cursor counted whenever an item has a successor. A page holds ≤ `limit` items,
 * ends at the last item that fits whole and always holds at least one; `next` is the index of the first item not
 * returned (its cursor is `cursorAt(next)`). The finished candidate page is measured once more and shortened if it
 * were still over the budget, so the bound does not rest on the estimate.
 */
export function fitPage<T>(opts: {
  budget: number;
  total: number;
  start: number;
  limit: number;
  item: (i: number) => T;
  /** The part of an item that goes into the page (default: the item itself); its JSON is what an item costs. */
  view?: (item: T) => unknown;
  shape: (items: T[], cursor: string | undefined) => unknown;
  cursorAt: (i: number) => string;
}): { items: T[]; next: number | undefined; cursor: string | undefined } {
  const { budget, total, start, limit, item, shape, cursorAt } = opts;
  const view = opts.view ?? ((x: T) => x);
  const pageBytes = (items: T[], cursor: string | undefined) => REST_ENVELOPE_BYTES + bytes(shape(items, cursor));
  const empty = pageBytes([], undefined);
  const cursorCost = start < total ? pageBytes([], cursorAt(start)) - empty : 0;
  const items: T[] = [];
  let used = empty;
  let i = start;
  for (; i < total && items.length < limit; i++) {
    const it = item(i);
    const cost = bytes(view(it)) + (items.length > 0 ? 1 : 0);
    const successor = i + 1 < total ? cursorCost : 0;
    if (items.length > 0 && used + cost + successor > budget) break;
    items.push(it);
    used += cost;
  }
  let cursor = i < total ? cursorAt(i) : undefined;
  while (items.length > 1 && pageBytes(items, cursor) > budget) {
    items.pop();
    i--;
    cursor = cursorAt(i);
  }
  return { items, next: i < total ? i : undefined, cursor };
}

// --- conversations -------------------------------------------------------------------------------------------------

export interface ConversationsFilter {
  participant?: string | undefined;
  with?: string | undefined;
  space?: string | undefined;
  state?: 'open' | 'waiting' | 'closed' | 'all' | undefined;
  exclude_waiting_on_me?: boolean | undefined;
  match?: string | undefined;
}

export interface ThreadOut {
  thread_id: string;
  title: string;
  space: string;
  participants: string[];
  count: number;
  last_at: string;
  last_from: string;
  snippet: string;
  state: ThreadState;
  waiting_on?: string;
  waiting_since?: string;
  related: { thread_id: string; title: string }[];
  related_more: number;
}

export interface ConversationsOut {
  threads: ThreadOut[];
  next_cursor?: string;
}

/** Cursor parameters: every filter of the call (normalised). */
function conversationsParams(f: ConversationsFilter): unknown {
  return {
    participant: f.participant?.trim().toLowerCase() ?? null,
    with: f.with?.trim().toLowerCase() ?? null,
    space: f.space ?? null,
    state: f.state ?? 'all',
    exclude_waiting_on_me: f.exclude_waiting_on_me === true,
    match: f.match?.trim().toLowerCase() ?? null,
  };
}

/**
 * The caller's visible threads after the filters, newest `last_at` first, ties by thread id (descending). Filters apply
 * to eligible rows and groups only: an unknown, hidden or message-only `space` and an unknown `participant` give an
 * empty list, like a name or space with no visible thread. State filter: `open` = not closed (waiting or open).
 */
export function eligibleThreads(ctx: AccessContext, f: ConversationsFilter): ThreadCore[] {
  let spaceId: string | undefined;
  if (f.space !== undefined) spaceId = ctx.snapshot.spaceBySlug.get(f.space)?.id ?? '';
  const groups = threadsFor(ctx, { spaceId, match: f.match });
  const updated = updatedAtOf(
    ctx,
    groups.flatMap((g) => g.rows),
  );
  const who = (n: string | undefined) => n?.trim().toLowerCase();
  const participant = who(f.participant);
  const withName = who(f.with);
  const me = ctx.principal.name.toLowerCase();
  const out: ThreadCore[] = [];
  for (const g of groups) {
    const t = threadCore(g.thread_id, g.rows, updated);
    const names = t.participants.map((n) => n.toLowerCase());
    if (participant !== undefined && !names.includes(participant)) continue;
    if (withName !== undefined && !names.includes(withName)) continue;
    const state = f.state ?? 'all';
    if (state === 'open' && t.state === 'closed') continue;
    if ((state === 'waiting' || state === 'closed') && t.state !== state) continue;
    if (f.exclude_waiting_on_me === true && t.waiting_on?.toLowerCase() === me) continue;
    out.push(t);
  }
  return out.sort((a, b) => b.last_at - a.last_at || (a.thread_id < b.thread_id ? 1 : a.thread_id > b.thread_id ? -1 : 0));
}

/** Title of a linked thread: the subject of its oldest message the caller can see (message-only spaces excluded). */
function relatedThreadHead(ctx: AccessContext, threadId: string): MessageListRow[] {
  return messagesIn(ctx, threadId);
}

/**
 * One index entry from the eligible rows (refused rows are already gone). `undefined` only if the body reader refuses a
 * row that passed `liveReadable` in the same read transaction — an inconsistency, which the caller reports as a fault.
 */
function threadOut(ctx: AccessContext, t: ThreadCore): { item: ThreadOut; bodyBytes: number } | undefined {
  const newest = t.rows[t.rows.length - 1]!;
  const body = readLiveBody(ctx, newest, SNIPPET_READ_BYTES);
  if (!body) return undefined;
  const snippet = snippet300(body.text);
  const { threads } = linkTargets(ctx, t.rows, t.thread_id);
  const related: { thread_id: string; title: string }[] = [];
  let more = 0;
  for (const x of threads) {
    const rows = relatedThreadHead(ctx, x.thread_id);
    if (rows.length === 0) continue;
    if (related.length < RELATED_MAX) related.push({ thread_id: x.thread_id, title: rows[0]!.title });
    else more++;
  }
  const item: ThreadOut = {
    thread_id: t.thread_id,
    title: t.title,
    space: t.space,
    participants: t.participants.slice(0, 2),
    count: t.count,
    last_at: iso(t.last_at),
    last_from: t.last_from,
    snippet,
    state: t.state,
    ...(t.waiting_on !== undefined ? { waiting_on: t.waiting_on, waiting_since: iso(t.waiting_since ?? 0) } : {}),
    related,
    related_more: more,
  };
  return { item, bodyBytes: Buffer.byteLength(snippet, 'utf8') };
}

/**
 * One page of threads: ≤ limit and ≤ 256 KB as a finished REST body (real cursor included), ending at the last whole
 * thread; the cursor is the offset of the next. Threads are built from rows that passed `liveReadable` (a refused row
 * is absent: no match, title, count, link, snippet or cursor position). Snippets come from the shared live-head reader
 * of the remaining rows; their bytes are returned for the caller's `read_bytes` budget. One read transaction.
 */
export function conversations(
  ctx: AccessContext,
  f: ConversationsFilter,
  limit: number,
  cursor: string | undefined,
): { out: ConversationsOut; bodyBytes: number } {
  return ctx.core.db.transaction(() => conversationsIn(ctx, f, limit, cursor))();
}

function conversationsIn(ctx: AccessContext, f: ConversationsFilter, limit: number, cursor: string | undefined): { out: ConversationsOut; bodyBytes: number } {
  const params = conversationsParams(f);
  const offset = cursor !== undefined ? openCursor(ctx, 'conversations', cursor, params) : 0;
  const all = eligibleThreads(ctx, f);
  const page = fitPage({
    budget: CONVERSATIONS_PAGE_BYTES,
    total: all.length,
    start: offset,
    limit,
    item: (i) => {
      const t = threadOut(ctx, all[i]!);
      // Unreachable in one consistent view (the same check admitted the row): a fault, not a refusal.
      if (!t) throw new OpError('internal');
      return t;
    },
    view: (x) => x.item,
    shape: (items, c) => ({ threads: items.map((x) => x.item), ...(c !== undefined ? { next_cursor: c } : {}) }),
    cursorAt: (i) => sealCursor(ctx, 'conversations', i, params),
  });
  const out: ConversationsOut = { threads: page.items.map((x) => x.item), ...(page.cursor !== undefined ? { next_cursor: page.cursor } : {}) };
  return { out, bodyBytes: page.items.reduce((n, x) => n + x.bodyBytes, 0) };
}

// --- conversation_get ----------------------------------------------------------------------------------------------

export interface ThreadMessageOut {
  id: string;
  from: string;
  to: string;
  id_at: string;
  updated_at: string;
  rev: number;
  title: string;
  body: string;
  truncated: boolean;
  status: MessageStatus;
  note?: string;
  external_from?: { owner: string | null };
  options?: string[];
  due_at?: string;
}

export interface ConversationOut {
  thread_id: string;
  title: string;
  space: string;
  participants: string[];
  participants_more: number;
  you: 'sender' | 'recipient' | 'observer';
  messages: ThreadMessageOut[];
  next_cursor?: string;
  related: { thread_id: string; title: string; participants: string[]; participants_more: number; count: number; last_at: string }[];
  related_more: number;
  related_docs: { id: string; title: string; space: string; path: string }[];
  related_docs_more: number;
}

/**
 * The eligible rows of the thread addressed by `{thread_id}` or `{id}`. By id: the exact row through `visibleMessage`
 * and `liveReadable` first — failing, or in a space where the caller is message-only, ≡ missing — and only then its
 * thread. By thread id: the thread's eligible rows (refused ones removed); none ≡ missing, else the readable subset. A hidden root is not required, and none of its fields are used.
 */
export function threadRows(ctx: AccessContext, ref: { thread_id?: string | undefined; id?: string | undefined }): MessageListRow[] {
  let threadId: string;
  if (ref.id !== undefined) {
    const row = visibleMessage(ctx, ref.id);
    const space = row ? ctx.snapshot.spaceById.get(row.space_id) : undefined;
    // The addressed row itself must pass the exact live-read check, whatever page or limit is asked for.
    if (!row || !space || isMessageOnly(ctx, space) || !liveReadable(ctx, row)) throw notFound();
    threadId = row.thread_id;
  } else {
    threadId = ref.thread_id ?? '';
  }
  const rows = messagesIn(ctx, threadId);
  if (rows.length === 0 || (ref.id !== undefined && !rows.some((r) => r.doc_id === ref.id))) throw notFound();
  return rows;
}

/** One message of a thread page; its body from the shared live-head reader, `undefined` when the guard refuses it. */
function messageOutOf(ctx: AccessContext, r: MessageListRow, updated: Map<string, number>): { item: ThreadMessageOut; bodyBytes: number } | undefined {
  const body = readLiveBody(ctx, r, BODY_MAX_BYTES);
  if (!body) return undefined;
  const meta = getMessageMeta(ctx.core.db, r.doc_id);
  const item: ThreadMessageOut = {
    id: r.doc_id,
    from: r.sender_name,
    to: r.recipient_name,
    id_at: iso(idAt(r.doc_id)),
    updated_at: iso(updated.get(r.doc_id) ?? 0),
    rev: r.head_rev,
    title: r.title,
    body: body.text,
    truncated: body.truncated,
    status: statusOf(r),
    ...(r.note !== null ? { note: r.note } : {}),
    ...(r.sender_external === 1 ? { external_from: { owner: r.sender_owner_label } } : {}),
    ...(meta?.options != null ? { options: meta.options } : {}),
    ...(meta?.due_at != null ? { due_at: iso(meta.due_at) } : {}),
  };
  return { item, bodyBytes: body.bytes };
}

/**
 * One page of a thread, oldest first (id_at, then id): ≤ limit messages and ≤ 512 KB as a finished REST body (headers,
 * the real cursor and the envelope included, `fitPage`); a page ends at the last whole message and always holds at
 * least one. `related`/`related_docs` are built from the links of
 * every eligible message of the thread (not only the page) and are the same on every page. Returns the page and the
 * body bytes to charge to the caller's read budget. Rows the exact live-read check refuses are removed first
 * (`threadRows`); header, links, pages and continuations come from the remaining rows only. One read transaction.
 */
export function conversationGet(
  ctx: AccessContext,
  ref: { thread_id?: string | undefined; id?: string | undefined },
  limit: number,
  cursor: string | undefined,
): { out: ConversationOut; bodyBytes: number } {
  return ctx.core.db.transaction(() => conversationGetIn(ctx, ref, limit, cursor))();
}

function conversationGetIn(
  ctx: AccessContext,
  ref: { thread_id?: string | undefined; id?: string | undefined },
  limit: number,
  cursor: string | undefined,
): { out: ConversationOut; bodyBytes: number } {
  const rows = threadRows(ctx, ref);
  const threadId = rows[0]!.thread_id;
  const params = { thread_id: threadId };
  const offset = cursor !== undefined ? openCursor(ctx, 'thread', cursor, params) : 0;
  const updated = updatedAtOf(ctx, rows);
  const names = participantsOf(rows);
  const me = ctx.principal.id;
  const first = rows[0]!;
  const { threads, docs } = linkTargets(ctx, rows, threadId);
  const related: ConversationOut['related'] = [];
  let relatedMore = 0;
  for (const x of threads) {
    const trows = relatedThreadHead(ctx, x.thread_id);
    if (trows.length === 0) continue;
    if (related.length >= RELATED_MAX) {
      relatedMore++;
      continue;
    }
    const tnames = participantsOf(trows);
    const tupd = updatedAtOf(ctx, trows);
    related.push({
      thread_id: x.thread_id,
      title: trows[0]!.title,
      participants: tnames.slice(0, RELATED_PARTICIPANTS_MAX),
      participants_more: Math.max(0, tnames.length - RELATED_PARTICIPANTS_MAX),
      count: trows.length,
      last_at: iso(newestUpdate(trows, tupd)),
    });
  }
  const head: Omit<ConversationOut, 'messages' | 'next_cursor'> = {
    thread_id: threadId,
    title: first.title,
    space: first.space_slug,
    participants: names.slice(0, PARTICIPANTS_MAX),
    participants_more: Math.max(0, names.length - PARTICIPANTS_MAX),
    you: first.sender_id === me ? 'sender' : first.recipient_id === me ? 'recipient' : 'observer',
    related,
    related_more: relatedMore,
    related_docs: docs.slice(0, RELATED_MAX),
    related_docs_more: Math.max(0, docs.length - RELATED_MAX),
  };
  const shape = (messages: ThreadMessageOut[], c: string | undefined): ConversationOut => ({
    thread_id: head.thread_id,
    title: head.title,
    space: head.space,
    participants: head.participants,
    participants_more: head.participants_more,
    you: head.you,
    messages,
    ...(c !== undefined ? { next_cursor: c } : {}),
    related: head.related,
    related_more: head.related_more,
    related_docs: head.related_docs,
    related_docs_more: head.related_docs_more,
  });
  const page = fitPage({
    budget: THREAD_PAGE_BYTES,
    total: rows.length,
    start: offset,
    limit,
    item: (i) => {
      // Fail closed: a row whose body the reader refuses after `liveReadable` admitted it in the same view (an
      // inconsistency) ends the call as missing, never as metadata with no body.
      const m = messageOutOf(ctx, rows[i]!, updated);
      if (!m) throw notFound();
      return m;
    },
    view: (x) => x.item,
    shape: (items, c) => shape(items.map((x) => x.item), c),
    cursorAt: (i) => sealCursor(ctx, 'thread', i, params),
  });
  const out = shape(
    page.items.map((x) => x.item),
    page.cursor,
  );
  const bodyBytes = page.items.reduce((n, x) => n + x.bodyBytes, 0);
  return { out, bodyBytes };
}
