// space_pin, recents and the 1.21 `spaces` fields (spec §9.2, §9.3.2, §9.3.3), the §9.4 matrix cells of today,
// space_pin, recents and the spaces fields (on the W1 world, test/helpers/uiworld.ts), the human-caller walk of these
// ops, a T1-style differential (bob's and dora's answers before and after hidden content is added), and
// curation_unsorted_list's output against the 1.20 handler after the extraction of `unsortedRows`.
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { removeGrant, setGrant } from '../../src/core/grants.js';
import { createGroup, setGroupMembers } from '../../src/core/groups.js';
import { contextFor, visibleDocsIn, visibleProtectedPaths, visibleSpaces, type AccessContext, type DocumentView } from '../../src/core/guard.js';
import { newId } from '../../src/core/ids.js';
import { agentsMdOf } from '../../src/core/revisions.js';
import { allPrincipals, createPrincipal } from '../../src/core/principals.js';
import { createSpace, setArchived } from '../../src/core/spaces.js';
import { issueToken, toAuthenticated, withCuratorFlag } from '../../src/core/tokens.js';
import { CORE_TOOLS } from '../../src/ops/orient.js';
import { getOp, outputJsonSchema } from '../../src/ops/registry.js';
import { listPins } from '../../src/store/pins.js';
import { insertProposal } from '../../src/store/proposals.js';
import { setMessageMeta } from '../../src/store/messagemeta.js';
import { setReadMark } from '../../src/store/readmarks.js';
import type { PrincipalRow, Role, SpaceRow } from '../../src/store/types.js';
import { makeClient, type Client, type RawResponse } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes } from '../helpers/twin.js';
import { buildUiWorld, missingShape, type UiWorld } from '../helpers/uiworld.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NEW_FIELDS = ['kind', 'home_of', 'pinned', 'pin_order'];
const SPACE_KEYS_120 = ['slug', 'name', 'description', 'role', 'review_mode', 'executable', 'inbox', 'ttl_days', 'protected_paths', 'archived', 'agents_md'];

interface SpaceOut {
  slug: string;
  kind?: 'home';
  home_of?: string;
  pinned?: true;
  pin_order?: number;
  archived?: true;
}
interface RecentItem {
  doc: { id: string; space: string; path: string; title: string; rev: number; updated_at: number };
  read_rev: number;
  read_at: number;
  new_revisions: number;
}
interface RecentsOut {
  items: RecentItem[];
  next_cursor?: string;
}
interface TodayOut {
  now: number;
  visit: { visit_at: number | null; prev_visit_at: number | null };
  counts: { messages: number; proposals: number; unsorted: number; total: number; new_since_visit: number };
  items: { id: string; kind: string; age_ms: number; related?: unknown[] }[];
  next_cursor?: string;
}

/** The 1.20 `spaces` output schema (src/ops/agent/spaces.ts at 72b3c29); dev/test servers emit outputs through it. */
const Spaces120 = z.object({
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
function spaces120(ctx: AccessContext) {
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

const errorOf = (r: RawResponse): { code: string; message: string } => (r.body as { ok: false; error: { code: string; message: string } }).error;
const pinsOf = (spaces: SpaceOut[]) =>
  spaces
    .filter((s) => s.pinned)
    .sort((a, b) => a.pin_order! - b.pin_order!)
    .map((s) => [s.slug, s.pin_order]);

// --- a small world: alice, the fixture agents, a person bob ------------------------------------------------------

interface Small {
  h: Harness;
  w: World;
  bob: PrincipalRow;
  b: Client;
  grant(space: SpaceRow, who: PrincipalRow, role: Role, target?: { path?: string; docId?: string }): void;
  ungrant(space: SpaceRow, who: PrincipalRow, target?: { path?: string; docId?: string }): void;
  spaces(c?: Client): Promise<SpaceOut[]>;
  person(name: string): { row: PrincipalRow; client: Client };
}

let small: Harness | undefined;
afterEach(async () => {
  await small?.close();
  small = undefined;
});

async function smallWorld(): Promise<Small> {
  const h = await startHarness();
  small = h;
  const w = buildWorld(h);
  const core = h.core;
  const alice = w.principals.alice;
  const target = (space: SpaceRow, who: PrincipalRow, t?: { path?: string; docId?: string }) => ({
    spaceId: space.id,
    scope: (t?.docId ? 'doc' : t?.path ? 'path' : 'space') as 'doc' | 'path' | 'space',
    pathPrefix: t?.path ?? null,
    docId: t?.docId ?? null,
    subjectType: 'principal' as const,
    subjectId: who.id,
  });
  const person = (name: string) => {
    const row = createPrincipal(core, { name, kind: 'human', trust: 'trusted', password: `pins-test-${name}-password` }, alice.id);
    return { row, client: makeClient('rest', h, issueToken(core, row.id, { label: name, createdBy: alice.id }).token) };
  };
  const bob = person('bob');
  const s: Small = {
    h,
    w,
    bob: bob.row,
    b: bob.client,
    grant: (space, who, role, t) => void setGrant(core, { ...target(space, who, t), role }, alice.id),
    ungrant: (space, who, t) => void removeGrant(core, target(space, who, t)),
    spaces: async (c = bob.client) => (await c.call<{ spaces: SpaceOut[] }>('spaces', {})).spaces,
    person,
  };
  s.grant(w.spaces.shared, bob.row, 'write');
  s.grant(w.spaces['proj-alpha'], bob.row, 'write');
  s.grant(w.spaces.handoff, bob.row, 'write');
  return s;
}

describe('space_pin (§9.3.2)', () => {
  it('returns only a receipt {space, pinned}, takes no request_id, and is a person-only REST write', async () => {
    const s = await smallWorld();
    expect(await s.b.call('space_pin', { space: 'shared', pinned: true })).toEqual({ space: 'shared', pinned: true });
    expect(await s.b.call('space_pin', { space: 'shared', pinned: true })).toEqual({ space: 'shared', pinned: true });
    const withId = await s.b.raw('space_pin', { space: 'shared', pinned: true, request_id: 'req-12345678' });
    expect(withId.status).toBe(400);
    expect(errorOf(withId).code).toBe('invalid_input');
    expect(s.h.core.db.prepare("SELECT count(*) AS n FROM idempotency").get()).toEqual({ n: 0 });
    const op = getOp('space_pin')!;
    expect({ effect: op.effect, requires: op.requires, expose: op.expose }).toEqual({ effect: 'write', requires: 'human', expose: ['rest'] });
    expect(Object.keys((op.input as unknown as { shape: Record<string, unknown> }).shape).sort()).toEqual(['before', 'pinned', 'space']);
    expect(await s.b.call('space_pin', { space: 'shared', pinned: false })).toEqual({ space: 'shared', pinned: false });
    // Nothing is replayed, so nothing claims replay: the explicit opt-out, and OpenAPI does not advertise idempotency.
    expect({ idempotent: op.idempotent, replay: op.replay }).toEqual({ idempotent: false, replay: false });
    const bobToken = issueToken(s.h.core, s.bob.id, { label: 'bob openapi', createdBy: s.w.principals.alice.id }).token;
    const oa = await fetch(`${s.h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${bobToken}` } });
    const post = ((await oa.json()) as { paths: Record<string, { post: Record<string, unknown> }> }).paths['/api/v1/ops/space_pin']!.post;
    expect(post['x-brain-effect']).toBe('write');
    expect(post['x-brain-idempotent']).toBe(false);
  });

  it('spaces shows pinned and a dense pin_order; before places the pin, re-pinning moves it, unpinning closes the gap', async () => {
    const s = await smallWorld();
    await s.b.call('space_pin', { space: 'shared', pinned: true });
    await s.b.call('space_pin', { space: 'handoff', pinned: true });
    await s.b.call('space_pin', { space: 'proj-alpha', pinned: true, before: 'handoff' });
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1], ['proj-alpha', 2], ['handoff', 3]]);
    await s.b.call('space_pin', { space: 'shared', pinned: true });
    expect(pinsOf(await s.spaces())).toEqual([['proj-alpha', 1], ['handoff', 2], ['shared', 3]]);
    await s.b.call('space_pin', { space: 'handoff', pinned: false });
    expect(pinsOf(await s.spaces())).toEqual([['proj-alpha', 1], ['shared', 2]]);
    // Not pinned: neither field.
    const handoff = (await s.spaces()).find((x) => x.slug === 'handoff')!;
    expect(handoff.pinned).toBeUndefined();
    expect(handoff.pin_order).toBeUndefined();
    // Pins are bob's own: alice's spaces show none of them.
    expect(pinsOf(await s.spaces(s.w.client('alice')))).toEqual([]);
  });

  it('an invisible space ≡ a missing slug; every refused `before` is the same invalid_input (missing, unpinned, invisible, revoked pin, itself)', async () => {
    const s = await smallWorld();
    const beta = await s.b.raw('space_pin', { space: 'proj-beta', pinned: true });
    const random = await s.b.raw('space_pin', { space: 'no-such-space', pinned: true });
    expect(beta.status).toBe(404);
    expect(missingShape(beta)).toBe(missingShape(random));
    // bob pins proj-beta while he may read it, then loses the grant: the stored pin is kept but hidden.
    s.grant(s.w.spaces['proj-beta'], s.bob, 'read');
    await s.b.call('space_pin', { space: 'proj-beta', pinned: true });
    await s.b.call('space_pin', { space: 'shared', pinned: true });
    s.ungrant(s.w.spaces['proj-beta'], s.bob);
    expect(listPins(s.h.core.db, s.bob.id).map((p) => p.space_id)).toContain(s.w.spaces['proj-beta'].id);
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1]]);
    const shapes = [];
    for (const before of ['proj-beta', 'no-such-space', 'handoff', 'recipes', 'proj-alpha']) {
      shapes.push(missingShape(await s.b.raw('space_pin', { space: 'proj-alpha', pinned: true, before })));
    }
    expect(new Set(shapes).size).toBe(1);
    expect(shapes[0]).toContain('invalid_input');
    expect(shapes[0]).toContain('not one of your pinned spaces');
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1]]);
    // The visible neighbour works.
    await s.b.call('space_pin', { space: 'proj-alpha', pinned: true, before: 'shared' });
    expect(pinsOf(await s.spaces())).toEqual([['proj-alpha', 1], ['shared', 2]]);
    // An unpin with a refused `before` is the same invalid_input and removes nothing; a valid anchor is accepted.
    for (const before of ['proj-beta', 'no-such-space', 'handoff', 'proj-alpha']) {
      const r = await s.b.raw('space_pin', { space: 'proj-alpha', pinned: false, before });
      expect(missingShape(r), before).toBe(shapes[0]);
    }
    expect(pinsOf(await s.spaces())).toEqual([['proj-alpha', 1], ['shared', 2]]);
    expect(await s.b.call('space_pin', { space: 'proj-alpha', pinned: false, before: 'shared' })).toEqual({ space: 'proj-alpha', pinned: false });
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1]]);
  });

  it('archiving a pinned space hides the pin (kept in storage) and the others stay dense; the superadmin still sees her archived pin', async () => {
    const s = await smallWorld();
    const alice = s.w.principals.alice;
    const old = createSpace(s.h.core, { slug: 'old-space', name: 'Old space' }, alice.id);
    s.grant(old, s.bob, 'admin');
    for (const space of ['shared', 'old-space', 'handoff']) await s.b.call('space_pin', { space, pinned: true });
    await s.w.client('alice').call('space_pin', { space: 'old-space', pinned: true });
    setArchived(s.h.core, old, true, alice.id);
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1], ['handoff', 2]]);
    expect(listPins(s.h.core.db, s.bob.id)).toHaveLength(3);
    expect(missingShape(await s.b.raw('space_pin', { space: 'old-space', pinned: false }))).toBe(missingShape(await s.b.raw('space_pin', { space: 'no-such-space', pinned: false })));
    const aliceSpaces = await s.spaces(s.w.client('alice'));
    expect(aliceSpaces.find((x) => x.slug === 'old-space')).toMatchObject({ archived: true, pinned: true, pin_order: 1 });
  });

  it('a read-only person may pin (space_pin is an own-record write); agents and Guests get the unknown-operation answer', async () => {
    const s = await smallWorld();
    const reader = s.person('rita');
    s.grant(s.w.spaces.shared, reader.row, 'read');
    expect(await reader.client.call('space_pin', { space: 'shared', pinned: true })).toEqual({ space: 'shared', pinned: true });
    expect(await reader.client.raw('write', { space: 'shared', path: 'x.md', content: 'x', message: 'm' })).toMatchObject({ status: 404 });
    const guest = s.person('gina');
    s.grant(s.w.spaces.handoff, guest.row, 'guest');
    const unknown = await s.w.client('alphabot').raw('no_such_op', {});
    for (const c of [s.w.client('alphabot'), s.w.client('alice-assistant'), guest.client]) {
      for (const op of ['space_pin', 'today', 'recents']) {
        const r = await c.raw(op, op === 'space_pin' ? { space: 'handoff', pinned: true } : {});
        expect(r.status, op).toBe(404);
        expect(errorOf(r)).toEqual(errorOf(unknown));
      }
    }
  });
});

describe('spaces: kind, home_of, pinned, pin_order (§9.2)', () => {
  it('the home rule: bob’s own home is named; another principal’s home is a plain space for bob; the superadmin sees every assigned home', async () => {
    const s = await smallWorld();
    const core = s.h.core;
    const alice = s.w.principals.alice;
    const bobHome = createSpace(core, { slug: 'bob-home', name: 'Bob home' }, alice.id);
    const helperHome = createSpace(core, { slug: 'helper-home', name: 'Helper home' }, alice.id);
    s.grant(bobHome, s.bob, 'admin');
    s.grant(helperHome, s.bob, 'read');
    core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(bobHome.id, s.bob.id);
    core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(helperHome.id, s.w.principals['alice-helper'].id);
    const mine = await s.spaces();
    expect(mine.find((x) => x.slug === 'bob-home')).toMatchObject({ kind: 'home', home_of: 'bob' });
    const other = mine.find((x) => x.slug === 'helper-home')!;
    expect(other.kind).toBeUndefined();
    expect(other.home_of).toBeUndefined();
    expect(mine.filter((x) => x.kind === 'home')).toHaveLength(1);
    const hers = await s.spaces(s.w.client('alice'));
    expect(hers.find((x) => x.slug === 'bob-home')).toMatchObject({ kind: 'home', home_of: 'bob' });
    expect(hers.find((x) => x.slug === 'helper-home')).toMatchObject({ kind: 'home', home_of: 'alice-helper' });
    // A delegated admin person (no superadmin) also names homes from the admin projection, only among visible spaces.
    const olga = s.person('olga');
    core.db.prepare('UPDATE principals SET can_admin = 1 WHERE id = ?').run(olga.row.id);
    s.grant(helperHome, olga.row, 'read');
    const olgas = await s.spaces(olga.client);
    expect(olgas.find((x) => x.slug === 'helper-home')).toMatchObject({ kind: 'home', home_of: 'alice-helper' });
    expect(olgas.find((x) => x.slug === 'bob-home')).toBeUndefined();
  });

  it('values only for people: an admin-capable agent’s output is byte-identical with or without a home and stored pins; a plain agent has no spaces op and 19 REST / 18 MCP tools', async () => {
    const s = await smallWorld();
    const core = s.h.core;
    s.w.fullSet('alphabot');
    const before = await s.w.client('alphabot').raw('spaces', {});
    expect(before.status).toBe(200);
    core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(s.w.spaces['proj-alpha'].id, s.w.principals.alphabot.id);
    core.db.prepare('INSERT INTO space_pins (principal_id, space_id, ord) VALUES (?, ?, 1)').run(s.w.principals.alphabot.id, s.w.spaces.shared.id);
    const after = await s.w.client('alphabot').raw('spaces', {});
    expect(after.text).toBe(before.text);
    for (const sp of (after.body as { ok: true; result: { spaces: Record<string, unknown>[] } }).result.spaces) {
      for (const k of Object.keys(sp)) expect(SPACE_KEYS_120, k).toContain(k);
    }
    // The schema lists the optional fields (schema change for admin agents, §9.0.3).
    const schema = JSON.stringify(outputJsonSchema(getOp('spaces')!));
    for (const f of NEW_FIELDS) expect(schema).toContain(f);
    // Plain agent: spaces stays an unknown op; its tool lists keep their names.
    const plain = s.w.client('betabot');
    const unknown = await plain.raw('no_such_op', {});
    const sp = await plain.raw('spaces', {});
    expect(sp.status).toBe(404);
    expect(errorOf(sp)).toEqual(errorOf(unknown));
    const res = await fetch(`${s.h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${s.w.tokens.betabot}` } });
    const rest = Object.keys(((await res.json()) as { paths: Record<string, unknown> }).paths)
      .filter((p) => p.startsWith('/api/v1/ops/'))
      .map((p) => p.slice('/api/v1/ops/'.length))
      .sort();
    expect(rest).toEqual([...CORE_TOOLS].sort());
    expect(rest).toHaveLength(19);
    const transport = new StreamableHTTPClientTransport(new URL(`${s.h.url}/mcp/v1`), { requestInit: { headers: { authorization: `Bearer ${s.w.tokens.betabot}` } } });
    const sdk = new SdkClient({ name: 'brain-test', version: '0.0.0' });
    await sdk.connect(transport);
    const mcp = (await sdk.listTools()).tools.map((t) => t.name).sort();
    await sdk.close();
    expect(mcp).toEqual([...CORE_TOOLS].filter((n) => n !== 'handoff_recipients').sort());
  });
});

describe('recents (§9.3.3)', () => {
  it('own marks only, newest read first, with new_revisions from the public history; trashed, unreadable, message, too-old and Guest-space documents are omitted', async () => {
    const s = await smallWorld();
    const core = s.h.core;
    const db = core.db;
    const alice = s.w.principals.alice;
    const now = () => s.h.clock.now();
    const write = async (space: string, path: string, content: string) =>
      (await s.w.client('alice').call<{ doc: { id: string; rev: number } }>('write', { space, path, content, message: 'm' })).doc;
    const a = await write('shared', 'a.md', '# A\n');
    const b = await write('shared', 'b.md', '# B\n');
    const trashed = await write('shared', 'trash.md', '# Trash\n');
    const denied = await write('proj-alpha', 'secret/x.md', '# Secret\n');
    const beta = await write('proj-beta', 'beta.md', '# Beta\n');
    const old = await write('shared', 'old.md', '# Old\n');
    const msg = (await s.w.client('alphabot').call<{ message: { id: string; rev: number } }>('handoff_send', { to: 'bob', title: 'A message', body: 'x' })).message;
    setReadMark(db, s.bob.id, a.id, 1, now() - 3 * MIN);
    setReadMark(db, s.bob.id, b.id, 1, now() - 2 * MIN);
    for (const d of [trashed, denied, beta]) setReadMark(db, s.bob.id, d.id, 1, now() - MIN);
    setReadMark(db, s.bob.id, msg.id, msg.rev, now());
    setReadMark(db, s.bob.id, old.id, 1, now() - 181 * DAY);
    // alice's marks are hers.
    setReadMark(db, alice.id, a.id, 1, now());
    await s.w.client('alice').call('write', { space: 'shared', path: 'a.md', content: '# A\n\nv2\n', expected_rev: 1, message: 'v2' });
    await s.w.client('alice').call('write', { space: 'shared', path: 'a.md', content: '# A\n\nv3\n', expected_rev: 2, message: 'v3' });
    await s.w.client('alice').call('delete', { id: trashed.id });
    s.grant(s.w.spaces['proj-alpha'], s.bob, 'none', { path: 'secret/' });
    const r = await s.b.call<RecentsOut>('recents', {});
    expect(r.items.map((i) => i.doc.id)).toEqual([b.id, a.id]);
    expect(r.items[1]).toMatchObject({ doc: { id: a.id, space: 'shared', path: 'a.md', title: 'A', rev: 3 }, read_rev: 1, new_revisions: 2 });
    expect(r.items[0]).toMatchObject({ read_rev: 1, new_revisions: 0 });
    expect(r.next_cursor).toBeUndefined();
    // Paging with a cursor over the eligible list only.
    const p1 = await s.b.call<RecentsOut>('recents', { limit: 1 });
    expect(p1.items.map((i) => i.doc.id)).toEqual([b.id]);
    const p2 = await s.b.call<RecentsOut>('recents', { limit: 1, cursor: p1.next_cursor });
    expect(p2.items.map((i) => i.doc.id)).toEqual([a.id]);
    expect(p2.next_cursor).toBeUndefined();
    expect((await s.b.raw('recents', { limit: 21 })).status).toBe(400);
    // A space that became message-only for bob: his mark there is not listed, even for a document in his own folder
    // (committed before he was a recipient there, so no message envelope) that he can still read by id.
    const desk = createSpace(core, { slug: 'desk', name: 'Desk', inbox: true }, alice.id);
    const inDesk = await write('desk', 'bob/notes.md', '# Desk notes\n');
    s.grant(desk, s.bob, 'write');
    setReadMark(db, s.bob.id, inDesk.id, 1, now());
    expect((await s.b.call<RecentsOut>('recents', {})).items.map((i) => i.doc.id)).toEqual([inDesk.id, b.id, a.id]);
    s.grant(desk, s.bob, 'guest');
    expect((await s.b.raw('read', { id: inDesk.id })).status).toBe(200);
    expect((await s.b.call<RecentsOut>('recents', {})).items.map((i) => i.doc.id)).toEqual([b.id, a.id]);
    // alice never sees bob's marks.
    expect((await s.w.client('alice').call<RecentsOut>('recents', {})).items.map((i) => i.doc.id)).toEqual([a.id]);
  });
});

describe('recents and pins: T2-style revocation (live cursors, group revocation)', () => {
  it('a live recents cursor resumed after a revocation continues over the new eligible list: the revoked document is absent', async () => {
    const s = await smallWorld();
    const db = s.h.core.db;
    const now = () => s.h.clock.now();
    const docs: string[] = [];
    for (let i = 0; i < 5; i++) {
      docs.push((await s.w.client('alice').call<{ doc: { id: string } }>('write', { space: 'proj-alpha', path: `r/d${i}.md`, content: `# D${i}\n`, message: 'm' })).doc.id);
      setReadMark(db, s.bob.id, docs[i]!, 1, now() - (10 - i) * MIN);
    }
    // Newest read first: d4, d3 | d2, d1 | d0.
    const p1 = await s.b.call<RecentsOut>('recents', { limit: 2 });
    expect(p1.items.map((i) => i.doc.id)).toEqual([docs[4], docs[3]]);
    const p2 = await s.b.call<RecentsOut>('recents', { limit: 2, cursor: p1.next_cursor });
    expect(p2.items.map((i) => i.doc.id)).toEqual([docs[2], docs[1]]);
    // A document not yet returned is denied: page 2's cursor resumes without it.
    s.grant(s.w.spaces['proj-alpha'], s.bob, 'none', { docId: docs[0]! });
    const p3 = await s.b.call<RecentsOut>('recents', { limit: 2, cursor: p2.next_cursor });
    expect(p3.items).toEqual([]);
    expect(p3.next_cursor).toBeUndefined();
    // A document already returned is denied: page 1's cursor resumes at offset 2 of d4, d2, d1.
    s.grant(s.w.spaces['proj-alpha'], s.bob, 'none', { docId: docs[3]! });
    const again = await s.b.call<RecentsOut>('recents', { limit: 2, cursor: p1.next_cursor });
    expect(again.items.map((i) => i.doc.id)).toEqual([docs[1]]);
    expect(again.next_cursor).toBeUndefined();
    expect(JSON.stringify([p3, again])).not.toContain(docs[0]!);
    expect(JSON.stringify(again)).not.toContain(docs[3]!);
  });

  it('group revocation: marks and pins of a space granted through a group are no longer listed; the pin is kept in storage, the others stay dense', async () => {
    const s = await smallWorld();
    const core = s.h.core;
    const alice = s.w.principals.alice;
    const lab = createSpace(core, { slug: 'lab', name: 'Lab' }, alice.id);
    const group = createGroup(core, 'lab-readers', 'Lab readers', alice.id);
    setGroupMembers(core, group, [s.bob.id], alice.id);
    setGrant(core, { spaceId: lab.id, scope: 'space', pathPrefix: null, docId: null, role: 'read', subjectType: 'group', subjectId: group.id }, alice.id);
    const inLab = (await s.w.client('alice').call<{ doc: { id: string } }>('write', { space: 'lab', path: 'x.md', content: '# Lab doc\n', message: 'm' })).doc.id;
    const inShared = (await s.w.client('alice').call<{ doc: { id: string } }>('write', { space: 'shared', path: 'y.md', content: '# Shared doc\n', message: 'm' })).doc.id;
    setReadMark(core.db, s.bob.id, inShared, 1, s.h.clock.now() - MIN);
    setReadMark(core.db, s.bob.id, inLab, 1, s.h.clock.now());
    for (const space of ['shared', 'lab', 'handoff']) await s.b.call('space_pin', { space, pinned: true });
    expect((await s.b.call<RecentsOut>('recents', {})).items.map((i) => i.doc.id)).toEqual([inLab, inShared]);
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1], ['lab', 2], ['handoff', 3]]);
    setGroupMembers(core, group, [], alice.id);
    const r = await s.b.raw('recents', {});
    expect((r.body as { ok: true; result: RecentsOut }).result.items.map((i) => i.doc.id)).toEqual([inShared]);
    expect(r.text).not.toContain(inLab);
    expect(r.text).not.toContain('Lab doc');
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1], ['handoff', 2]]);
    expect(listPins(core.db, s.bob.id).map((p) => p.space_id)).toContain(lab.id);
    // The hidden pin is not an anchor either.
    expect(errorOf(await s.b.raw('space_pin', { space: 'shared', pinned: true, before: 'lab' })).code).toBe('invalid_input');
    // Restored membership: both come back.
    setGroupMembers(core, group, [s.bob.id], alice.id);
    expect((await s.b.call<RecentsOut>('recents', {})).items.map((i) => i.doc.id)).toEqual([inLab, inShared]);
    expect(pinsOf(await s.spaces())).toEqual([['shared', 1], ['lab', 2], ['handoff', 3]]);
  });
});

describe('curation_unsorted_list after the extraction of unsortedRows', () => {
  // The 1.20 handler body, verbatim apart from its context: the operation's output must stay byte-identical.
  function legacy(ctx: AccessContext, input: { space?: string; older_than_days?: number; author?: string; offset?: number; limit?: number }, docSummary: (c: AccessContext, d: DocumentView) => string | null) {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const now = ctx.core.now();
    const names = new Map(allPrincipals(ctx.core).map((p) => [p.id, p.name]));
    const ageDays = (ms: number): number => Math.max(0, Math.floor((now - ms) / DAY_MS));
    const olderThan = (ms: number, days: number): boolean => ms <= now - days * DAY_MS;
    const rows: { slug: string; doc: DocumentView }[] = [];
    for (const { space } of visibleSpaces(ctx)) {
      if (space.archived_at !== null) continue;
      if (input.space !== undefined && space.slug !== input.space) continue;
      for (const doc of visibleDocsIn(ctx, space, 'unsorted/', false)) {
        if (input.older_than_days !== undefined && !olderThan(doc.created_at, input.older_than_days)) continue;
        if (input.author !== undefined && names.get(doc.created_by ?? '') !== input.author) continue;
        rows.push({ slug: space.slug, doc });
      }
    }
    rows.sort((a, b) => a.doc.created_at - b.doc.created_at || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) || (a.doc.path < b.doc.path ? -1 : 1));
    const perSpace = new Map<string, { space: string; count: number; oldest: { path: string; id: string; created_at: string; age_days: number } }>();
    for (const { slug, doc } of rows) {
      const s = perSpace.get(slug);
      if (s) s.count++;
      else perSpace.set(slug, { space: slug, count: 1, oldest: { path: doc.path, id: doc.id, created_at: new Date(doc.created_at).toISOString(), age_days: ageDays(doc.created_at) } });
    }
    const offset = input.offset ?? 0;
    const limit = input.limit ?? 100;
    const page = rows.slice(offset, offset + limit);
    return {
      items: page.map(({ slug, doc }) => ({
        space: slug,
        path: doc.path,
        id: doc.id,
        title: doc.title,
        summary: docSummary(ctx, doc),
        author: names.get(doc.created_by ?? '') ?? null,
        last_author: doc.author_name,
        created_at: new Date(doc.created_at).toISOString(),
        age_days: ageDays(doc.created_at),
      })),
      spaces: [...perSpace.values()].sort((a, b) => (a.space < b.space ? -1 : a.space > b.space ? 1 : 0)),
      totals: { items: rows.length, older_than_14d: rows.filter((r) => olderThan(r.doc.created_at, 14)).length },
      ...(offset + limit < rows.length && offset + limit <= 100000 ? { next_offset: offset + limit } : {}),
    };
  }

  it('equals the 1.20 handler for every filter, for a curator agent and the superadmin', async () => {
    const s = await smallWorld();
    const core = s.h.core;
    const { docSummary } = await import('../../src/ops/agent/curation.js');
    const notes: [string, string, number, 'alice' | 'alice-assistant'][] = [
      ['shared', 'unsorted/one.md', 20, 'alice'],
      ['shared', 'unsorted/two.md', 3, 'alice-assistant'],
      ['recipes', 'unsorted/soup.md', 40, 'alice-assistant'],
      ['recipes', 'unsorted/bread.md', 14, 'alice'],
      ['proj-beta', 'unsorted/beta.md', 30, 'alice'],
      ['shared', 'sorted/not-unsorted.md', 50, 'alice'],
    ];
    for (const [space, path, age, by] of notes) {
      const d = (await s.w.client(by).call<{ doc: { id: string } }>('write', { space, path, content: `---\nsummary: Note ${path}\n---\n# ${path}\n\nBody of ${path}.\n`, message: 'seed' })).doc;
      core.db.prepare('UPDATE documents SET created_at = ? WHERE id = ?').run(core.now() - age * DAY, d.id);
    }
    const inputs = [{}, { older_than_days: 14 }, { older_than_days: 0 }, { space: 'shared' }, { space: 'proj-beta' }, { author: 'alice' }, { limit: 1 }, { offset: 1, limit: 2 }];
    for (const who of ['alice', 'alice-assistant'] as const) {
      const row = s.w.principals[who];
      for (const input of inputs) {
        const got = await s.w.client(who).call('curation_unsorted_list', input);
        const fresh = core.db.prepare('SELECT * FROM principals WHERE id = ?').get(row.id) as PrincipalRow;
        const ctx = contextFor(core, withCuratorFlag(core, toAuthenticated(fresh)));
        expect(JSON.stringify(got), `${who} ${JSON.stringify(input)}`).toBe(JSON.stringify(legacy(ctx, input, docSummary)));
      }
    }
  });
});

// --- the §9.4 matrix cells of W2's ops (W1's world) -----------------------------------------------------------------

describe('matrix on the W1 world: today, space_pin, recents, spaces fields', () => {
  let h: Harness;
  let u: UiWorld;
  let bob: Client;
  const noLeak = (r: RawResponse | string, where: string): void => {
    const lower = (typeof r === 'string' ? r : r.text).toLowerCase();
    for (const m of u.hiddenForBob()) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 12)}`).toBe(false);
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

  beforeAll(async () => {
    h = await startHarness();
    u = await buildUiWorld(h);
    bob = u.client('bob');
    // bob's pins and read marks, seeded before old-space is archived (last cells of this block).
    for (const space of ['proj-alpha', 'old-space', 'handoff']) await bob.call('space_pin', { space, pinned: true });
    setReadMark(h.core.db, u.principals.bob.id, u.docs.oldDoc, 1, h.clock.now() - 2 * MIN);
    setReadMark(h.core.db, u.principals.bob.id, u.docs.alphaReadme, 1, h.clock.now() - MIN);
  }, 240_000);
  afterAll(async () => {
    await h?.close();
  });

  it('today × proj-beta: no item; counts and cursor presence unchanged by proj-beta proposals', async () => {
    const before = await today(bob, { limit: 3 });
    noLeak(JSON.stringify(before), 'today');
    expect(before.items.some((i) => i.id === u.docs.gammaProposal)).toBe(false);
    for (let i = 0; i < 4; i++) {
      await u.client('gammabot').call('write', { space: 'proj-beta', path: `review/extra-${i}.md`, content: `# Extra ${u.canary.gammaWord}\n`, message: 'proposal' });
    }
    const after = await today(bob, { limit: 3 });
    expect(strip(after)).toBe(strip(before));
  });

  it('today × thread between two others: the alice-helper → alphabot message is absent', async () => {
    const pages = await allToday(bob, 200);
    const all = pages.flatMap((p) => p.items.map((i) => i.id));
    for (const id of [u.mail.privateRoot.id, u.mail.privateReply.id, u.mail.deniedRoot.id, u.mail.deniedReply.id]) expect(all).not.toContain(id);
    expect(all).toContain(u.mail.deniedRootReply.id);
  });

  it('today × ext-carol / erin: both → not_found (unknown op); carol’s message to bob is listed for bob (he is the recipient)', async () => {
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
  });

  it('today × mixed Guest dora: no handoff message is listed, counted, ranked or linked', async () => {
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
  });

  it('today × old-indexer: its message to bob stays listed; a call with its token → 401', async () => {
    const ids = (await allToday(bob, 200)).flatMap((p) => p.items.map((i) => i.id));
    expect(ids).toContain(u.mail.indexerToBob.id);
    expect((await u.client('old-indexer').raw('today', {})).status).toBe(401);
  });

  it('space_pin × proj-beta: proj-beta ≡ RANDOM slug; before:proj-beta ≡ before:RANDOM', async () => {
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
  });

  it('space_pin × ext-carol / erin: not_found', async () => {
    for (const who of ['ext-carol', 'erin'] as const) {
      const r = await u.client(who).raw('space_pin', { space: 'handoff', pinned: true });
      expect(r.status, who).toBe(404);
      expect(errorOf(r).code).toBe('not_found');
    }
  });

  it('space_pin × old-indexer: 401', async () => {
    expect((await u.client('old-indexer').raw('space_pin', { space: 'proj-alpha', pinned: true })).status).toBe(401);
  });

  it('recents × proj-beta: never listed', async () => {
    setReadMark(h.core.db, u.principals.bob.id, u.docs.beta.plain.doc.id, 1, h.clock.now());
    setReadMark(h.core.db, u.principals.bob.id, u.docs.privateDoc, 1, h.clock.now());
    setReadMark(h.core.db, u.principals.bob.id, u.docs.teamHidden, 1, h.clock.now());
    const r = await bob.raw('recents', { limit: 20 });
    noLeak(r, 'recents');
    expect((r.body as { ok: true; result: RecentsOut }).result.items.map((i) => i.doc.id)).toEqual([u.docs.alphaReadme, u.docs.oldDoc]);
  });

  it('recents × thread between two others: message documents never listed', async () => {
    for (const m of [u.mail.privateRoot, u.mail.deniedRootReply, u.mail.carolToBob]) setReadMark(h.core.db, u.principals.bob.id, m.id, m.rev, h.clock.now());
    const r = await bob.call<RecentsOut>('recents', { limit: 20 });
    expect(r.items.map((i) => i.doc.id)).toEqual([u.docs.alphaReadme, u.docs.oldDoc]);
  });

  it('recents × ext-carol / erin: not_found', async () => {
    for (const who of ['ext-carol', 'erin'] as const) expect((await u.client(who).raw('recents', {})).status, who).toBe(404);
  });

  it('recents × old-indexer: 401', async () => {
    expect((await u.client('old-indexer').raw('recents', {})).status).toBe(401);
  });

  it('additive fields × ops-admin: spaces output byte-identical to 1.20', async () => {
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
  });

  it('additive fields × home_of: never another principal’s home for bob; for alice only from adminPrincipalList', async () => {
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
  });

  it('human-caller walk as bob (today, space_pin, recents, spaces): addressed ≡ missing, broad free of canaries', async () => {
    const hidden = {
      space: 'proj-beta',
      paths: [u.docs.beta.paths.secret, u.docs.beta.paths.plain],
      docIds: [u.docs.beta.secret.doc.id, u.docs.beta.plain.doc.id, u.docs.gammaNote],
      proposalIds: [u.docs.gammaProposal],
      queries: [u.canary.beta.body],
    };
    for (const name of ['today', 'space_pin', 'recents', 'spaces']) {
      const op = getOp(name)!;
      expect(op.isolation.kind, name).toBe('inputs');
      if (op.isolation.kind !== 'inputs') continue;
      const { addressed, broad } = op.isolation.build(hidden);
      for (const a of addressed) expect(missingShape(await bob.raw(name, a.input)), `${name} ${JSON.stringify(a.input)}`).toBe(missingShape(await bob.raw(name, a.missing)));
      for (const input of broad) {
        const r = await bob.raw(name, input);
        expect(r.status, name).toBe(200);
        noLeak(r, name);
      }
    }
  });

  it('T1 (W2 ops): > 2,000 hidden open proposals in a space bob administers in part, an all-hidden first batch, and gammabot work change nothing for bob', async () => {
    const before = { today: await allToday(bob, 2), recents: await bob.call('recents', {}), spaces: await bob.call('spaces', {}) };
    const db = h.core.db;
    const hash = (db.prepare('SELECT content_hash FROM proposals LIMIT 1').get() as { content_hash: string }).content_hash;
    const now = h.clock.now();
    db.transaction(() => {
      for (let i = 0; i < 2100; i++) {
        insertProposal(db, {
          id: newId(now),
          space_id: u.spaces['proj-alpha'].id,
          doc_id: null,
          path: `private/p-${i}.md`,
          base_rev: 0,
          content_hash: hash,
          message: `hidden ${u.canary.privateWord}`,
          author_id: u.principals.alphabot.id,
          author_trust: 'limited',
          status: 'open',
          created_at: now,
          decided_by: null,
          decided_at: null,
          decision_note: null,
          result_seq: null,
        });
      }
    })();
    await u.client('gammabot').call('write', { space: 'proj-beta', path: 'gamma/more.md', content: `# More ${u.canary.gammaWord}\n`, message: 'more' });
    const after = { today: await allToday(bob, 2), recents: await bob.call('recents', {}), spaces: await bob.call('spaces', {}) };
    expect(after.today.map(strip)).toEqual(before.today.map(strip));
    expect(after.recents).toEqual(before.recents);
    expect(after.spaces).toEqual(before.spaces);
    noLeak(JSON.stringify(after), 'differential');
    // counts.total = items over all pages.
    expect(after.today[0]!.counts.total).toBe(after.today.flatMap((p) => p.items).length);
    // alice, who sees private/, does get them (positive control: the rows are real and decidable).
    expect((await today(u.client('alice'), { limit: 1 })).counts.proposals).toBeGreaterThanOrEqual(2100);
  }, 120_000);

  it('T5 (W2 ops): bob’s pins and visit are his: alice, ops-admin and bob-helper never see them; mark_visit:false writes nothing', async () => {
    const db = h.core.db;
    expect(db.prepare('SELECT count(*) AS n FROM visits WHERE principal_id = ?').get(u.principals.bob.id)).toEqual({ n: 0 });
    await today(bob);
    expect(db.prepare('SELECT count(*) AS n FROM visits WHERE principal_id = ?').get(u.principals.bob.id)).toEqual({ n: 0 });
    const s = await u.session('bob');
    const v = await s.call<{ visit: { visit_at: number } }>('today', { mark_visit: true });
    // The session and bob's own token are the same person.
    expect((await today(bob)).visit).toEqual(v.visit);
    expect((await u.client('alice').call<{ visit: unknown }>('today', {})).visit).toEqual({ visit_at: null, prev_visit_at: null });
    const aliceSpaces = (await u.client('alice').call<{ spaces: SpaceOut[] }>('spaces', {})).spaces;
    expect(aliceSpaces.filter((x) => x.pinned)).toEqual([]);
    for (const who of ['ops-admin', 'bob-helper'] as const) {
      for (const op of ['today', 'recents', 'space_pin']) expect((await u.client(who).raw(op, {})).status, `${who} ${op}`).toBe(404);
    }
    const audits = db.prepare("SELECT detail FROM audit WHERE principal_id = ? AND op IN ('today', 'recents', 'space_pin') AND outcome = 'ok'").all(u.principals.bob.id) as { detail: string }[];
    expect(audits.length).toBeGreaterThan(0);
    for (const a of audits) expect(Object.keys(JSON.parse(a.detail) as object).sort()).toEqual(['contract', 'route']);
  });

  it('today × old-space: after archiving, its message and proposal leave and counts drop', async () => {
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
  });

  it('space_pin × old-space: the pin is kept in storage and not listed; the other pins stay dense 1..n', async () => {
    const pins = pinsOf((await bob.call<{ spaces: SpaceOut[] }>('spaces', {})).spaces);
    expect(pins).toEqual([['proj-alpha', 1], ['handoff', 2]]);
    expect(listPins(h.core.db, u.principals.bob.id).map((p) => p.space_id)).toContain(u.spaces['old-space'].id);
  });

  it('recents × old-space: marks there are not listed after archiving', async () => {
    const r = await bob.call<RecentsOut>('recents', { limit: 20 });
    expect(r.items.map((i) => i.doc.id)).toEqual([u.docs.alphaReadme]);
  });
});
