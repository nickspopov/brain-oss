// The People area's API (spec §9.3.4 `digest`, §9.3.5 `conversations`, §9.3.6 `conversation_get`; §9.1 the existing
// `handoff_recipients`, `profile_get`, `admin_*` ops) and the fallback over the 1.20 ops for servers without them.
//
// Feature check: `whoami.contract_version` ≥ 1.22 has `digest`, `conversations` and `conversation_get` (§9.5).
// `conversations` and `conversation_get` also exist on servers that still say 1.20 (W3 added them without a version
// bump), so below 1.22 one `conversations({limit:1})` call tells whether they are there. Without an op, or when the
// server answers that an op is unknown (`not_found`), the screens are built from 1.20 ops:
// `handoff_inbox({box:'all', include_done:true})` (≤ 50 messages, people only) for conversations and threads, `read` for
// message bodies, `activity` and `proposal_list` for work. Mail in spaces where the caller is only a Guest never enters
// a conversation view (§9.0.2g): the fallback drops messages whose space is not an ordinary space of the caller.
import { ApiError, admin, api, call } from './client';
import type { AdminPrincipal, AdminToken, Author, ChangeItem, HandoffMessage, HandoffRecipient, Proposal, SpaceInfo } from './types';

// ---------------------------------------------------------------- times

/** Epoch ms of a contract time: the new ops send numbers or ISO strings; garbage → undefined. */
export function toMs(t: string | number | null | undefined): number | undefined {
  if (t === undefined || t === null) return undefined;
  if (typeof t === 'number') return Number.isFinite(t) ? t : undefined;
  const v = Date.parse(t);
  return Number.isNaN(v) ? undefined : v;
}
export const DAY_MS = 86_400_000;

/** The browser's IANA time zone (sent as `tz`). */
export function browserTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Local calendar day "YYYY-MM-DD" of an epoch ms. */
export function localDay(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---------------------------------------------------------------- feature check

export interface ApiLevel {
  /** `digest` (contract 1.22). */
  v22: boolean;
  /** `conversations` and `conversation_get`: contract 1.22, or found by asking an older-numbered server once. */
  conversations: boolean;
}
export function atLeast(v: string | undefined, major: number, minor: number): boolean {
  const m = /^(\d+)\.(\d+)/.exec(v ?? '');
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a > major || (a === major && b >= minor);
}
/** The server's level; any failure of `whoami` means the 1.20 ops. */
export async function fetchLevel(): Promise<ApiLevel> {
  let contract: string | undefined;
  try {
    contract = (await api.whoami()).contract_version;
  } catch {
    return { v22: false, conversations: false };
  }
  const v22 = atLeast(contract, 1, 22);
  return { v22, conversations: v22 || (await hasConversations()) };
}
/**
 * Below 1.22: does the server have `conversations` (and with it `conversation_get`)? An unknown op answers `not_found`
 * (so does an op outside the caller's tool set, e.g. for a Guest-only caller); any failure keeps the 1.20 fallback.
 */
async function hasConversations(): Promise<boolean> {
  try {
    await conversations({ limit: 1 });
    return true;
  } catch {
    return false;
  }
}
/** The server does not know the op (an older server): `not_found` for an unknown op name. */
export function isUnknownOp(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'not_found' || err.code === 'unknown_op');
}
/** Answers that only mean "you cannot use this" (a person who is not an admin, …) count as absent. */
export async function optional<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof ApiError && err.status > 0 && err.status < 500) return undefined;
    throw err;
  }
}

// ---------------------------------------------------------------- types of the new ops (§9.3.4–9.3.6)

export type DigestVerb = 'doc.created' | 'doc.edited' | 'doc.moved' | 'doc.deleted' | 'doc.reverted' | 'proposal.made' | 'proposal.decided' | 'mail.thread' | 'note.left';
export type DigestKind = 'docs' | 'proposals' | 'mail' | 'notes';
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
  first_at: number | string;
  last_at: number | string;
  routine: boolean;
  flagged: boolean;
  from_path?: string;
  note?: { code: string; args: string[] };
  waiting_item?: string;
}
export interface DigestDayOut {
  date: string;
  events: DigestEvent[];
}
export interface DigestOut {
  days: DigestDayOut[];
  totals?: { by_space: { space: string; edits: number }[]; by_space_more: number; sent: number; received: number };
  next_cursor?: string;
}
export interface DigestInput {
  since?: number;
  until?: number;
  author?: string;
  space?: string;
  kinds?: DigestKind[];
  per_actor?: 1;
  notable_only?: boolean;
  tz: string;
  cursor?: string;
  limit?: number;
}

export type ThreadState = 'waiting' | 'open' | 'closed';
export interface ConversationThread {
  thread_id: string;
  title: string;
  space: string;
  participants: string[];
  count: number;
  last_at: number | string;
  last_from: string;
  snippet: string;
  state: ThreadState;
  waiting_on?: string;
  waiting_since?: number | string;
  related: { thread_id: string; title: string }[];
  related_more: number;
}
export interface ConversationsOut {
  threads: ConversationThread[];
  next_cursor?: string;
}
export interface ConversationsInput {
  participant?: string;
  with?: string;
  space?: string;
  state?: 'open' | 'waiting' | 'closed' | 'all';
  exclude_waiting_on_me?: boolean;
  match?: string;
  cursor?: string;
  limit?: number;
}
export type MessageStatus = 'new' | 'updated' | 'received' | 'done' | 'declined';
export interface ThreadMessage {
  id: string;
  from: string;
  to: string;
  /** The time encoded in the message id: shown as a plain time, never as "sent" or "received" (§4 Message). */
  id_at: number | string;
  updated_at: number | string;
  rev: number;
  title: string;
  body: string;
  truncated: boolean;
  status: MessageStatus;
  note?: string;
  external_from?: { owner: string | null };
  options?: string[];
  due_at?: number | string;
}
export interface ConversationGetOut {
  thread_id: string;
  title: string;
  space: string;
  participants: string[];
  participants_more: number;
  you: 'sender' | 'recipient' | 'observer';
  messages: ThreadMessage[];
  next_cursor?: string;
  related: { thread_id: string; title: string; participants: string[]; participants_more: number; count: number; last_at: number | string }[];
  related_more: number;
  related_docs: { id: string; title: string; space: string; path: string }[];
  related_docs_more: number;
}

export const digest = (input: DigestInput) => call<DigestOut>('digest', input);
export const conversations = (input: ConversationsInput) => call<ConversationsOut>('conversations', input);
/** Message body without its `# title` heading (the subject is shown above). */
export const bodyOf = (content: string | undefined): string => (content ?? '').replace(/^\uFEFF?#[^\n]*\n+/, '');
/** `conversation_get`; bodies come as the message documents (`# subject` first): shown without that heading, as in the fallback. */
export const conversationGet = async (input: ({ thread_id: string } | { id: string }) & { cursor?: string; limit?: number }): Promise<ConversationGetOut> => {
  const out = await call<ConversationGetOut>('conversation_get', input);
  return { ...out, messages: out.messages.map((m) => ({ ...m, body: bodyOf(m.body) })) };
};

// ---------------------------------------------------------------- people (§9.1: handoff_recipients, profile_get, admin)

export interface ProfileOut {
  profile: {
    name: string;
    display_name: string;
    kind: 'human' | 'agent';
    what_i_do: string | null;
    contact: string | null;
    manager: string | null;
    external: boolean;
    active_today: boolean;
    harness?: string | null;
    last_seen?: string | null;
  };
  self: boolean;
}
export const profileGet = (name?: string) => call<ProfileOut>('profile_get', name ? { name } : {});

export type AdminPrincipalRow = AdminPrincipal & { home_space?: string | null };

/** One row of People & agents: only what the viewer may see (non-admins: no disabled, no last seen, no trust). */
export interface Person {
  name: string;
  display_name: string;
  kind: 'human' | 'agent';
  external: boolean;
  /** Only for admins (admin_principal_list). */
  disabled?: boolean;
  disabled_at?: string | null;
  what_i_do: string | null;
  contact: string | null;
  manager: string | null;
  owner_label?: string | null;
  active_today?: boolean;
  /** Only for admins. */
  last_seen?: string | null;
  harness?: string | null;
  trust?: Author['trust'];
  home_space?: string | null;
  /** Inbox spaces where the viewer can message this principal (handoff_recipients). */
  spaces?: string[];
  self: boolean;
}

function fromAdmin(p: AdminPrincipalRow, me: string): Person | null {
  if (p.kind === 'system') return null;
  return {
    name: p.name,
    display_name: p.display_name || p.name,
    kind: p.kind,
    external: !!p.external,
    disabled: p.disabled,
    disabled_at: p.disabled_at,
    what_i_do: p.what_i_do ?? null,
    contact: p.contact ?? null,
    manager: p.owner,
    owner_label: p.external?.owner_label ?? null,
    last_seen: p.last_seen ?? null,
    harness: p.harness,
    trust: p.trust,
    home_space: p.home_space ?? null,
    self: p.name === me,
  };
}

function fromProfile(p: ProfileOut['profile'], self: boolean, r?: HandoffRecipient): Person {
  return {
    name: p.name,
    display_name: p.display_name || p.name,
    kind: p.kind,
    external: p.external,
    what_i_do: p.what_i_do,
    contact: p.contact,
    manager: p.manager,
    owner_label: r?.owner_label ?? null,
    active_today: p.active_today,
    ...(r ? { spaces: r.spaces } : {}),
    self,
  };
}

/**
 * Everyone the viewer may list. Admins: `admin_principal_list` (incl. disabled) joined with `handoff_recipients`
 * (where they can be messaged). Others: the recipients they can message plus themselves, each with `profile_get`
 * (kind, active today; a name whose profile is not visible stays out).
 */
export async function loadPeople(me: string, isAdmin: boolean): Promise<Person[]> {
  const recipients = (await optional(api.handoffRecipients()))?.recipients ?? [];
  const byName = new Map(recipients.map((r) => [r.name, r]));
  if (isAdmin) {
    const list = await admin.principalList(true);
    return (list.principals as AdminPrincipalRow[])
      .map((p) => fromAdmin(p, me))
      .filter((p): p is Person => p !== null)
      .map((p) => {
        const r = byName.get(p.name);
        return r ? { ...p, spaces: r.spaces, owner_label: p.owner_label ?? r.owner_label } : p;
      });
  }
  const [self, ...others] = await Promise.all([optional(profileGet()), ...recipients.map((r) => optional(profileGet(r.name)))]);
  const out: Person[] = [];
  if (self) out.push(fromProfile(self.profile, true));
  others.forEach((o, i) => {
    if (o) out.push(fromProfile(o.profile, false, recipients[i]));
  });
  return out;
}

/** One principal for its page; null ≡ not found (disabled or not shared, §9.1). */
export async function loadPerson(name: string, me: string, isAdmin: boolean): Promise<Person | null> {
  const recipients = (await optional(api.handoffRecipients()))?.recipients ?? [];
  const r = recipients.find((x) => x.name === name);
  if (isAdmin) {
    const list = await admin.principalList(true);
    const row = (list.principals as AdminPrincipalRow[]).find((p) => p.name === name);
    const p = row ? fromAdmin(row, me) : null;
    if (!p) return null;
    const prof = await optional(admin.profileGet(name));
    return { ...p, ...(r ? { spaces: r.spaces } : {}), ...(prof ? { active_today: prof.profile.active_today, manager: prof.profile.manager ?? p.manager } : {}) };
  }
  const prof = await optional(name === me ? profileGet() : profileGet(name));
  return prof ? fromProfile(prof.profile, prof.self, r) : null;
}

/** The agent's newest live token and its connection (admins only; the Connection fact). */
export interface Connection {
  token?: AdminToken;
  connected?: boolean;
  last_contact_at?: string | null;
}
export async function loadConnection(name: string): Promise<Connection> {
  const tokens = (await optional(admin.tokenList(name)))?.tokens ?? [];
  const live = tokens.filter((t) => !t.revoked && (!t.expires_at || Date.parse(t.expires_at) > Date.now())).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const token = live[0];
  if (!token) return {};
  const c = await optional(admin.agentConnection({ name, token_id: token.id }));
  return { token, ...(c ? { connected: c.connected, last_contact_at: c.last_contact_at } : {}) };
}

// ---------------------------------------------------------------- mail (fallback for conversations, threads)

/** Inbox spaces where the viewer is an ordinary member (Guest spaces never appear in conversation views, §9.0.2g). */
export function ordinarySpaces(spaces: SpaceInfo[]): Set<string> {
  return new Set(spaces.filter((s) => s.role !== 'guest' && s.role !== 'none').map((s) => s.slug));
}

type Extra = { options?: string[]; due_at?: string | number };
const spaceOf = (m: HandoffMessage) => m.canonical_space ?? m.space;
const isOpen = (s: MessageStatus) => s !== 'done' && s !== 'declined';

/** Every message the viewer can list (≤ 50, newest first) outside Guest spaces. */
async function visibleMail(): Promise<(HandoffMessage & Extra)[]> {
  const [inbox, spaces] = await Promise.all([api.handoffInbox({ box: 'all', include_done: true }), optional(api.spaces())]);
  const ok = ordinarySpaces(spaces?.spaces ?? []);
  return (inbox.messages as (HandoffMessage & Extra)[]).filter((m) => ok.has(spaceOf(m)));
}

/** Threads of the fallback, built as §9.3.5 does from the eligible messages: newest last_at first. */
export function threadsOf(messages: (HandoffMessage & Extra)[]): ConversationThread[] {
  const by = new Map<string, (HandoffMessage & Extra)[]>();
  for (const m of messages) by.set(m.thread_id, [...(by.get(m.thread_id) ?? []), m]);
  const out: ConversationThread[] = [];
  for (const [id, list] of by) {
    const sorted = [...list].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const oldest = sorted[0]!;
    const newest = sorted[sorted.length - 1]!;
    const participants: string[] = [];
    for (const m of sorted) for (const n of [m.from, m.to]) if (!participants.includes(n)) participants.push(n);
    const newestOpen = [...sorted].reverse().find((m) => isOpen(m.status));
    const state: ThreadState = !newestOpen ? 'closed' : newestOpen.status === 'new' || newestOpen.status === 'updated' ? 'waiting' : 'open';
    const lastAt = Math.max(...sorted.map((m) => toMs(m.changed_at) ?? 0));
    out.push({
      thread_id: id,
      title: oldest.title.replace(/^(Re:\s*)+/i, ''),
      space: spaceOf(oldest),
      participants: participants.slice(0, 2),
      count: sorted.length,
      last_at: lastAt,
      last_from: newest.from,
      snippet: newest.snippet ?? '',
      state,
      ...(newestOpen ? { waiting_on: newestOpen.to, waiting_since: toMs(newestOpen.changed_at) ?? lastAt } : {}),
      related: [],
      related_more: 0,
    });
  }
  return out.sort((a, b) => (toMs(b.last_at) ?? 0) - (toMs(a.last_at) ?? 0) || (a.thread_id < b.thread_id ? -1 : 1));
}

export function filterThreads(threads: ConversationThread[], f: ConversationsInput, me: string): ConversationThread[] {
  return threads.filter((t) => {
    if (f.participant && !t.participants.includes(f.participant)) return false;
    if (f.with && !t.participants.includes(f.with)) return false;
    if (f.space && t.space !== f.space) return false;
    const st = f.state ?? 'all';
    if (st === 'open' && t.state === 'closed') return false;
    if ((st === 'waiting' || st === 'closed') && t.state !== st) return false;
    if (f.exclude_waiting_on_me && t.waiting_on === me) return false;
    if (f.match && !t.title.toLowerCase().includes(f.match.toLowerCase())) return false;
    return true;
  });
}

/** `conversations` when the server has it, otherwise the threads of the newest 50 visible messages. */
export async function loadConversations(level: ApiLevel, input: ConversationsInput, me: string): Promise<ConversationsOut & { fallback: boolean }> {
  if (level.conversations) {
    try {
      return { ...(await conversations(input)), fallback: false };
    } catch (err) {
      if (!isUnknownOp(err)) throw err;
    }
  }
  const threads = filterThreads(threadsOf(await visibleMail()), input, me);
  return { threads: threads.slice(0, input.limit ?? 20), fallback: true };
}

/**
 * One thread: `conversation_get` by thread id (then by message id: links from mail events carry a message id), or the
 * fallback over the listed messages with each body through `read`. Null ≡ not found.
 */
export async function loadThread(level: ApiLevel, id: string, me: string): Promise<(ConversationGetOut & { fallback: boolean }) | null> {
  if (level.conversations) {
    try {
      const first = await conversationGet({ thread_id: id, limit: 50 }).catch(async (err: unknown) => {
        if (err instanceof ApiError && err.code === 'not_found') return conversationGet({ id, limit: 50 });
        throw err;
      });
      const pages = [first];
      let cursor = first.next_cursor;
      // A thread page holds at most 50 messages; read on (bounded) so the transcript is whole.
      for (let i = 0; cursor && i < 9; i++) {
        const next = await conversationGet({ thread_id: first.thread_id, cursor, limit: 50 });
        pages.push(next);
        cursor = next.next_cursor;
      }
      return { ...first, messages: pages.flatMap((p) => p.messages), fallback: false };
    } catch (err) {
      // The server has conversation_get (contract ≥ 1.22, or found by fetchLevel): not_found is a thread the viewer cannot see, and
      // a hidden thread looks exactly like a missing one (§9.0.2a).
      if (err instanceof ApiError && err.code === 'not_found') return null;
      throw err;
    }
  }
  const mail = await visibleMail();
  const hit = mail.find((m) => m.thread_id === id) ?? mail.find((m) => m.id === id);
  if (!hit) return null;
  const list = mail.filter((m) => m.thread_id === hit.thread_id).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const bodies = await Promise.all(list.map((m) => optional(api.read({ id: m.id }))));
  const [thread] = threadsOf(list);
  const participants: string[] = [];
  for (const m of list) for (const n of [m.from, m.to]) if (!participants.includes(n)) participants.push(n);
  const party = list.some((m) => m.from === me || m.to === me);
  return {
    thread_id: hit.thread_id,
    title: thread!.title,
    space: thread!.space,
    participants: participants.slice(0, 10),
    participants_more: Math.max(0, participants.length - 10),
    you: !party ? 'observer' : list.some((m) => m.to === me) ? 'recipient' : 'sender',
    messages: list.map((m, i) => ({
      id: m.id,
      from: m.from,
      to: m.to,
      id_at: m.created_at,
      updated_at: m.changed_at,
      rev: m.rev,
      title: m.title,
      body: bodyOf(bodies[i]?.content),
      truncated: bodies[i]?.truncated ?? false,
      status: m.status,
      ...(m.note ? { note: m.note } : {}),
      ...(m.options?.length ? { options: m.options } : {}),
      ...(m.due_at !== undefined ? { due_at: m.due_at } : {}),
    })),
    related: [],
    related_more: 0,
    related_docs: [],
    related_docs_more: 0,
    fallback: true,
  };
}

// ---------------------------------------------------------------- work and activity: digest, or 1.20 ops grouped here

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

/** Days newest first, events newest first (then id), from a flat list. */
export function toDays(events: DigestEvent[]): DigestDayOut[] {
  const byDay = new Map<string, DigestEvent[]>();
  for (const e of events) {
    const d = localDay(toMs(e.last_at) ?? 0);
    byDay.set(d, [...(byDay.get(d) ?? []), e]);
  }
  return [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([date, evs]) => ({ date, events: evs.sort((a, b) => (toMs(b.last_at) ?? 0) - (toMs(a.last_at) ?? 0) || (a.id < b.id ? -1 : 1)) }));
}

/**
 * Digest-shaped events from `activity` items: one event per actor, verb, document and local day with a count; routine
 * = an edit to a document an agent also edited in the 7 days before (R1, over the loaded items) or an agent's move out
 * of `unsorted/` (R3); flagged edits are never routine.
 */
export function eventsFromActivity(items: ChangeItem[]): DigestEvent[] {
  const groups = new Map<string, DigestEvent>();
  const agentEdits = new Map<string, number[]>();
  for (const it of items) {
    const t = toMs(it.created_at);
    if (t === undefined || it.author.kind !== 'agent') continue;
    agentEdits.set(it.doc.id, [...(agentEdits.get(it.doc.id) ?? []), t]);
  }
  for (const it of items) {
    const t = toMs(it.created_at);
    const verb = VERB_OF[it.kind];
    if (t === undefined || !verb) continue;
    const v: DigestVerb = verb === 'doc.created' && it.doc.path.startsWith('unsorted/') ? 'note.left' : verb;
    const key = `${v}|${it.author.name}|${it.doc.id}|${localDay(t)}`;
    const lived = (agentEdits.get(it.doc.id) ?? []).some((x) => x < t && x >= t - 7 * DAY_MS);
    const routine = !it.attention && it.author.kind === 'agent' && ((v === 'doc.edited' && lived) || (v === 'doc.moved' && !!it.prev_path?.startsWith('unsorted/')));
    const prev = groups.get(key);
    if (prev) {
      // A group of the day is routine only when each of its revisions is (the day's first edit of a document nobody
      // edited before is notable, and so is the group holding it).
      prev.count += 1;
      prev.first_at = Math.min(toMs(prev.first_at) ?? t, t);
      prev.last_at = Math.max(toMs(prev.last_at) ?? t, t);
      prev.flagged ||= it.attention;
      prev.routine &&= routine;
      continue;
    }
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
      routine,
      flagged: it.attention,
      ...(it.prev_path && v === 'doc.moved' ? { from_path: it.prev_path } : {}),
    });
  }
  return [...groups.values()].map((e) => (e.flagged ? { ...e, routine: false } : e));
}

/** `proposal.made` / `proposal.decided` events from `proposal_list` rows (never routine). */
export function eventsFromProposals(proposals: Proposal[], titles: Map<string, string> = new Map()): DigestEvent[] {
  const out: DigestEvent[] = [];
  for (const p of proposals) {
    const title = (p.doc_id ? titles.get(p.doc_id) : undefined) ?? p.path.slice(p.path.lastIndexOf('/') + 1);
    const obj: DigestObject = { kind: 'proposal', id: p.id, title, space: p.space, path: p.path };
    const made = toMs(p.created_at);
    if (made !== undefined)
      out.push({ id: `proposal.made|${p.id}`, actor: { name: p.author.name, kind: p.author.kind, trust: p.author.trust }, verb: 'proposal.made', objects: [obj], objects_more: 0, space: p.space, count: 1, first_at: made, last_at: made, routine: false, flagged: false });
    const decided = toMs(p.decided_at);
    if (decided !== undefined && p.decided_by && (p.status === 'accepted' || p.status === 'rejected'))
      out.push({
        id: `proposal.decided|${p.id}`,
        actor: { name: p.decided_by.name, kind: p.decided_by.kind, trust: p.decided_by.trust },
        verb: 'proposal.decided',
        objects: [obj],
        objects_more: 0,
        space: p.space,
        count: 1,
        first_at: decided,
        last_at: decided,
        routine: false,
        flagged: false,
        note: { code: `proposal.${p.status}`, args: [] },
      });
  }
  return out;
}

/** `mail.thread` events: one sender's messages of one thread on one local day (never routine; no actor kind). */
export function eventsFromMail(messages: HandoffMessage[]): DigestEvent[] {
  const groups = new Map<string, HandoffMessage[]>();
  for (const m of messages) {
    const t = toMs(m.created_at);
    if (t === undefined) continue;
    const key = `${m.from}|${m.thread_id}|${localDay(t)}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const out: DigestEvent[] = [];
  for (const [key, rows] of groups) {
    const sorted = [...rows].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    const newest = sorted[0]!;
    const day = key.slice(key.lastIndexOf('|') + 1);
    const received = messages.filter((m) => m.thread_id === newest.thread_id && m.to === newest.from && localDay(toMs(m.created_at) ?? 0) === day);
    const times = [...sorted, ...received].map((m) => toMs(m.created_at) ?? 0);
    out.push({
      id: `mail.thread|${key}`,
      actor: { name: newest.from, ...(newest.from_external ? { external: true as const } : {}) },
      verb: 'mail.thread',
      objects: sorted.slice(0, 5).map((m) => ({ kind: 'message' as const, id: m.id, title: m.title, space: spaceOf(m) })),
      objects_more: Math.max(0, sorted.length - 5),
      space: spaceOf(newest),
      count: sorted.length,
      first_at: Math.min(...sorted.map((m) => toMs(m.created_at) ?? 0)),
      last_at: toMs(newest.created_at) ?? 0,
      routine: false,
      flagged: false,
      note: { code: 'mail.thread', args: [String(sorted.length), String(received.length), String(Math.max(...times))] },
    });
  }
  return out;
}

/** `activity` pages until `since` (at most `pages` × 100 items). */
export async function activitySince(input: { author?: string; space?: string; since: number; pages?: number }): Promise<{ items: ChangeItem[]; more: boolean }> {
  const out: ChangeItem[] = [];
  let before: string | undefined;
  let more = false;
  for (let i = 0; i < (input.pages ?? 3); i++) {
    const page = await api.activity({ limit: 100, ...(input.author ? { author: input.author } : {}), ...(input.space ? { space: input.space } : {}), ...(before ? { before } : {}) });
    out.push(...page.items);
    before = page.next_cursor;
    const last = page.items[page.items.length - 1];
    if (!before || !last || (toMs(last.created_at) ?? 0) < input.since) break;
    more = i === (input.pages ?? 3) - 1;
  }
  return { items: out.filter((i) => (toMs(i.created_at) ?? 0) >= input.since), more };
}

export interface WorkOut {
  days: DigestDayOut[];
  totals?: DigestOut['totals'];
  next_cursor?: string;
  fallback: boolean;
}

/**
 * Events for All activity and a principal's Recent work: `digest` when the server has it; otherwise `activity` (docs and
 * notes), `proposal_list` (proposals) and the listed mail (mail) of the window, grouped here. `kinds` absent = all.
 */
export async function loadEvents(level: ApiLevel, input: Omit<DigestInput, 'tz'> & { since: number }): Promise<WorkOut> {
  if (level.v22) {
    try {
      const out = await digest({ ...input, tz: browserTz(), limit: input.limit ?? 50 });
      return { ...out, fallback: false };
    } catch (err) {
      if (!isUnknownOp(err)) throw err;
    }
  }
  const kinds = new Set<DigestKind>(input.kinds?.length ? input.kinds : ['docs', 'notes', 'proposals', 'mail']);
  const until = input.until ?? Number.POSITIVE_INFINITY;
  const inWindow = (e: DigestEvent) => {
    const t = toMs(e.last_at) ?? 0;
    return t >= input.since && t <= until;
  };
  const events: DigestEvent[] = [];
  if (kinds.has('docs') || kinds.has('notes')) {
    const { items } = await activitySince({ since: input.since, ...(input.author ? { author: input.author } : {}), ...(input.space ? { space: input.space } : {}) });
    for (const e of eventsFromActivity(items)) if (kinds.has(e.verb === 'note.left' ? 'notes' : 'docs')) events.push(e);
  }
  if (kinds.has('proposals')) {
    const page = await optional(api.proposalList({ limit: 50, ...(input.space ? { space: input.space } : {}) }));
    events.push(...eventsFromProposals(page?.proposals ?? []).filter((e) => !input.author || e.actor.name === input.author));
  }
  if (kinds.has('mail')) {
    const mail = await optional(visibleMail());
    events.push(...eventsFromMail(mail ?? []).filter((e) => (!input.author || e.actor.name === input.author) && (!input.space || e.space === input.space)));
  }
  let list = events.filter(inWindow);
  if (input.notable_only) list = list.filter((e) => !e.routine);
  if (input.per_actor) {
    const seen = new Set<string>();
    list = list
      .filter((e) => e.verb !== 'mail.thread')
      .sort((a, b) => (toMs(b.last_at) ?? 0) - (toMs(a.last_at) ?? 0))
      .filter((e) => (seen.has(e.actor.name) ? false : (seen.add(e.actor.name), true)));
  }
  const totals = input.author ? totalsOf(list) : undefined;
  return { days: toDays(list), ...(totals ? { totals } : {}), fallback: true };
}

/** `totals.by_space` of the fallback: edits per current space (docs and notes), most first, ≤ 5 + more. */
export function totalsOf(events: DigestEvent[]): NonNullable<DigestOut['totals']> {
  const edits = new Map<string, number>();
  let sent = 0;
  for (const e of events) {
    if (e.verb === 'mail.thread') {
      sent += e.count;
      continue;
    }
    if (e.verb.startsWith('proposal.')) continue;
    edits.set(e.space, (edits.get(e.space) ?? 0) + e.count);
  }
  const by = [...edits.entries()].map(([space, n]) => ({ space, edits: n })).sort((a, b) => b.edits - a.edits || (a.space < b.space ? -1 : 1));
  return { by_space: by.slice(0, 5), by_space_more: Math.max(0, by.length - 5), sent, received: 0 };
}

/** Open messages to the viewer, by sender ("Waiting for you"), outside Guest spaces. */
export async function waitingBySender(me: string): Promise<Map<string, { count: number; oldest: number }>> {
  const [inbox, spaces] = await Promise.all([optional(api.handoffInbox({ box: 'in' })), optional(api.spaces())]);
  const ok = ordinarySpaces(spaces?.spaces ?? []);
  const out = new Map<string, { count: number; oldest: number }>();
  for (const m of inbox?.messages ?? []) {
    if (m.to !== me || !isOpen(m.status) || !ok.has(spaceOf(m))) continue;
    const t = toMs(m.changed_at) ?? Date.now();
    const cur = out.get(m.from);
    out.set(m.from, { count: (cur?.count ?? 0) + 1, oldest: Math.min(cur?.oldest ?? t, t) });
  }
  return out;
}

/** handoff_send for "Message …" (a new conversation, a plain send: no options, due time or links). */
export const sendMessage = (input: { to: string; title: string; body: string; space?: string; request_id?: string }) => api.handoffSend(input);

/** Unsorted notes of an agent's home (curators and the superadmin; absent for anyone else, §9.1). */
export async function loadHomeUnsorted(space: string): Promise<{ count: number; oldestDays: number } | undefined> {
  const out = await optional(call<{ spaces: { space: string; count: number; oldest: { age_days: number } }[]; totals: { items: number } }>('curation_unsorted_list', { space, limit: 1 }));
  if (!out) return undefined;
  return { count: out.totals.items, oldestDays: Math.max(0, ...out.spaces.map((s) => s.oldest.age_days)) };
}

// ---------------------------------------------------------------- paged events for lists (All activity, Recent work)

/** One page of an event list: events up to `until` (exclusive of later ones); `cursor` continues inside it. */
export interface EventsPage {
  until: number;
  cursor?: string;
}
export interface EventsPageOut {
  days: DigestDayOut[];
  /** Events on this page (before any client filter). */
  looked: number;
  next?: EventsPage;
  fallback: boolean;
}
type ActivityOutLike = { items: ChangeItem[]; next_cursor?: string };

/**
 * A page of events. With `digest`: one window of `window` ms ending at `until` (≤ 31 days, §9.3.4), its own cursor
 * inside the window, then the next window. Without it: one page of `activity` (the fallback follows the server's
 * `before` cursor, so a deep feed is reachable), plus the proposals and listed mail of the same span of time.
 */
export async function loadEventsPage(
  level: ApiLevel,
  input: { author?: string; space?: string; kinds?: DigestKind[]; window: number; page: EventsPage; activity: (before?: string) => Promise<ActivityOutLike> },
): Promise<EventsPageOut> {
  const { page } = input;
  if (level.v22) {
    try {
      const since = page.until - input.window;
      const out = await digest({
        since,
        until: page.until,
        tz: browserTz(),
        limit: 100,
        ...(input.author ? { author: input.author } : {}),
        ...(input.space ? { space: input.space } : {}),
        ...(input.kinds?.length ? { kinds: input.kinds } : {}),
        ...(page.cursor ? { cursor: page.cursor } : {}),
      });
      return {
        days: out.days,
        looked: out.days.reduce((n, d) => n + d.events.length, 0),
        next: out.next_cursor ? { until: page.until, cursor: out.next_cursor } : { until: since },
        fallback: false,
      };
    } catch (err) {
      if (!isUnknownOp(err)) throw err;
    }
  }
  const kinds = new Set<DigestKind>(input.kinds?.length ? input.kinds : ['docs', 'notes', 'proposals', 'mail']);
  const events: DigestEvent[] = [];
  let floor: number;
  let next: EventsPage | undefined;
  if (kinds.has('docs') || kinds.has('notes')) {
    const act = await input.activity(page.cursor);
    const times = act.items.map((i) => toMs(i.created_at) ?? 0);
    floor = act.next_cursor && times.length ? Math.min(...times) : Number.NEGATIVE_INFINITY;
    next = act.next_cursor ? { until: floor, cursor: act.next_cursor } : undefined;
    for (const e of eventsFromActivity(act.items)) if (kinds.has(e.verb === 'note.left' ? 'notes' : 'docs')) events.push(e);
  } else floor = page.until - input.window;
  const extra: DigestEvent[] = [];
  if (kinds.has('proposals')) {
    const pl = await optional(api.proposalList({ limit: 50, ...(input.space ? { space: input.space } : {}) }));
    extra.push(...eventsFromProposals(pl?.proposals ?? []).filter((e) => !input.author || e.actor.name === input.author));
  }
  if (kinds.has('mail')) {
    const mail = await optional(visibleMail());
    extra.push(...eventsFromMail(mail ?? []).filter((e) => (!input.author || e.actor.name === input.author) && (!input.space || e.space === input.space)));
  }
  const inSpan = (e: DigestEvent) => {
    const t = toMs(e.last_at) ?? 0;
    return t > floor && t <= page.until;
  };
  events.push(...extra.filter(inSpan));
  // Without documents the pages are windows of time; go on while the snapshots hold anything older.
  if (!(kinds.has('docs') || kinds.has('notes')) && extra.some((e) => (toMs(e.last_at) ?? 0) <= floor)) next = { until: floor };
  return { days: toDays(events), looked: events.length, ...(next ? { next } : {}), fallback: true };
}
