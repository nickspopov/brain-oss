// The §9.4 matrix cells of W2's ops (today, space_pin, recents, the 1.21 `spaces` fields) on the W1 world
// (test/helpers/uiworld.ts), shared by test/server/pins-recents.test.ts (W2, where they were written) and
// test/server/ui-v2-isolation.test.ts (W1's matrix): both files run these very checks, each on its own world built by
// `setup()`. `cells` run in order on one world; `archiveCells` run last (the first archives old-space).
import { expect, vi } from 'vitest';
import { z } from 'zod';
import { removeGrant } from '../../src/core/grants.js';
import { readTextBlob } from '../../src/core/blobs.js';
import { iso } from '../../src/core/docview.js';
import { atLeast, contextFor, roleAt, visibleProtectedPaths, visibleSpaces, type AccessContext } from '../../src/core/guard.js';
import { inboxSpaceIds } from '../../src/core/inbox.js';
import { agentsMdOf } from '../../src/core/revisions.js';
import { toAuthenticated, withCuratorFlag } from '../../src/core/tokens.js';
import { listPins } from '../../src/store/pins.js';
import { setMessageMeta } from '../../src/store/messagemeta.js';
import { setReadMark } from '../../src/store/readmarks.js';
import { linksFrom } from '../../src/store/itemlinks.js';
import type { PrincipalRow } from '../../src/store/types.js';
import { makeClient, type Client, type RawResponse } from './clients/index.js';
import { startHarness, type Harness } from './harness.js';
import { allPageEnvelopes, cloneHarness } from './twin.js';
import { buildUiWorld, DORA_RECEIVED, missingShape, sessionLogin, uiPassword, type UiWorld } from './uiworld.js';

const MIN = 60 * 1000;
/** The four 1.21 fields of `spaces` (§9.2). */
export const NEW_FIELDS = ['kind', 'home_of', 'pinned', 'pin_order'];

export interface SpaceOut {
  slug: string;
  kind?: 'home';
  home_of?: string;
  pinned?: true;
  pin_order?: number;
  archived?: true;
}
export interface RecentItem {
  doc: { id: string; space: string; path: string; title: string; rev: number; updated_at: number };
  read_rev: number;
  read_at: number;
  new_revisions: number;
}
export interface RecentsOut {
  items: RecentItem[];
  next_cursor?: string;
}
export interface TodayOut {
  now: number;
  visit: { visit_at: number | null; prev_visit_at: number | null };
  counts: { messages: number; proposals: number; unsorted: number; total: number; new_since_visit: number };
  items: { id: string; kind: string; age_ms: number; related?: unknown[] }[];
  next_cursor?: string;
}

/** The 1.20 `spaces` output schema (src/ops/agent/spaces.ts at 72b3c29); dev/test servers emit outputs through it. */
export const Spaces120 = z.object({
  spaces: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      description: z.string(),
      role: z.string(),
      review_mode: z.enum(['off', 'limited', 'all']),
      executable: z.boolean(),
      inbox: z.boolean(),
      ttl_days: z.number().int().optional(),
      protected_paths: z.array(z.string()),
      archived: z.literal(true).optional(),
      agents_md: z.object({ rev: z.number().int(), content: z.string(), truncated: z.boolean() }).optional(),
    }),
  ),
});

/** The 1.20 `spaces` handler (src/ops/agent/spaces.ts at 72b3c29), verbatim apart from its context, through its schema. */
export function spaces120(ctx: AccessContext) {
  return Spaces120.parse({
    spaces: visibleSpaces(ctx).map(({ space: s, role }) => {
      const agentsMd = agentsMdOf(ctx, s);
      return {
        slug: s.slug,
        name: s.name,
        description: s.description,
        role,
        review_mode: s.review_mode,
        executable: s.executable === 1,
        inbox: s.inbox === 1,
        ...(s.ttl_days !== null ? { ttl_days: s.ttl_days } : {}),
        protected_paths: visibleProtectedPaths(ctx, s),
        ...(agentsMd ? { agents_md: agentsMd } : {}),
        ...(s.archived_at !== null ? { archived: true as const } : {}),
      };
    }),
  });
}

/** The 1.20 `handoff_inbox` output schema (src/ops/agent/handoff.ts at 72b3c29: InboxOutput, HandoffMessageSchema, CountsSchema). */
const HandoffMessage120 = z.object({
  id: z.string(),
  space: z.string(),
  canonical_space: z.string(),
  path: z.string(),
  title: z.string(),
  from: z.string(),
  to: z.string(),
  from_external: z.boolean(),
  to_external: z.boolean(),
  status: z.enum(['new', 'updated', 'received', 'done', 'declined']),
  rev: z.number().int(),
  content_rev: z.number().int(),
  thread_id: z.string(),
  reply_to: z.string().nullable(),
  created_at: z.string(),
  changed_at: z.string(),
  age: z.string(),
  received_rev: z.number().int().nullable(),
  received_at: z.string().nullable(),
  resolution: z.enum(['done', 'declined']).nullable(),
  resolved_at: z.string().nullable(),
  resolved_by: z.string().nullable(),
  note: z.string().nullable(),
  snippet: z.string(),
});
export const HandoffInbox120 = z.object({
  box: z.enum(['in', 'out', 'all']),
  principal: z.string(),
  counts: z.object({ new: z.number().int(), updated: z.number().int(), received: z.number().int(), done: z.number().int(), declined: z.number().int() }),
  messages: z.array(HandoffMessage120),
  more: z.boolean(),
  canonical_space: z.string().nullable().optional(),
});

/**
 * The 1.20 `handoff_inbox` for box "in" (src/ops/agent/handoff.ts and the listing of src/core/inbox.ts at 72b3c29:
 * `visible`, `boxMessages`, `statusOf`, `messageOut`, `span`, `snippetOf`, `byStatus`, `countStatuses`, INBOX_PAGE),
 * copied here verbatim apart from its context so that no listing code of the build under test is reused; only the
 * guard, the inbox-space list, the blob reader and `iso` (unchanged since 72b3c29) come from src. Through its schema.
 */
export function handoffInbox120(ctx: AccessContext, input: { include_done?: boolean; space?: string }) {
  type Row = {
    doc_id: string; sender_id: string; recipient_id: string; thread_id: string; reply_to: string | null; created_at: number;
    content_rev: number; changed_at: number; received_rev: number | null; received_at: number | null;
    resolution: 'done' | 'declined' | null; resolved_rev: number | null; resolved_at: number | null; note: string | null;
    space_id: string; space_slug: string; path: string; path_key: string; title: string; head_rev: number; content_hash: string;
    doc_kind: 'text' | 'file'; sender_name: string; recipient_name: string; resolver_name: string | null; sender_external: 0 | 1; recipient_external: 0 | 1;
  };
  type Status = 'new' | 'updated' | 'received' | 'done' | 'declined';
  const INBOX_PAGE = 50;
  const SNIPPET_MAX = 140;
  const SELECT = `SELECT m.*, d.space_id, sp.slug AS space_slug, d.path, d.path_key, d.title, d.head_rev, d.content_hash, d.kind AS doc_kind,
    s.name AS sender_name, r.name AS recipient_name, x.name AS resolver_name,
    s.external AS sender_external, s.owner_label AS sender_owner_label, r.external AS recipient_external
  FROM handoff_messages m
  JOIN documents d ON d.id = m.doc_id
  JOIN spaces sp ON sp.id = d.space_id
  JOIN principals s ON s.id = m.sender_id
  JOIN principals r ON r.id = m.recipient_id
  LEFT JOIN principals x ON x.id = m.resolved_by`;
  const RESOLVED_SQL = '(m.resolution IS NOT NULL AND m.resolved_rev >= m.content_rev)';
  const visible = (where: string, params: unknown[], order = 'm.changed_at DESC, m.doc_id DESC', spaceId?: string): Row[] => {
    const ids = inboxSpaceIds(ctx, spaceId);
    if (ids.length === 0) return [];
    const rows = ctx.core.db
      .prepare(`${SELECT} WHERE m.tenant_id = ? AND d.deleted_at IS NULL AND d.space_id IN (${ids.map(() => '?').join(', ')}) AND (${where}) ORDER BY ${order}`)
      .all(ctx.core.tenantId, ...ids, ...params) as Row[];
    return rows.filter((r) => {
      const space = ctx.snapshot.spaceById.get(r.space_id);
      return space !== undefined && atLeast(roleAt(ctx, space, r.path_key, r.doc_id), 'read');
    });
  };
  const statusOf = (m: Row): Status => {
    if (m.resolution !== null && m.resolved_rev !== null && m.resolved_rev >= m.content_rev) return m.resolution;
    if (m.received_rev === null) return 'new';
    if (m.received_rev < m.content_rev) return 'updated';
    return 'received';
  };
  const span = (ms: number): string => {
    const m = Math.floor(Math.max(0, ms) / 60_000);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h}h`;
    return `${Math.floor(h / 24)}d`;
  };
  const snippetOf = (text: string | undefined): string => {
    if (text === undefined) return '';
    const body = text.replace(/^\uFEFF?#[^\n]*\n/, '');
    const line = body.replace(/\s+/g, ' ').trim();
    return line.length > SNIPPET_MAX ? `${line.slice(0, SNIPPET_MAX - 1)}…` : line;
  };
  const isoOrNull = (t: number | null): string | null => (t === null ? null : iso(t));
  const messageOut = (r: Row) => ({
    id: r.doc_id,
    space: r.space_slug,
    canonical_space: r.space_slug,
    path: r.path,
    title: r.title,
    from: r.sender_name,
    to: r.recipient_name,
    from_external: r.sender_external === 1,
    to_external: r.recipient_external === 1,
    status: statusOf(r),
    rev: r.head_rev,
    content_rev: r.content_rev,
    thread_id: r.thread_id,
    reply_to: r.reply_to,
    created_at: iso(r.created_at),
    changed_at: iso(r.changed_at),
    age: span(ctx.core.now() - r.changed_at),
    received_rev: r.received_rev,
    received_at: isoOrNull(r.received_at),
    resolution: r.resolution,
    resolved_at: isoOrNull(r.resolved_at),
    resolved_by: r.resolver_name,
    note: r.note,
    snippet: r.doc_kind === 'text' ? snippetOf(readTextBlob(ctx.core, r.content_hash)) : '',
  });
  const byStatus = <T extends { status: Status }>(rows: T[]): T[] => {
    const rank: Record<Status, number> = { new: 0, updated: 0, received: 1, done: 2, declined: 2 };
    return rows.map((r, i) => ({ r, i })).sort((a, b) => rank[a.r.status] - rank[b.r.status] || a.i - b.i).map((x) => x.r);
  };
  const countStatuses = (rows: readonly { status: Status }[]): Record<Status, number> => {
    const c: Record<Status, number> = { new: 0, updated: 0, received: 0, done: 0, declined: 0 };
    for (const r of rows) c[r.status]++;
    return c;
  };
  // boxMessages(ctx, 'in', include_done, undefined, only) and the handler body.
  const named = input.space !== undefined ? ctx.snapshot.spaceBySlug.get(input.space) : undefined;
  const only = input.space !== undefined ? (named?.id ?? '') : undefined;
  const filter = input.include_done ?? false ? '1 = 1' : `NOT ${RESOLVED_SQL}`;
  const rows = byStatus(visible(`m.recipient_id = ? AND (${filter})`, [ctx.principal.id], undefined, only).map(messageOut));
  return HandoffInbox120.parse({
    box: 'in',
    principal: ctx.principal.name,
    counts: countStatuses(rows),
    messages: rows.slice(0, INBOX_PAGE),
    more: rows.length > INBOX_PAGE,
    ...(input.space !== undefined ? { canonical_space: named && inboxSpaceIds(ctx, named.id).length > 0 ? named.slug : null } : {}),
  });
}

export const errorOf = (r: RawResponse): { code: string; message: string } => (r.body as { ok: false; error: { code: string; message: string } }).error;
export const pinsOf = (spaces: SpaceOut[]) =>
  spaces
    .filter((s) => s.pinned)
    .sort((a, b) => a.pin_order! - b.pin_order!)
    .map((s) => [s.slug, s.pin_order]);

export interface W2Env {
  h: Harness;
  u: UiWorld;
  bob: Client;
}

/** The W2 matrix world and its cells; call `setup()` in a beforeAll and `teardown()` in an afterAll. */
export function w2Matrix() {
  const env = {} as W2Env;
  const noLeak = (r: RawResponse | string, where: string): void => {
    const lower = (typeof r === 'string' ? r : r.text).toLowerCase();
    for (const m of env.u.hiddenForBob()) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 12)}`).toBe(false);
  };
  const today = async (c: Client, input: Record<string, unknown> = {}) => c.call<TodayOut>('today', input);
  const strip = (o: TodayOut) => JSON.stringify({ ...o, now: 0, items: o.items.map((i) => ({ ...i, age_ms: 0 })), next_cursor: o.next_cursor !== undefined });
  const allToday = async (c: Client, limit: number) => {
    const out: TodayOut[] = [];
    let cursor: string | undefined;
    do {
      const p = await today(c, { limit, ...(cursor ? { cursor } : {}) });
      out.push(p);
      cursor = p.next_cursor;
    } while (cursor);
    return out;
  };

  async function setup(): Promise<void> {
    const h = await startHarness();
    env.h = h;
    const u = await buildUiWorld(h);
    env.u = u;
    const bob = u.client('bob');
    env.bob = bob;
    // bob's pins and read marks, seeded before old-space is archived (archiveCells).
    for (const space of ['proj-alpha', 'old-space', 'handoff']) await bob.call('space_pin', { space, pinned: true });
    setReadMark(h.core.db, u.principals.bob.id, u.docs.oldDoc, 1, h.clock.now() - 2 * MIN);
    setReadMark(h.core.db, u.principals.bob.id, u.docs.alphaReadme, 1, h.clock.now() - MIN);
  }
  async function teardown(): Promise<void> {
    await env.h?.close();
  }

  /** dora's T1 twin: no received handoff population in one world, more than 50 in the other (see the dora cell). */
  async function noneVersusMany(): Promise<void> {
    const nh = await startHarness();
    let twin: Harness | undefined;
    try {
      const nu = await buildUiWorld(nh, { deferDoraReceived: true });
      // Common visible rows of dora's (both worlds, same ids): a second studio message and two read marks.
      const studio2 = (await nu.client('alice').call<{ message: { id: string } }>('handoff_send', { to: 'dora', title: 'Studio follow-up', body: 'y', space: 'studio' })).message;
      for (const path of ['dora-a.md', 'dora-b.md']) {
        const d = (await nu.client('alice').call<{ doc: { id: string } }>('write', { space: 'recipes', path, content: `# ${path}\n`, message: 'seed' })).doc;
        setReadMark(nh.core.db, nu.principals.dora.id, d.id, 1, nh.clock.now());
      }
      twin = await cloneHarness(nh);
      await nu.seedDoraReceived!();
      // The fixture: 0 versus > 50 unresolved handoff messages to dora, the older ones received, two due within 48 h.
      const population = (db: Harness['core']['db']) =>
        db
          .prepare(
            `SELECT count(*) AS n, sum(received_rev IS NOT NULL) AS received, sum(doc_id IN (SELECT doc_id FROM message_meta WHERE due_at <= ?)) AS due
             FROM handoff_messages WHERE recipient_id = ? AND doc_id IN (SELECT id FROM documents WHERE space_id = ?) AND resolution IS NULL`,
          )
          .get(nh.clock.now() + 48 * 60 * MIN, nu.principals.dora.id, nu.spaces.handoff.id) as { n: number; received: number | null; due: number | null };
      expect(population(twin.core.db)).toEqual({ n: 0, received: null, due: null });
      expect(population(nh.core.db)).toEqual({ n: DORA_RECEIVED, received: DORA_RECEIVED - 50, due: 2 });
      expect(DORA_RECEIVED).toBeGreaterThan(50);
      expect(linksFrom(nh.core.db, nu.mail.studioToDora.id)).toEqual([{ kind: 'message', id: nu.mail.studioLinkTarget.id }]);
      expect(linksFrom(twin.core.db, nu.mail.studioToDora.id)).toEqual([]);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        twin.clock.advance(nh.clock.now() - twin.clock.now());
        const worlds = [
          { h: nh, token: nu.client('dora'), session: await sessionLogin(nh, 'dora', uiPassword('dora')) },
          { h: twin, token: makeClient('rest', twin, nu.tokens.dora), session: await sessionLogin(twin, 'dora', uiPassword('dora')) },
        ];
        const studio = nu.mail.studioToDora;
        const views: [string, Record<string, unknown>][] = [
          ['today', {}],
          ['today', { limit: 1 }],
          ['recents', {}],
          ['recents', { limit: 1 }],
          ['conversations', {}],
          ['conversations', { limit: 1 }],
          ['conversations', { space: 'handoff' }],
          ['conversations', { space: 'studio' }],
          ['conversations', { state: 'open' }],
          ['conversations', { state: 'waiting' }],
          ['conversations', { participant: 'alice' }],
          ['conversations', { match: 'dora' }],
          ['conversation_get', { id: studio.id }],
          ['conversation_get', { thread_id: studio.thread_id, limit: 1 }],
          ['conversation_get', { id: nu.mail.doraSent[10]!.id }],
          ['digest', { tz: 'UTC' }],
          ['jump', { query: 'dora' }],
          ['jump', { query: 'For dora', limit: 10 }],
          ['jump', { query: 'Studio', limit: 10 }],
        ];
        for (const [op, input] of views) {
          for (const cred of ['token', 'session'] as const) {
            const here = await allPageEnvelopes(worlds[0]![cred], op, input);
            const there = await allPageEnvelopes(worlds[1]![cred], op, input);
            expect(here, `dora ${cred} ${op} ${JSON.stringify(input)}: none ≡ many`).toEqual(there);
            if (['today', 'recents', 'conversations', 'digest', 'jump'].includes(op)) expect(here[0]!.status, `${op} ${JSON.stringify(input)}`).toBe(200);
            for (const m of nu.mail.doraReceived) expect(JSON.stringify(here), `${op} lists ${m.title}`).not.toContain(m.id);
          }
        }
        // The visible controls: dora's studio messages are on today, her marks on recents, the studio thread opens.
        const todayItems = (await worlds[0]!.token.call<TodayOut>('today', {})).items;
        expect(todayItems.map((i) => i.id).sort()).toEqual([studio.id, studio2.id].sort());
        for (const i of todayItems) expect(Object.hasOwn(i, 'related'), i.id).toBe(false);
        // Links: the studio message's related arrays — read (legacy op, new field) and conversation_get — equal and empty.
        for (const w of worlds) {
          const read = await w.session.call<{ handoff?: Record<string, unknown> }>('read', { id: studio.id });
          expect(read.handoff).toMatchObject({ id: studio.id });
          expect(Object.hasOwn(read.handoff!, 'related')).toBe(false);
          const conv = await w.token.call<{ related: unknown[]; related_more: number; related_docs: unknown[]; related_docs_more: number }>('conversation_get', { id: studio.id });
          expect([conv.related, conv.related_more, conv.related_docs, conv.related_docs_more]).toEqual([[], 0, [], 0]);
        }
        // Legacy inbox: each world against its own mail (never across the two): the handoff rows dora is the
        // recipient of in that world's store, the newest 50 shown, `more` from that world's count.
        for (const [i, w] of worlds.entries()) {
          const inbox = await w.token.call<{ messages: { id: string }[]; more: boolean }>('handoff_inbox', { space: 'handoff' });
          const mine = w.h.core.db
            .prepare('SELECT doc_id FROM handoff_messages WHERE recipient_id = ? AND doc_id IN (SELECT id FROM documents WHERE space_id = ?) AND resolution IS NULL')
            .all(nu.principals.dora.id, nu.spaces.handoff.id)
            .map((r) => (r as { doc_id: string }).doc_id);
          expect(inbox.messages.length).toBe(Math.min(50, mine.length));
          for (const m of inbox.messages) expect(mine).toContain(m.id);
          expect(inbox.more).toBe(mine.length > 50);
          // The whole result against this world's own 1.20 projection (handoffInbox120: the 1.20 handler and schema at
          // 72b3c29 on this world's store, as dora): counts, every row in order with every field, `more`,
          // `canonical_space` — the same serialized bytes, for the token and the session.
          const doraRow = w.h.core.db.prepare('SELECT * FROM principals WHERE id = ?').get(nu.principals.dora.id) as PrincipalRow;
          const expected = handoffInbox120(contextFor(w.h.core, withCuratorFlag(w.h.core, toAuthenticated(doraRow))), { space: 'handoff' });
          // The projection itself is this world's fixture: none, or the newest 50 of DORA_RECEIVED (the older,
          // received, due-bearing and linked ones are beyond the page).
          if (i === 0) {
            expect(expected.messages.map((m) => m.id).sort()).toEqual(nu.mail.doraReceived.slice(DORA_RECEIVED - 50).map((m) => m.id).sort());
            expect([expected.counts, expected.more, expected.canonical_space]).toEqual([{ new: 50, updated: 0, received: DORA_RECEIVED - 50, done: 0, declined: 0 }, true, 'handoff']);
            expect(expected.messages.map((m) => m.id)).not.toContain(nu.mail.studioLinkTarget.id);
          } else {
            expect([expected.messages, expected.counts, expected.more, expected.canonical_space]).toEqual([[], { new: 0, updated: 0, received: 0, done: 0, declined: 0 }, false, 'handoff']);
          }
          for (const cred of ['token', 'session'] as const) {
            const r = await w[cred].raw('handoff_inbox', { space: 'handoff' });
            expect(r.status, `${cred} handoff_inbox`).toBe(200);
            const result = (r.body as { ok: true; result: unknown }).result;
            expect(result, `world ${i} ${cred}: handoff_inbox ≡ its 1.20 projection`).toStrictEqual(expected);
            expect(JSON.stringify(result), `world ${i} ${cred}: serialized`).toBe(JSON.stringify(expected));
          }
        }
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await twin?.close();
      await nh.close();
    }
  }

  /** In this order, on one world, before `archiveCells`. */
  const cells = {
    'today × proj-beta: no item; counts and cursor presence unchanged by proj-beta proposals': async () => {
      const { u, bob } = env;
      const before = await today(bob, { limit: 3 });
      noLeak(JSON.stringify(before), 'today');
      expect(before.items.some((i) => i.id === u.docs.gammaProposal)).toBe(false);
      // Every page of bob's list (short pages, each continuation followed with bob's own credential).
      const pagesBefore = await allToday(bob, 3);
      noLeak(JSON.stringify(pagesBefore), 'today pages (before)');
      expect(pagesBefore.length, 'bob’s today spans several pages').toBeGreaterThan(2);
      // A visible proposal sits on a later page, so a substitution there is in reach of the comparison below.
      const laterIds = pagesBefore.slice(1).flatMap((p) => p.items.map((i) => i.id));
      expect(laterIds, 'a visible proposal on a later page').toContain(u.docs.oldProposal);
      const proposals: string[] = [];
      for (let i = 0; i < 4; i++) {
        const w = await u.client('gammabot').call<{ status: string; proposal?: { id: string }; doc?: unknown }>('write', { space: 'proj-beta', path: `review/extra-${i}.md`, content: `# Extra ${u.canary.gammaWord}\n`, message: 'proposal' });
        // The perturbation is a proposal (not a committed document): routed to review, with its own id.
        expect(w.status, `write ${i}`).toBe('proposed');
        expect(w.proposal?.id, `write ${i}`).toBeDefined();
        proposals.push(w.proposal!.id);
      }
      expect(new Set(proposals).size).toBe(4);
      // Positive control: the proposals are real and open, and alice (superadmin) has them to decide.
      for (const id of proposals) {
        expect((await u.client('alice').call<{ proposal: { id: string; status: string } }>('proposal_get', { id })).proposal).toMatchObject({ id, status: 'open' });
      }
      const alicesToday = (await allToday(u.client('alice'), 200)).flatMap((p) => p.items.map((i) => i.id));
      expect(alicesToday).toEqual(expect.arrayContaining(proposals));
      const after = await today(bob, { limit: 3 });
      expect(strip(after)).toBe(strip(before));
      const pagesAfter = await allToday(bob, 3);
      const text = JSON.stringify(pagesAfter);
      noLeak(text, 'today pages');
      for (const id of proposals) expect(text, id).not.toContain(id);
      // Item for item, in order, on every page; counts and cursor presence per page.
      expect(pagesAfter.map((p) => p.items.map((i) => i.id))).toEqual(pagesBefore.map((p) => p.items.map((i) => i.id)));
      expect(pagesAfter.map(strip)).toEqual(pagesBefore.map(strip));
    },
    'today × thread between two others: the alice-helper → alphabot message is absent': async () => {
      const { u, bob } = env;
      const pages = await allToday(bob, 200);
      const all = pages.flatMap((p) => p.items.map((i) => i.id));
      for (const id of [u.mail.privateRoot.id, u.mail.privateReply.id, u.mail.deniedRoot.id, u.mail.deniedReply.id]) expect(all).not.toContain(id);
      expect(all).toContain(u.mail.deniedRootReply.id);
    },
    'today × ext-carol / erin: both → not_found (unknown op); carol’s message to bob is listed for bob (he is the recipient)': async () => {
      const { u, bob } = env;
      const unknown = await u.client('ext-carol').raw('no_such_op', {});
      for (const who of ['ext-carol', 'erin'] as const) {
        const r = await u.client(who).raw('today', {});
        expect(r.status, who).toBe(404);
        expect(errorOf(r)).toEqual(errorOf(unknown));
      }
      const erin = await u.session('erin');
      expect((await erin.raw('today', {})).status).toBe(404);
      const ids = (await allToday(bob, 200)).flatMap((p) => p.items.map((i) => i.id));
      expect(ids).toContain(u.mail.carolToBob.id);
    },
    'today × mixed Guest dora: no handoff message is listed, counted, ranked or linked': async () => {
      const { h, u } = env;
      const dora = u.client('dora');
      const pages = await allToday(dora, 1);
      const items = pages.flatMap((p) => p.items);
      expect(items.map((i) => i.id)).toEqual([u.mail.studioToDora.id]);
      expect(pages[0]!.counts).toMatchObject({ messages: 1, proposals: 0, total: 1, new_since_visit: 1 });
      expect(items[0]!.related).toBeUndefined();
      const text = JSON.stringify(pages);
      for (const m of [...u.mail.doraReceived, ...u.mail.doraSent]) expect(text).not.toContain(m.id);
      // The 1.20 inbox keeps its surface: dora still has her handoff mail there.
      const inbox = await dora.call<{ messages: { id: string }[] }>('handoff_inbox', {});
      expect(inbox.messages.length).toBeGreaterThan(1);
      // T1 twin (§9.4.1, round 3 N2), as whole HTTP envelopes (status, the API's headers, the whole body including any
      // legacy hint, every continuation; only cursor values masked), the clock held still: dora already has > 50
      // pending Guest messages; more received, unresolved handoff mail (two due within 48 h) changes no byte.
      // A second eligible item of each kind (a studio message to dora, two read marks), so the pages of one below have a
      // continuation that the twin actually follows and compares.
      const studio2 = (await u.client('alice').call<{ message: { id: string } }>('handoff_send', { to: 'dora', title: 'Studio follow-up', body: 'y', space: 'studio' })).message;
      const marked: string[] = [];
      for (const path of ['dora-a.md', 'dora-b.md']) {
        const d = (await u.client('alice').call<{ doc: { id: string } }>('write', { space: 'recipes', path, content: `# ${path}\n`, message: 'seed' })).doc;
        setReadMark(h.core.db, u.principals.dora.id, d.id, 1, h.clock.now());
        marked.push(d.id);
      }
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const session = await u.session('dora');
        const envelopes = async () => ({
          token: await allPageEnvelopes(dora, 'today', {}),
          tokenPaged: await allPageEnvelopes(dora, 'today', { limit: 1 }),
          session: await allPageEnvelopes(session, 'today', { limit: 1 }),
          recents: await allPageEnvelopes(dora, 'recents', {}),
          recentsPaged: await allPageEnvelopes(dora, 'recents', { limit: 1 }),
        });
        const before = await envelopes();
        for (let i = 0; i < 6; i++) {
          const m = (await u.client('alice').call<{ message: { id: string } }>('handoff_send', { to: 'dora', title: `Extra for dora ${i}`, body: 'x', space: 'handoff' })).message;
          if (i < 2) setMessageMeta(h.core.db, m.id, { options: null, due_at: h.clock.now() + 3 * 60 * MIN });
        }
        expect(await envelopes()).toEqual(before);
        for (const e of Object.values(before).flat()) {
          expect(e.status).toBe(200);
          expect(e).not.toHaveProperty('body.handoff');
        }
        expect(before.token).toHaveLength(1);
        expect(JSON.stringify(before.token[0]!.body)).toContain(u.mail.studioToDora.id);
        expect(JSON.stringify(before.token[0]!.body)).toContain(studio2.id);
        for (const id of marked) expect(JSON.stringify(before.recents)).toContain(id);
        // A continuation is followed and compared: each page-of-one read is two envelopes, the first with a cursor.
        for (const [k, pages] of [['tokenPaged', before.tokenPaged], ['session', before.session], ['recentsPaged', before.recentsPaged]] as const) {
          expect(pages, k).toHaveLength(2);
          expect((pages[0]!.body as { result: { next_cursor?: string } }).result.next_cursor, k).toBe('<cursor>');
          expect((pages[1]!.body as { result: { next_cursor?: string } }).result.next_cursor, k).toBeUndefined();
        }
      } finally {
        vi.useRealTimers();
      }
      // T1 (§9.4.1, round 3 N2) proper — none versus many: a world built without dora's received handoff population is
      // copied (every common row keeps its id), then only the original gets it (> 50 unresolved, the older ones
      // `received`, two due within 48 h, and the studio message's link to one of them). With the clock held still,
      // every new view of dora's — and the related links — is equal across the two worlds; her legacy inbox is checked
      // only against each world's own mail (it legitimately differs).
      await noneVersusMany();
    },
    'today × old-indexer: its message to bob stays listed; a call with its token → 401': async () => {
      const { u, bob } = env;
      const ids = (await allToday(bob, 200)).flatMap((p) => p.items.map((i) => i.id));
      expect(ids).toContain(u.mail.indexerToBob.id);
      expect((await u.client('old-indexer').raw('today', {})).status).toBe(401);
    },
    'space_pin × proj-beta: proj-beta ≡ RANDOM slug; before:proj-beta ≡ before:RANDOM': async () => {
      const { h, u, bob } = env;
      expect(missingShape(await bob.raw('space_pin', { space: 'proj-beta', pinned: true }))).toBe(missingShape(await bob.raw('space_pin', { space: 'no-such-x', pinned: true })));
      // bob pinned proj-beta while he could read it; the grant is then revoked.
      u.grant('proj-beta', 'bob', 'read');
      await bob.call('space_pin', { space: 'proj-beta', pinned: true });
      removeGrant(h.core, { spaceId: u.spaces['proj-beta'].id, scope: 'space', subjectType: 'principal', subjectId: u.principals.bob.id });
      // The primary target is a space bob reads and has pinned (proj-alpha), so the call reaches the anchor check.
      expect(pinsOf((await bob.call<{ spaces: SpaceOut[] }>('spaces', {})).spaces)).toContainEqual(['proj-alpha', 1]);
      const viaBeta = await bob.raw('space_pin', { space: 'proj-alpha', pinned: true, before: 'proj-beta' });
      expect(viaBeta.status).toBe(400);
      expect(errorOf(viaBeta).code).toBe('invalid_input');
      expect(viaBeta.text).toContain('not one of your pinned spaces');
      expect(missingShape(viaBeta)).toBe(missingShape(await bob.raw('space_pin', { space: 'proj-alpha', pinned: true, before: 'no-such-x' })));
      const spaces = await bob.raw('spaces', {});
      noLeak(spaces, 'spaces');
      // The refused anchors changed nothing.
      expect(pinsOf((spaces.body as { ok: true; result: { spaces: SpaceOut[] } }).result.spaces)).toEqual([['proj-alpha', 1], ['old-space', 2], ['handoff', 3]]);
    },
    'space_pin × ext-carol / erin: not_found': async () => {
      const { u } = env;
      for (const who of ['ext-carol', 'erin'] as const) {
        const r = await u.client(who).raw('space_pin', { space: 'handoff', pinned: true });
        expect(r.status, who).toBe(404);
        expect(errorOf(r).code).toBe('not_found');
      }
    },
    'space_pin × old-indexer: 401': async () => {
      const { u } = env;
      expect((await u.client('old-indexer').raw('space_pin', { space: 'proj-alpha', pinned: true })).status).toBe(401);
    },
    'recents × proj-beta: never listed': async () => {
      const { h, u, bob } = env;
      setReadMark(h.core.db, u.principals.bob.id, u.docs.beta.plain.doc.id, 1, h.clock.now());
      setReadMark(h.core.db, u.principals.bob.id, u.docs.privateDoc, 1, h.clock.now());
      setReadMark(h.core.db, u.principals.bob.id, u.docs.teamHidden, 1, h.clock.now());
      const r = await bob.raw('recents', { limit: 20 });
      noLeak(r, 'recents');
      expect((r.body as { ok: true; result: RecentsOut }).result.items.map((i) => i.doc.id)).toEqual([u.docs.alphaReadme, u.docs.oldDoc]);
    },
    'recents × thread between two others: message documents never listed': async () => {
      const { h, u, bob } = env;
      for (const m of [u.mail.privateRoot, u.mail.deniedRootReply, u.mail.carolToBob]) setReadMark(h.core.db, u.principals.bob.id, m.id, m.rev, h.clock.now());
      const r = await bob.call<RecentsOut>('recents', { limit: 20 });
      expect(r.items.map((i) => i.doc.id)).toEqual([u.docs.alphaReadme, u.docs.oldDoc]);
    },
    'recents × ext-carol / erin: not_found': async () => {
      const { u } = env;
      for (const who of ['ext-carol', 'erin'] as const) {
        const c = u.client(who);
        const r = await c.raw('recents', {});
        expect(r.status, who).toBe(404);
        // The unknown-op answer itself (status, code, text, body), not just its status.
        expect(missingShape(r), who).toBe(missingShape(await c.raw('no_such_op', {})));
      }
      const erin = await u.session('erin');
      expect(missingShape(await erin.raw('recents', { limit: 3 })), 'erin (session)').toBe(missingShape(await erin.raw('no_such_op', {})));
    },
    'recents × old-indexer: 401': async () => {
      const { u } = env;
      expect((await u.client('old-indexer').raw('recents', {})).status).toBe(401);
    },
    'additive fields × ops-admin: spaces output byte-identical to 1.20': async () => {
      const { h, u } = env;
      const before = await u.client('ops-admin').raw('spaces', {});
      expect(before.status).toBe(200);
      h.core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(u.spaces['proj-alpha'].id, u.principals['ops-admin'].id);
      h.core.db.prepare('INSERT INTO space_pins (principal_id, space_id, ord) VALUES (?, ?, 1)').run(u.principals['ops-admin'].id, u.spaces['proj-alpha'].id);
      const after = await u.client('ops-admin').raw('spaces', {});
      expect(after.text).toBe(before.text);
      for (const f of NEW_FIELDS) expect(after.text).not.toContain(`"${f}"`);
      // Against the 1.20 reference projection (not only another 1.21 response): the same bytes, with a home and a pin.
      const fresh = h.core.db.prepare('SELECT * FROM principals WHERE id = ?').get(u.principals['ops-admin'].id) as PrincipalRow;
      const reference = spaces120(contextFor(h.core, withCuratorFlag(h.core, toAuthenticated(fresh))));
      expect(reference.spaces.length).toBeGreaterThan(0);
      expect(JSON.stringify((after.body as { ok: true; result: unknown }).result)).toBe(JSON.stringify(reference));
      h.core.db.prepare('UPDATE principals SET home_space_id = NULL WHERE id = ?').run(u.principals['ops-admin'].id);
      // bob-helper (plain agent): spaces stays an unknown op.
      expect((await u.client('bob-helper').raw('spaces', {})).status).toBe(404);
    },
    'additive fields × home_of: never another principal’s home for bob; for alice only from adminPrincipalList': async () => {
      const { h, u, bob } = env;
      const db = h.core.db;
      db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(u.spaces['proj-alpha'].id, u.principals['bob-helper'].id);
      db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(u.spaces['proj-beta'].id, u.principals.gammabot.id);
      const mine = (await bob.call<{ spaces: SpaceOut[] }>('spaces', {})).spaces;
      expect(mine.filter((s) => s.kind || s.home_of)).toEqual([]);
      db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(u.spaces.recipes.id, u.principals.bob.id);
      u.grant('recipes', 'bob', 'read');
      const again = (await bob.call<{ spaces: SpaceOut[] }>('spaces', {})).spaces;
      expect(again.filter((s) => s.kind).map((s) => [s.slug, s.home_of])).toEqual([['recipes', 'bob']]);
      const list = await u.client('alice').call<{ principals: { name: string; home_space: string | null }[] }>('admin_principal_list', { include_disabled: true });
      const expected = list.principals.filter((p) => p.home_space).map((p) => [p.home_space, p.name]);
      const hers = (await u.client('alice').call<{ spaces: SpaceOut[] }>('spaces', {})).spaces.filter((s) => s.kind).map((s) => [s.slug, s.home_of]);
      expect(hers.sort()).toEqual(expected.sort());
      for (const p of ['bob-helper', 'gammabot', 'bob'] as const) db.prepare('UPDATE principals SET home_space_id = NULL WHERE id = ?').run(u.principals[p].id);
    },
  } satisfies Record<string, () => Promise<void>>;

  /** Last: the first one archives old-space. */
  const archiveCells = {
    'today × old-space: after archiving, its message and proposal leave and counts drop': async () => {
      const { u, bob } = env;
      const before = (await allToday(bob, 200)).flatMap((p) => p.items.map((i) => i.id));
      const counts = (await today(bob)).counts;
      expect(before).toEqual(expect.arrayContaining([u.mail.oldSpaceToBob.id, u.docs.oldProposal]));
      u.archiveOldSpace();
      const after = await today(bob);
      expect(after.items.map((i) => i.id)).not.toContain(u.mail.oldSpaceToBob.id);
      expect(after.items.map((i) => i.id)).not.toContain(u.docs.oldProposal);
      expect(after.counts.messages).toBe(counts.messages - 1);
      expect(after.counts.proposals).toBe(counts.proposals - 1);
      expect(after.counts.total).toBe(counts.total - 2);
    },
    'space_pin × old-space: the pin is kept in storage and not listed; the other pins stay dense 1..n': async () => {
      const { h, u, bob } = env;
      const pins = pinsOf((await bob.call<{ spaces: SpaceOut[] }>('spaces', {})).spaces);
      expect(pins).toEqual([['proj-alpha', 1], ['handoff', 2]]);
      expect(listPins(h.core.db, u.principals.bob.id).map((p) => p.space_id)).toContain(u.spaces['old-space'].id);
    },
    'recents × old-space: marks there are not listed after archiving': async () => {
      const { u, bob } = env;
      const r = await bob.call<RecentsOut>('recents', { limit: 20 });
      expect(r.items.map((i) => i.doc.id)).toEqual([u.docs.alphaReadme]);
    },
  } satisfies Record<string, () => Promise<void>>;

  return { env, setup, teardown, cells, archiveCells, noLeak, today, strip, allToday };
}
