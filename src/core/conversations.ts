// conversations and conversation_get (contract 1.22, spec §9.3.5–9.3.6): the thread index and one thread with bodies.
// Both are human-only UI reads. Mail comes only from inbox spaces in the caller's visibleSpaces (message-only spaces —
// Guest, external — are skipped before anything is counted or paged, §9.0.2g), each row through the private `visible()`
// of inbox.ts (live document, inbox space, role per row). Every thread field is built from the caller's eligible rows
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
import { isResolved, isWaiting, messagesIn, statusOf, threadsFor, visibleMessage, type MessageListRow, type MessageStatus } from './inbox.js';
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
function threadCore(thread_id: string, rows: MessageListRow[], updated: Map<string, number>): ThreadCore {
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
    last_at: Math.max(...rows.map((r) => updated.get(r.doc_id) ?? 0)),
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

function threadOut(ctx: AccessContext, t: ThreadCore): ThreadOut {
  const newest = t.rows[t.rows.length - 1]!;
  const body = newest.doc_kind === 'text' ? readTextBlob(ctx.core, newest.content_hash) : undefined;
  const { threads } = linkTargets(ctx, t.rows, t.thread_id);
  const related: { thread_id: string; title: string }[] = [];
  let more = 0;
  for (const x of threads) {
    const rows = relatedThreadHead(ctx, x.thread_id);
    if (rows.length === 0) continue;
    if (related.length < RELATED_MAX) related.push({ thread_id: x.thread_id, title: rows[0]!.title });
    else more++;
  }
  return {
    thread_id: t.thread_id,
    title: t.title,
    space: t.space,
    participants: t.participants.slice(0, 2),
    count: t.count,
    last_at: iso(t.last_at),
    last_from: t.last_from,
    snippet: snippet300(body),
    state: t.state,
    ...(t.waiting_on !== undefined ? { waiting_on: t.waiting_on, waiting_since: iso(t.waiting_since ?? 0) } : {}),
    related,
    related_more: more,
  };
}

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** One page of threads: ≤ limit and ≤ 256 KB, ending at the last whole thread; the cursor is the offset of the next. */
export function conversations(ctx: AccessContext, f: ConversationsFilter, limit: number, cursor: string | undefined): ConversationsOut {
  const params = conversationsParams(f);
  const offset = cursor !== undefined ? openCursor(ctx, 'conversations', cursor, params) : 0;
  const all = eligibleThreads(ctx, f);
  const threads: ThreadOut[] = [];
  let used = bytes({ threads: [], next_cursor: 'x'.repeat(64) });
  let i = offset;
  for (; i < all.length && threads.length < limit; i++) {
    const item = threadOut(ctx, all[i]!);
    const size = bytes(item) + 1;
    if (threads.length > 0 && used + size > CONVERSATIONS_PAGE_BYTES) break;
    threads.push(item);
    used += size;
  }
  return { threads, ...(i < all.length ? { next_cursor: sealCursor(ctx, 'conversations', i, params) } : {}) };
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
 * first — failing, or in a space where the caller is message-only, ≡ missing — and only then its thread. By thread id:
 * the thread's eligible rows; none ≡ missing. A hidden root is not required, and none of its fields are used.
 */
export function threadRows(ctx: AccessContext, ref: { thread_id?: string | undefined; id?: string | undefined }): MessageListRow[] {
  let threadId: string;
  if (ref.id !== undefined) {
    const row = visibleMessage(ctx, ref.id);
    const space = row ? ctx.snapshot.spaceById.get(row.space_id) : undefined;
    if (!row || !space || isMessageOnly(ctx, space)) throw notFound();
    threadId = row.thread_id;
  } else {
    threadId = ref.thread_id ?? '';
  }
  const rows = messagesIn(ctx, threadId);
  if (rows.length === 0) throw notFound();
  return rows;
}

/** The body of one message read as the caller (live head), ≤ 64 KB cut at a code-point boundary. */
function bodyOf(ctx: AccessContext, r: MessageListRow): { body: string; truncated: boolean } {
  let access;
  try {
    access = requireDoc(ctx, { id: r.doc_id }, 'read');
  } catch (err) {
    if (err instanceof OpError) return { body: '', truncated: false };
    throw err;
  }
  if (access.doc.kind !== 'text') return { body: '', truncated: false };
  const text = readTextBlob(ctx.core, access.doc.content_hash) ?? '';
  const part = sliceUtf8(text, 0, BODY_MAX_BYTES);
  return { body: part.text, truncated: part.next !== undefined };
}

function messageOutOf(ctx: AccessContext, r: MessageListRow, updated: Map<string, number>): ThreadMessageOut {
  const meta = getMessageMeta(ctx.core.db, r.doc_id);
  return {
    id: r.doc_id,
    from: r.sender_name,
    to: r.recipient_name,
    id_at: iso(idAt(r.doc_id)),
    updated_at: iso(updated.get(r.doc_id) ?? 0),
    rev: r.head_rev,
    title: r.title,
    ...bodyOf(ctx, r),
    status: statusOf(r),
    ...(r.note !== null ? { note: r.note } : {}),
    ...(r.sender_external === 1 ? { external_from: { owner: r.sender_owner_label } } : {}),
    ...(meta?.options != null ? { options: meta.options } : {}),
    ...(meta?.due_at != null ? { due_at: iso(meta.due_at) } : {}),
  };
}

/**
 * One page of a thread, oldest first (id_at, then id): ≤ limit messages and ≤ 512 KB including the headers; a page
 * ends at the last whole message and always holds at least one. `related`/`related_docs` are built from the links of
 * every eligible message of the thread (not only the page) and are the same on every page. Returns the page and the
 * body bytes to charge to the caller's read budget.
 */
export function conversationGet(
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
      last_at: iso(Math.max(...trows.map((r) => tupd.get(r.doc_id) ?? 0))),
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
  const messages: ThreadMessageOut[] = [];
  let used = bytes(head) + bytes({ messages: [], next_cursor: 'x'.repeat(64) });
  let bodyBytes = 0;
  let i = offset;
  for (; i < rows.length && messages.length < limit; i++) {
    const m = messageOutOf(ctx, rows[i]!, updated);
    const size = bytes(m) + 1;
    if (messages.length > 0 && used + size > THREAD_PAGE_BYTES) break;
    messages.push(m);
    used += size;
    bodyBytes += Buffer.byteLength(m.body, 'utf8');
  }
  const out: ConversationOut = {
    thread_id: head.thread_id,
    title: head.title,
    space: head.space,
    participants: head.participants,
    participants_more: head.participants_more,
    you: head.you,
    messages,
    ...(i < rows.length ? { next_cursor: sealCursor(ctx, 'thread', i, params) } : {}),
    related: head.related,
    related_more: head.related_more,
    related_docs: head.related_docs,
    related_docs_more: head.related_docs_more,
  };
  return { out, bodyBytes };
}
