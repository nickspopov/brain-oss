// The Today area's API (spec §9.3.1 `today`, §9.3.3 `recents`, §9.3.4 `digest`, §9.3.5 `conversations`) and the
// fallback over the existing ops for servers that do not have them yet.
//
// Feature check: `whoami.contract_version` ≥ 1.21 has `today` and `recents`, ≥ 1.22 `digest` and `conversations`
// (§9.5). Below that, or when the server answers that an op is unknown (`not_found`), Today is built from the 1.20 ops:
// `handoff_inbox` (S1), `proposal_list` + `proposal_get` (S2), `curation_unsorted_list` (S3) and `activity` (the
// events). The fallback ranks with the rules of §6.2 itself; with the real op the client never re-ranks (div #28).
import { ApiError, api, call } from './client';
import type { Author, ChangeItem, HandoffMessage, Proposal, SpaceInfo } from './types';

// ---------------------------------------------------------------- types (§9.3.1, §9.3.3–9.3.5)

export type TodayBucket = 'due' | 'messages' | 'proposals' | 'old' | 'unsorted';
export interface RelatedRef {
  kind: 'message' | 'doc';
  id: string;
  title: string;
}
export interface TodayItem {
  kind: 'message' | 'proposal' | 'rules' | 'unsorted';
  id: string;
  bucket: TodayBucket;
  /** Epoch ms: changed_at of a message, created_at of a proposal, the oldest note of the unsorted row. */
  t: number;
  age_ms: number;
  old: boolean;
  title: string;
  /** Space slug. */
  space: string;
  from?: string;
  snippet?: string;
  status?: 'new' | 'updated' | 'received' | 'done' | 'declined';
  /** Head revision of a message: `handoff_ack.expected_rev`. */
  rev?: number;
  due_at?: number;
  options?: string[];
  related?: RelatedRef[];
  proposal?: { doc_id?: string; path: string; human_required: boolean; stale: boolean; diff_lines?: string[] };
  unsorted?: { count: number; oldest_days: number; spaces: { slug: string; name: string; home_of?: string }[]; spaces_more: number };
  /** 1.28: `rev` of a space's AGENTS.md waits for approval; agents follow `in_force_rev` meanwhile (null: nothing). */
  rules?: { path: string; rev: number; content_hash: string; in_force_rev: number | null; diff_lines?: string[] };
}
export interface HandledWeek {
  messages: number;
  proposals: number;
  last?: { kind: 'message' | 'proposal'; id: string; title: string; decision: 'done' | 'declined' | 'accepted' | 'rejected'; at: number };
}
export interface TodayOut {
  now: number;
  visit: { visit_at: number | null; prev_visit_at: number | null };
  counts: { messages: number; proposals: number; rules?: number; unsorted: number; total: number; new_since_visit: number };
  items: TodayItem[];
  next_cursor?: string;
  handled_week: HandledWeek;
}

export type DigestVerb = 'doc.created' | 'doc.edited' | 'doc.moved' | 'doc.deleted' | 'doc.reverted' | 'proposal.made' | 'proposal.decided' | 'mail.thread' | 'note.left';
export interface DigestObject {
  kind: 'doc' | 'message' | 'proposal';
  id: string;
  title: string;
  space: string;
  path?: string;
}
export interface DigestEvent {
  id: string;
  actor: { name: string; kind?: 'human' | 'agent' | 'system'; trust?: Author['trust']; external?: true };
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
  /** The id of an item on C's waiting list this event is about ("already above"). */
  waiting_item?: string;
}
export interface DigestOut {
  days: { date: string; events: DigestEvent[] }[];
  next_cursor?: string;
}
export interface RecentsOut {
  items: { doc: { id: string; space: string; path: string; title: string; rev: number; updated_at: number }; read_rev: number; read_at: number; new_revisions: number }[];
  next_cursor?: string;
}
export interface ConversationThread {
  thread_id: string;
  title: string;
  space: string;
  participants: [string, string];
  count: number;
  last_at: number;
  last_from: string;
  snippet: string;
  state: 'waiting' | 'open' | 'closed';
  waiting_on?: string;
  waiting_since?: number;
  related: { thread_id: string; title: string }[];
  related_more: number;
}
export interface ConversationsOut {
  threads: ConversationThread[];
  next_cursor?: string;
}

// ---------------------------------------------------------------- feature check

export interface ApiLevel {
  /** `today` and `recents` (contract 1.21). */
  today: boolean;
  /** `digest` and `conversations` (contract 1.22). */
  digest: boolean;
  /** Rows of kind `rules` (contract 1.28). */
  rules?: boolean;
}
export const FALLBACK_LEVEL: ApiLevel = { today: false, digest: false };

/** "1.21" → [1, 21]; garbage → [0, 0]. */
export function parseContract(v: string | undefined): [number, number] {
  const m = /^(\d+)\.(\d+)/.exec(v ?? '');
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}
export function atLeast(v: string | undefined, major: number, minor: number): boolean {
  const [a, b] = parseContract(v);
  return a > major || (a === major && b >= minor);
}
export function levelOf(contract: string | undefined): ApiLevel {
  return { today: atLeast(contract, 1, 21), digest: atLeast(contract, 1, 22), ...(atLeast(contract, 1, 28) ? { rules: true } : {}) };
}
/** The server's level; any failure of `whoami` means the 1.20 ops. */
export async function fetchLevel(): Promise<ApiLevel> {
  try {
    return levelOf((await api.whoami()).contract_version);
  } catch {
    return FALLBACK_LEVEL;
  }
}

/** The server does not know the op (an older server): `not_found` for an unknown op name. */
export function isUnknownOp(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'not_found' || err.code === 'unknown_op');
}

// ---------------------------------------------------------------- the new ops

/** A secret channel as `secret_list` shows it (contract 1.25); values never pass through the app. */
export interface SecretParty {
  name: string;
  display_name: string;
  kind: 'human' | 'agent';
  external: boolean;
  manager: string | null;
  owner_label: string | null;
}
export interface SecretChannel {
  channel_id: string;
  state: 'open' | 'accepted' | 'delivered';
  role: 'receiver' | 'sender';
  receiver: SecretParty;
  sender: SecretParty;
  names: string[];
  expires_at: string;
}
export const secretList = () => call<{ channels: SecretChannel[] }>('secret_list');
/** Decline as the named sender. */
export const secretDecline = (channel_id: string) => call<{ state: 'closed' }>('secret_cancel', { channel_id });

export const today = (input: { rules?: boolean; mark_visit?: boolean; tz?: string; limit?: number; cursor?: string }) => call<TodayOut>('today', input);
export const digest = (input: { since?: number; until?: number; author?: string; space?: string; kinds?: ('docs' | 'proposals' | 'mail' | 'notes')[]; per_actor?: 1; notable_only?: boolean; tz: string; cursor?: string; limit?: number }) =>
  call<DigestOut>('digest', input);
export const recents = (input: { limit?: number; cursor?: string } = {}) => call<RecentsOut>('recents', input);
export const conversations = (input: { participant?: string; with?: string; space?: string; state?: 'open' | 'waiting' | 'closed' | 'all'; exclude_waiting_on_me?: boolean; match?: string; cursor?: string; limit?: number }) =>
  call<ConversationsOut>('conversations', input);

export const DAY_MS = 86_400_000;
export const OLD_MS = 14 * DAY_MS;
const DUE_SOON_MS = 48 * 3_600_000;
export const PAGE = 50;
/** proposal_get calls of the fallback for inline diffs (the real op computes them on the server). */
const FALLBACK_DIFFS = 20;
/** Pages of proposal_list the fallback reads at most (50 each). */
const FALLBACK_PROPOSAL_PAGES = 10;

/** The browser's IANA time zone (sent as `tz`). */
export function browserTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const ms = (iso: string | number | undefined | null): number | undefined => {
  if (iso === undefined || iso === null) return undefined;
  if (typeof iso === 'number') return iso;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
};

// ---------------------------------------------------------------- ranking (§6.2), used by the fallback only

/** The bucket of an item at `now` (§6.2). */
export function bucketOf(it: Pick<TodayItem, 'kind' | 't' | 'due_at'>, now: number): TodayBucket {
  if (it.kind === 'unsorted') return 'unsorted';
  if (it.due_at !== undefined && it.due_at <= now + DUE_SOON_MS) return 'due';
  if (now - it.t >= OLD_MS) return 'old';
  return it.kind === 'message' ? 'messages' : 'proposals';
}
const ORDER: TodayBucket[] = ['due', 'messages', 'proposals', 'old', 'unsorted'];

/** §6.2 order: buckets in turn; due by due_at ascending, the others newest first; ties message → proposal → id. */
export function rank(items: TodayItem[]): TodayItem[] {
  const key = (i: TodayItem) => (i.bucket === 'due' ? i.due_at ?? 0 : -i.t);
  return [...items].sort(
    (a, b) =>
      ORDER.indexOf(a.bucket) - ORDER.indexOf(b.bucket) ||
      key(a) - key(b) ||
      (a.kind === b.kind ? 0 : a.kind === 'message' ? -1 : 1) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Changed lines of a unified diff when ≤ 6 and each ≤ 200 code points, else undefined (as the server, §9.3.1). */
export function diffLinesOf(diff: string): string[] | undefined {
  const lines = diff.split('\n');
  const start = lines.findIndex((l) => l.startsWith('@@'));
  if (start < 0) return [];
  const changed = lines.slice(start).filter((l) => l.startsWith('+') || l.startsWith('-'));
  if (changed.length > 6) return undefined;
  if (changed.some((l) => [...l].length > 200)) return undefined;
  return changed;
}

/** Old, unrecognised or failing ops count as absent in the fallback (a person who is not a curator, …). */
async function optional<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof ApiError && err.status > 0 && err.status < 500) return undefined;
    throw err;
  }
}

type Extra = { options?: string[]; due_at?: string | number; related?: RelatedRef[] };

/** S1 rows of the fallback: open mail to me outside spaces where I am only a Guest. */
export function messageItems(messages: (HandoffMessage & Extra)[], me: string, guestSpaces: Set<string>, now: number): TodayItem[] {
  return messages
    .filter((m) => m.to === me && (m.status === 'new' || m.status === 'updated' || m.status === 'received') && !guestSpaces.has(m.canonical_space ?? m.space))
    .map((m) => {
      const t = ms(m.changed_at) ?? now;
      const due = ms(m.due_at);
      const base = { kind: 'message' as const, t, ...(due !== undefined ? { due_at: due } : {}) };
      return {
        ...base,
        id: m.id,
        bucket: bucketOf(base, now),
        age_ms: now - t,
        old: now - t >= OLD_MS,
        title: m.title,
        space: m.canonical_space ?? m.space,
        from: m.from,
        ...(m.snippet ? { snippet: m.snippet } : {}),
        status: m.status,
        rev: m.rev,
        ...(m.options?.length ? { options: m.options.slice(0, 4) } : {}),
        ...(m.related?.length ? { related: m.related.slice(0, 3) } : {}),
      };
    });
}

/** S2 rows of the fallback: open proposals by others (proposal_list lists own ones and the ones I can decide). */
export function proposalItems(proposals: Proposal[], me: string, titles: Map<string, string>, diffs: Map<string, { lines?: string[]; stale: boolean }>, now: number): TodayItem[] {
  return proposals
    .filter((p) => p.status === 'open' && p.author.name !== me)
    .map((p) => {
      const t = ms(p.created_at) ?? now;
      const base = { kind: 'proposal' as const, t };
      const d = diffs.get(p.id);
      const name = p.path.slice(p.path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
      return {
        ...base,
        id: p.id,
        bucket: bucketOf(base, now),
        age_ms: now - t,
        old: now - t >= OLD_MS,
        title: (p.doc_id ? titles.get(p.doc_id) : undefined) ?? name,
        space: p.space,
        from: p.author.name,
        proposal: {
          ...(p.doc_id ? { doc_id: p.doc_id } : {}),
          path: p.path,
          human_required: p.human_required,
          stale: d?.stale ?? false,
          ...(d?.lines ? { diff_lines: d.lines } : {}),
        },
      };
    });
}

interface UnsortedOut {
  items: { space: string; created_at: string; age_days: number }[];
  spaces: { space: string; count: number; oldest: { age_days: number; created_at: string } }[];
  totals: { items: number; older_than_14d: number };
}

/** S3 of the fallback: one row when a curator has unsorted notes older than 14 days. */
export function unsortedItem(u: UnsortedOut | undefined, names: Map<string, SpaceInfo>, now: number): TodayItem | null {
  if (!u || u.totals.items === 0 || u.spaces.length === 0) return null;
  const sorted = [...u.spaces].sort((a, b) => b.count - a.count || (a.space < b.space ? -1 : 1));
  const oldestDays = Math.max(...u.spaces.map((s) => s.oldest.age_days));
  const oldest = Math.min(...u.spaces.map((s) => ms(s.oldest.created_at) ?? now));
  const s = names;
  return {
    kind: 'unsorted',
    id: 'unsorted',
    bucket: 'unsorted',
    t: oldest,
    age_ms: now - oldest,
    old: now - oldest >= OLD_MS,
    title: '',
    space: sorted[0]!.space,
    unsorted: {
      count: u.totals.items,
      oldest_days: oldestDays,
      spaces: sorted.slice(0, 3).map((x) => {
        const info = s.get(x.space);
        return { slug: x.space, name: info?.name ?? x.space, ...(info?.home_of ? { home_of: info.home_of } : {}) };
      }),
      spaces_more: Math.max(0, sorted.length - 3),
    },
  };
}

/**
 * `today` built from the 1.20 ops (contract < 1.21). No visit marker (the heading says "In the last 7 days"),
 * `handled_week` from the newest 50 resolved messages and the first page of decided proposals.
 */
export async function todayFallback(me: string, now = Date.now()): Promise<TodayOut> {
  const [inbox, spaces, unsorted] = await Promise.all([
    optional(api.handoffInbox({ box: 'in', include_done: true })).then((x) => x ?? { messages: [] as HandoffMessage[] }),
    optional(api.spaces()),
    optional(call<UnsortedOut>('curation_unsorted_list', { older_than_days: 14, limit: 1 })),
  ]);
  const proposals: Proposal[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < FALLBACK_PROPOSAL_PAGES; i++) {
    const page = await optional(api.proposalList({ status: 'open', limit: PAGE, ...(cursor ? { cursor } : {}) }));
    if (!page) break;
    proposals.push(...page.proposals);
    cursor = page.next_cursor;
    if (!cursor) break;
  }
  const bySlug = new Map((spaces?.spaces ?? []).map((s) => [s.slug, s]));
  const guest = new Set((spaces?.spaces ?? []).filter((s) => s.role === 'guest').map((s) => s.slug));
  const theirs = proposals.filter((p) => p.status === 'open' && p.author.name !== me).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const first = theirs.slice(0, FALLBACK_DIFFS);
  const [details, metas] = await Promise.all([
    Promise.all(first.map((p) => optional(api.proposalGet(p.id)))),
    Promise.all(first.map((p) => (p.doc_id ? optional(api.read({ id: p.doc_id, format: 'meta' })) : Promise.resolve(undefined)))),
  ]);
  const diffs = new Map<string, { lines?: string[]; stale: boolean }>();
  details.forEach((d, i) => {
    if (!d) return;
    const lines = d.diff_truncated ? undefined : diffLinesOf(d.diff);
    diffs.set(first[i]!.id, { ...(lines ? { lines } : {}), stale: d.stale });
  });
  // proposal_list carries no document title: read it (meta) for the first ones; the others are named by their file.
  const titles = new Map<string, string>();
  metas.forEach((m, i) => {
    const id = first[i]!.doc_id;
    if (id && m?.doc.title) titles.set(id, m.doc.title);
  });
  const msgs = messageItems(inbox.messages as (HandoffMessage & Extra)[], me, guest, now);
  const props = proposalItems(proposals, me, titles, diffs, now);
  const u = unsortedItem(unsorted, bySlug, now);
  const items = rank([...msgs, ...props, ...(u ? [u] : [])]);

  const weekAgo = now - 7 * DAY_MS;
  const handledMsgs = inbox.messages.filter((m) => m.to === me && m.resolution !== null && m.resolved_by === me && (ms(m.resolved_at) ?? 0) >= weekAgo && !guest.has(m.canonical_space ?? m.space));
  let handledProps: Proposal[] = [];
  if (items.length === 0) {
    const [acc, rej] = await Promise.all([optional(api.proposalList({ status: 'accepted', limit: PAGE })), optional(api.proposalList({ status: 'rejected', limit: PAGE }))]);
    handledProps = [...(acc?.proposals ?? []), ...(rej?.proposals ?? [])].filter((p) => p.decided_by?.name === me && (ms(p.decided_at) ?? 0) >= weekAgo);
  }
  const lasts: NonNullable<HandledWeek['last']>[] = [
    ...handledMsgs.map((m) => ({ kind: 'message' as const, id: m.id, title: m.title, decision: m.resolution!, at: ms(m.resolved_at)! })),
    ...handledProps.map((p) => ({ kind: 'proposal' as const, id: p.id, title: p.path.slice(p.path.lastIndexOf('/') + 1), decision: p.status as 'accepted' | 'rejected', at: ms(p.decided_at)! })),
  ].sort((a, b) => b.at - a.at);

  return {
    now,
    visit: { visit_at: null, prev_visit_at: null },
    counts: { messages: msgs.length, proposals: props.length, unsorted: u ? u.unsorted!.count : 0, total: msgs.length + props.length + (u ? 1 : 0), new_since_visit: 0 },
    items,
    handled_week: { messages: handledMsgs.length, proposals: handledProps.length, ...(lasts[0] ? { last: lasts[0] } : {}) },
  };
}

/** One page of Today: the `today` op when the server has it, otherwise the fallback (which has one page). */
export async function loadToday(input: { level: ApiLevel; me: string; markVisit: boolean; cursor?: string; tz?: string }): Promise<TodayOut & { fallback: boolean }> {
  if (input.level.today) {
    try {
      const out = await today({ ...(input.markVisit ? { mark_visit: true } : {}), tz: input.tz ?? browserTz(), limit: PAGE, ...(input.level.rules ? { rules: true } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
      return { ...out, fallback: false };
    } catch (err) {
      if (!isUnknownOp(err)) throw err;
    }
  }
  return { ...(await todayFallback(input.me)), fallback: true };
}

// ---------------------------------------------------------------- events: digest, or `activity` grouped here

const VERB_OF: Partial<Record<ChangeItem['kind'], DigestVerb>> = {
  create: 'doc.created',
  import: 'doc.created',
  update: 'doc.edited',
  move: 'doc.moved',
  delete: 'doc.deleted',
  expire: 'doc.deleted',
  restore: 'doc.reverted',
  revert: 'doc.reverted',
  undo: 'doc.reverted',
};

/** Local calendar day "YYYY-MM-DD" of an epoch ms. */
export function localDay(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Digest-shaped events from `activity` items (contract < 1.22): one event per actor, verb, document and local day
 * with a count; routine = an edit to a document an agent also edited in the 7 days before (R1, over the loaded
 * items only) or an agent's move out of `unsorted/` (R3); everything else notable. Newest day first, newest event first.
 */
export function eventsFromActivity(items: ChangeItem[], since: number, waiting: Set<string> = new Set()): DigestOut {
  const groups = new Map<string, DigestEvent>();
  const agentEdits = new Map<string, number[]>();
  for (const it of items) {
    const t = ms(it.created_at);
    if (t === undefined || it.author.kind !== 'agent') continue;
    const xs = agentEdits.get(it.doc.id) ?? [];
    xs.push(t);
    agentEdits.set(it.doc.id, xs);
  }
  for (const it of items) {
    const t = ms(it.created_at);
    const verb = VERB_OF[it.kind];
    if (t === undefined || t <= since || !verb) continue;
    const isNote = verb === 'doc.created' && it.doc.path.startsWith('unsorted/');
    const v: DigestVerb = isNote ? 'note.left' : verb;
    const day = localDay(t);
    const key = `${v}|${it.author.name}|${it.doc.id}|${day}`;
    const prev = groups.get(key);
    if (prev) {
      prev.count += 1;
      prev.first_at = Math.min(prev.first_at, t);
      prev.last_at = Math.max(prev.last_at, t);
      prev.flagged ||= it.attention;
      continue;
    }
    const lived = (agentEdits.get(it.doc.id) ?? []).some((x) => x < t && x >= t - 7 * DAY_MS);
    groups.set(key, {
      id: key,
      actor: { name: it.author.name, kind: it.author.kind, trust: it.author.trust },
      verb: v,
      objects: [{ kind: 'doc', id: it.doc.id, title: it.doc.title, space: it.doc.space, ...(v === 'doc.deleted' ? {} : { path: it.doc.path }) }],
      objects_more: 0,
      space: it.doc.space,
      count: 1,
      first_at: t,
      last_at: t,
      // R1: an agent-lived document's edit; R3: an agent's move out of unsorted/ (sorting).
      routine: !it.attention && it.author.kind === 'agent' && ((v === 'doc.edited' && lived) || (v === 'doc.moved' && !!it.prev_path?.startsWith('unsorted/'))),
      flagged: it.attention,
      ...(it.prev_path && v === 'doc.moved' ? { from_path: it.prev_path } : {}),
      ...(waiting.has(it.doc.id) ? { waiting_item: it.doc.id } : {}),
    });
  }
  const byDay = new Map<string, DigestEvent[]>();
  for (const e of groups.values()) {
    if (e.flagged) e.routine = false;
    const d = localDay(e.last_at);
    byDay.set(d, [...(byDay.get(d) ?? []), e]);
  }
  return {
    days: [...byDay.entries()]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([date, events]) => ({ date, events: events.sort((a, b) => b.last_at - a.last_at || (a.id < b.id ? -1 : 1)) })),
  };
}

/** The `activity` pages of the last `days` days (at most `pages` × 100 items). */
export async function recentActivity(days: number, pages = 3, now = Date.now()): Promise<ChangeItem[]> {
  const since = now - days * DAY_MS;
  const out: ChangeItem[] = [];
  let before: string | undefined;
  for (let i = 0; i < pages; i++) {
    const page = await api.activity({ limit: 100, ...(before ? { before } : {}) });
    out.push(...page.items);
    before = page.next_cursor;
    const last = page.items[page.items.length - 1];
    if (!before || !last || (ms(last.created_at) ?? 0) < since) break;
  }
  return out.filter((i) => (ms(i.created_at) ?? 0) >= since);
}

/** "Since your last visit": `digest` over (since, now] when the server has it, else the events of `activity`. */
export async function loadSince(input: { level: ApiLevel; since: number; waitingIds: string[] }): Promise<DigestOut & { fallback: boolean }> {
  if (input.level.digest) {
    try {
      return { ...(await digest({ since: input.since, tz: browserTz(), limit: 50 })), fallback: false };
    } catch (err) {
      if (!isUnknownOp(err)) throw err;
    }
  }
  const items = await recentActivity(7);
  return { ...eventsFromActivity(items, input.since, new Set(input.waitingIds)), fallback: true };
}

/** Agent activity (§6.6): one row per agent with a notable doc, note or proposal event in 7 days. */
export async function loadAgentActivity(input: { level: ApiLevel; now?: number }): Promise<DigestEvent[]> {
  const now = input.now ?? Date.now();
  if (input.level.digest) {
    try {
      const out = await digest({ per_actor: 1, notable_only: true, since: now - 7 * DAY_MS, tz: browserTz(), limit: 50 });
      return out.days.flatMap((d) => d.events);
    } catch (err) {
      if (!isUnknownOp(err)) throw err;
    }
  }
  const events = eventsFromActivity(await recentActivity(7), now - 7 * DAY_MS).days.flatMap((d) => d.events);
  const seen = new Set<string>();
  return events
    .filter((e) => e.actor.kind === 'agent' && !e.routine)
    .sort((a, b) => b.last_at - a.last_at)
    .filter((e) => (seen.has(e.actor.name) ? false : (seen.add(e.actor.name), true)));
}

/** Changed documents (§6.7.6): the 5 latest documents changed by someone else in 14 days, grouped per document. */
export interface ChangedDoc {
  doc: ChangeItem['doc'];
  last_at: number;
  authors: string[];
  edits: number;
  flagged: boolean;
  created: boolean;
}
export function changedDocs(items: ChangeItem[], me: string, now = Date.now(), max = 5): ChangedDoc[] {
  const since = now - 14 * DAY_MS;
  const by = new Map<string, ChangedDoc>();
  for (const it of items) {
    const t = ms(it.created_at) ?? 0;
    if (t < since || it.author.name === me || it.kind === 'delete' || it.kind === 'expire') continue;
    const cur = by.get(it.doc.id);
    if (cur) {
      cur.edits += 1;
      if (!cur.authors.includes(it.author.name)) cur.authors.push(it.author.name);
      cur.flagged ||= it.attention;
      cur.created ||= it.kind === 'create';
      cur.last_at = Math.max(cur.last_at, t);
    } else by.set(it.doc.id, { doc: it.doc, last_at: t, authors: [it.author.name], edits: 1, flagged: it.attention, created: it.kind === 'create' });
  }
  return [...by.values()].sort((a, b) => b.last_at - a.last_at).slice(0, max);
}

/** Continue reading (§6.7.4): documents with new revisions first, then most recently read; up to 4. */
export function continueReading(out: RecentsOut | undefined, max = 4): RecentsOut['items'] {
  const xs = out?.items ?? [];
  return [...xs.filter((x) => x.new_revisions > 0), ...xs.filter((x) => x.new_revisions === 0)].slice(0, max);
}

/** Open between agents (§6.7.5): waiting ≥ 5 days first, then the rest, each newest first; up to 3. */
export function openBetween(out: ConversationsOut | undefined, now = Date.now(), max = 3): ConversationThread[] {
  const xs = out?.threads ?? [];
  const long = (c: ConversationThread) => now - (c.waiting_since ?? c.last_at) >= 5 * DAY_MS;
  const newest = (a: ConversationThread, b: ConversationThread) => b.last_at - a.last_at;
  return [...xs.filter(long).sort(newest), ...xs.filter((c) => !long(c)).sort(newest)].slice(0, max);
}
