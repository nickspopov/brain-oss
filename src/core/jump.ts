// jump: one search across kinds for ⌘K and the Search tab (contract 1.23, spec §9.3.8). Each kind is first its
// eligible population for this caller (the public operation that already shows it), then matched, deduplicated and
// ranked inside that population, so a hidden match never takes a visible one's place. No count, no cursor, no
// `*_more`: like `search`, a top-`limit` projection per kind, under a hard 64 KB budget.
import { decodeTime } from 'ulid';
import { adminPrincipalList, type PrincipalView } from './admin.js';
import type { Core } from './context.js';
import { hasAdminCapability, visibleSpaces, type AccessContext } from './guard.js';
import { homeSpaceSlug } from './homespace.js';
import { threadsFor } from './inbox.js';
import { sendableRecipients } from './messages.js';
import { profileGet } from './profiles.js';
import { search } from './search/query.js';

/** Displayed titles, display names and space names are cut to this many code points. */
export const JUMP_TEXT_MAX = 200;
/** A snippet is cut to this many code points. */
export const JUMP_SNIPPET_MAX = 300;
/** Hard budget of a whole response (the REST envelope included, with room to spare). */
export const JUMP_BUDGET_BYTES = 64 * 1024;
const ENVELOPE_RESERVE = 256;

export interface JumpInput {
  query: string;
  limit: number;
}

export interface JumpDoc {
  id: string;
  space: string;
  path: string;
  title: string;
  updated_at: string;
  snippet?: string;
  /** Mail only: the thread of the message. */
  thread_id?: string;
}
export interface JumpConversation {
  thread_id: string;
  title: string;
  participants: [string, string];
  space: string;
}
export interface JumpPerson {
  name: string;
  display_name: string;
  kind?: 'human' | 'agent' | 'system';
  external: boolean;
  disabled?: true;
}
export interface JumpSpace {
  slug: string;
  name: string;
  kind?: 'home';
  archived?: true;
}
export interface JumpOut {
  docs: JumpDoc[];
  conversations: JumpConversation[];
  people: JumpPerson[];
  spaces: JumpSpace[];
}

/** The first `max` code points of `s` (never splits a surrogate pair). */
export function cutCodePoints(s: string, max: number): string {
  let n = 0;
  let i = 0;
  while (i < s.length && n < max) {
    const c = s.codePointAt(i)!;
    i += c > 0xffff ? 2 : 1;
    n++;
  }
  return i >= s.length ? s : s.slice(0, i);
}

/** Match class: 0 exact, 1 prefix, 2 substring (case-insensitive); undefined when it does not match. */
function matchClass(text: string, q: string): number | undefined {
  const t = text.toLowerCase();
  if (t === q) return 0;
  if (t.startsWith(q)) return 1;
  return t.includes(q) ? 2 : undefined;
}

function bestClass(texts: readonly string[], q: string): number | undefined {
  let best: number | undefined;
  for (const t of texts) {
    const c = matchClass(t, q);
    if (c !== undefined && (best === undefined || c < best)) best = c;
  }
  return best;
}

/** Rank inside one eligible population: exact > prefix > substring, then name/title, then id. */
function ranked<T>(items: readonly T[], q: string, texts: (x: T) => string[], name: (x: T) => string, id: (x: T) => string): T[] {
  const hits: { x: T; c: number; n: string; i: string }[] = [];
  for (const x of items) {
    const c = bestClass(texts(x), q);
    if (c !== undefined) hits.push({ x, c, n: name(x).toLowerCase(), i: id(x) });
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return hits.sort((a, b) => a.c - b.c || cmp(a.n, b.n) || cmp(a.i, b.i)).map((h) => h.x);
}

/** The time encoded in a message's ULID id (`id_at`, §9.0.2g): the one creation clock of the new mail views. */
function idAt(id: string): number {
  try {
    return decodeTime(id);
  } catch {
    return 0;
  }
}

/**
 * Threads of the caller for `jump` (§9.3.8): `threadsFor(ctx, {match: q})` — W3's thread index (src/core/inbox.ts),
 * live messages the caller can read in its visible inbox spaces over the guarded `visible()`, every space that is
 * message-only for the caller skipped first (§9.0.2g) — so a thread matches on any of its eligible subjects (a visible
 * reply included, a denied one never; a row the exact live-read check `liveReadable` refuses is dropped before
 * matching). Each thread is built from its eligible rows only: title = subject of the oldest
 * visible message by `id_at`, then id; participants = that message's sender and recipient (names from the envelope);
 * space = its space; `subjects` = every eligible subject, which `ranked` scores (best class over them), ties broken on
 * the title and the thread id within these eligible threads.
 */
function threadsForJump(ctx: AccessContext, q: string): (JumpConversation & { subjects: string[] })[] {
  const out: (JumpConversation & { subjects: string[] })[] = [];
  for (const { thread_id: threadId, rows } of threadsFor(ctx, { match: q })) {
    const oldest = rows.reduce((a, b) => {
      const ta = idAt(a.doc_id);
      const tb = idAt(b.doc_id);
      return tb < ta || (tb === ta && b.doc_id < a.doc_id) ? b : a;
    });
    out.push({
      thread_id: threadId,
      title: oldest.title,
      participants: [oldest.sender_name, oldest.recipient_name],
      space: oldest.space_slug,
      subjects: rows.map((r) => r.title),
    });
  }
  return out;
}

/** Kind of a person: only from `profile_get` for this caller (co-member), else absent. */
function profileKind(ctx: AccessContext, name: string): 'human' | 'agent' | undefined {
  try {
    return profileGet(ctx, name).profile.kind;
  } catch {
    return undefined;
  }
}

/**
 * People: `sendableRecipients` (enabled, sendable, not the caller) and, for admin-capable callers, the admin
 * projection `adminPrincipalList(ctx, true)` (only then `disabled`). `kind` from `profileGet` or the admin
 * projection; `external` from the same name's recipients entry or the admin projection; never `trust`.
 */
function peopleFor(ctx: AccessContext, admin: readonly PrincipalView[] | undefined, q: string, limit: number): JumpPerson[] {
  if (admin) {
    const hits = ranked(admin, q, (p) => [p.name, p.display_name], (p) => p.name, (p) => p.id).slice(0, limit);
    return hits.map((p) => ({
      name: p.name,
      display_name: cutCodePoints(p.display_name, JUMP_TEXT_MAX),
      kind: p.kind,
      external: p.external !== null,
      ...(p.disabled_at !== null ? { disabled: true as const } : {}),
    }));
  }
  const hits = ranked(sendableRecipients(ctx), q, (r) => [r.name, r.display_name], (r) => r.name, (r) => r.name).slice(0, limit);
  return hits.map((r) => {
    const kind = profileKind(ctx, r.name);
    return { name: r.name, display_name: cutCodePoints(r.display_name, JUMP_TEXT_MAX), ...(kind ? { kind } : {}), external: r.external };
  });
}

/** Spaces: `visibleSpaces`, `kind: 'home'` by the home rule (own home; for admins the admin projection). */
function spacesFor(ctx: AccessContext, admin: readonly PrincipalView[] | undefined, q: string, limit: number): JumpSpace[] {
  const homes = new Set<string>();
  const own = homeSpaceSlug(ctx);
  if (own !== null) homes.add(own);
  for (const p of admin ?? []) if (p.home_space !== null) homes.add(p.home_space);
  const visible = visibleSpaces(ctx).map((v) => v.space);
  return ranked(visible, q, (s) => [s.slug, s.name], (s) => s.name, (s) => s.slug)
    .slice(0, limit)
    .map((s) => ({
      slug: s.slug,
      name: cutCodePoints(s.name, JUMP_TEXT_MAX),
      ...(homes.has(s.slug) ? { kind: 'home' as const } : {}),
      ...(s.archived_at !== null ? { archived: true as const } : {}),
    }));
}

/** Documents: the whole `search` core (ACL-aware ranking, guarded snippets), top `limit`, as a compact preview. */
function docsFor(ctx: AccessContext, query: string, limit: number): JumpDoc[] {
  return search(ctx, { query, limit }).results.map((r) => {
    const snippet = cutCodePoints(r.snippet.text, JUMP_SNIPPET_MAX);
    return {
      id: r.doc.id,
      space: r.doc.space,
      path: r.doc.path,
      title: cutCodePoints(r.doc.title, JUMP_TEXT_MAX),
      updated_at: r.doc.updated_at,
      ...(snippet !== '' ? { snippet } : {}),
      ...(r.thread_id !== undefined ? { thread_id: r.thread_id } : {}),
    };
  });
}

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** `jump` for the caller. */
export function jump(ctx: AccessContext & { core: Core }, input: JumpInput): JumpOut {
  const q = input.query.trim().toLowerCase();
  const limit = input.limit;
  const admin = hasAdminCapability(ctx.principal) ? adminPrincipalList(ctx, true) : undefined;
  const kinds = {
    docs: docsFor(ctx, input.query, limit),
    conversations:
      q === ''
        ? []
        : // One read transaction: the thread population and its exact live-read check (inbox.ts) in one view.
          ranked(ctx.core.db.transaction(() => threadsForJump(ctx, q))(), q, (t) => t.subjects, (t) => t.title, (t) => t.thread_id)
            .slice(0, limit)
            .map((t) => ({ thread_id: t.thread_id, title: cutCodePoints(t.title, JUMP_TEXT_MAX), participants: t.participants, space: t.space })),
    people: q === '' ? [] : peopleFor(ctx, admin, q, limit),
    spaces: q === '' ? [] : spacesFor(ctx, admin, q, limit),
  };
  // Built item by item under the budget, kinds in the fixed order; an item that does not fit is left out whole.
  const out: JumpOut = { docs: [], conversations: [], people: [], spaces: [] };
  let used = bytes(out) + ENVELOPE_RESERVE;
  const add = <K extends keyof JumpOut>(kind: K, item: JumpOut[K][number]) => {
    const cost = bytes(item) + 1;
    if (used + cost > JUMP_BUDGET_BYTES) return;
    used += cost;
    (out[kind] as JumpOut[K][number][]).push(item);
  };
  for (const d of kinds.docs) add('docs', d);
  for (const c of kinds.conversations) add('conversations', c);
  for (const p of kinds.people) add('people', p);
  for (const s of kinds.spaces) add('spaces', s);
  return out;
}
