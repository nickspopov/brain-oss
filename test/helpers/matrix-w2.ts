// The §9.4 matrix cells of W2's ops (today, space_pin, recents, the 1.21 `spaces` fields) on the W1 world
// (test/helpers/uiworld.ts), shared by test/server/pins-recents.test.ts (W2, where they were written) and
// test/server/ui-v2-isolation.test.ts (W1's matrix): both files run these very checks, each on its own world built by
// `setup()`. `cells` run in order on one world; `archiveCells` run last (the first archives old-space).
import { expect, vi } from 'vitest';
import { z } from 'zod';
import { removeGrant } from '../../src/core/grants.js';
import { contextFor, visibleProtectedPaths, visibleSpaces, type AccessContext } from '../../src/core/guard.js';
import { agentsMdOf } from '../../src/core/revisions.js';
import { toAuthenticated, withCuratorFlag } from '../../src/core/tokens.js';
import { listPins } from '../../src/store/pins.js';
import { setMessageMeta } from '../../src/store/messagemeta.js';
import { setReadMark } from '../../src/store/readmarks.js';
import type { PrincipalRow } from '../../src/store/types.js';
import type { Client, RawResponse } from './clients/index.js';
import { startHarness, type Harness } from './harness.js';
import { allPageEnvelopes } from './twin.js';
import { buildUiWorld, missingShape, type UiWorld } from './uiworld.js';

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

  /** In this order, on one world, before `archiveCells`. */
  const cells = {
    'today × proj-beta: no item; counts and cursor presence unchanged by proj-beta proposals': async () => {
      const { u, bob } = env;
      const before = await today(bob, { limit: 3 });
      noLeak(JSON.stringify(before), 'today');
      expect(before.items.some((i) => i.id === u.docs.gammaProposal)).toBe(false);
      for (let i = 0; i < 4; i++) {
        await u.client('gammabot').call('write', { space: 'proj-beta', path: `review/extra-${i}.md`, content: `# Extra ${u.canary.gammaWord}\n`, message: 'proposal' });
      }
      const after = await today(bob, { limit: 3 });
      expect(strip(after)).toBe(strip(before));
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
      for (const who of ['ext-carol', 'erin'] as const) expect((await u.client(who).raw('recents', {})).status, who).toBe(404);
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
