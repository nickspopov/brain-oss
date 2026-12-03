// today (spec §6.1–6.4, §9.3.1): every rule of the three sources, the order and tie-breaks, aging and paging, the
// leave/stay table, handled_week and the visit marker. Worlds are small and built per test (fixtures.ts + a person
// bob); ages are set by moving the rows' own times (changed_at, created_at) directly, as the clock cannot run backwards.
import { afterEach, describe, expect, it } from 'vitest';
import { addGroupMember, createGroup, setGroupMembers } from '../../src/core/groups.js';
import { contextFor } from '../../src/core/guard.js';
import { createPrincipal } from '../../src/core/principals.js';
import { createSpace, setArchived, updateSpaceSettings } from '../../src/core/spaces.js';
import { relatedOf } from '../../src/core/today.js';
import { issueToken, toAuthenticated } from '../../src/core/tokens.js';
import { insertItemLinks } from '../../src/store/itemlinks.js';
import { setMessageMeta } from '../../src/store/messagemeta.js';
import { getVisit } from '../../src/store/visits.js';
import type { PrincipalRow, Role, SpaceRow } from '../../src/store/types.js';
import { removeGrant, setGrant } from '../../src/core/grants.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

interface Item {
  kind: 'message' | 'proposal' | 'unsorted';
  id: string;
  bucket: string;
  t: number;
  age_ms: number;
  old: boolean;
  title: string;
  space: string;
  from?: string;
  snippet?: string;
  status?: string;
  rev?: number;
  due_at?: number;
  options?: string[];
  related?: { kind: string; id: string; title: string }[];
  proposal?: { doc_id?: string; path: string; human_required: boolean; stale: boolean; diff_lines?: string[] };
  unsorted?: { count: number; oldest_days: number; spaces: { slug: string; name: string; home_of?: string }[]; spaces_more: number };
}
interface TodayOut {
  now: number;
  visit: { visit_at: number | null; prev_visit_at: number | null };
  counts: { messages: number; proposals: number; unsorted: number; total: number; new_since_visit: number };
  items: Item[];
  next_cursor?: string;
  handled_week: { messages: number; proposals: number; last?: { kind: string; id: string; title: string; decision: string; at: number } };
}
interface Msg {
  id: string;
  rev: number;
  path: string;
}

interface Ctx {
  h: Harness;
  w: World;
  bob: PrincipalRow;
  /** bob's REST client (his own token: a person). */
  b: Client;
  as(name: 'alice' | 'alice-helper' | 'alphabot' | 'betabot' | 'alice-assistant'): Client;
  send(from: 'alice' | 'alice-helper' | 'alphabot' | 'betabot', to: string, title: string, extra?: Record<string, unknown>): Promise<Msg>;
  propose(path: string, content: string, opts?: { space?: string; base_rev?: number; by?: 'alphabot' | 'alice-helper' }): Promise<string>;
  write(space: string, path: string, content: string, by?: 'alice' | 'alphabot', expectedRev?: number): Promise<{ id: string; rev: number }>;
  grant(space: SpaceRow, who: PrincipalRow, role: Role, target?: { path?: string; docId?: string }): void;
  msgAt(id: string, t: number): void;
  propAt(id: string, t: number): void;
  docCreatedAt(id: string, t: number): void;
  today(input?: Record<string, unknown>): Promise<TodayOut>;
  now(): number;
}

let open: Harness | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function setup(opts: { curator?: boolean; env?: Record<string, string> } = {}): Promise<Ctx> {
  const h = await startHarness(opts.env ? { env: opts.env } : {});
  open = h;
  const w = buildWorld(h);
  const core = h.core;
  const alice = w.principals.alice;
  const bob = createPrincipal(core, { name: 'bob', kind: 'human', trust: 'trusted', password: 'today-test-bob-password-1' }, alice.id);
  const token = issueToken(core, bob.id, { label: 'bob test', createdBy: alice.id }).token;
  const grant = (space: SpaceRow, who: PrincipalRow, role: Role, target?: { path?: string; docId?: string }) =>
    setGrant(
      core,
      {
        spaceId: space.id,
        scope: target?.docId ? 'doc' : target?.path ? 'path' : 'space',
        pathPrefix: target?.path ?? null,
        docId: target?.docId ?? null,
        role,
        subjectType: 'principal',
        subjectId: who.id,
      },
      alice.id,
    );
  grant(w.spaces.handoff, bob, 'write');
  grant(w.spaces['proj-alpha'], bob, 'read');
  grant(w.spaces['proj-alpha'], bob, 'admin', { path: 'team/' });
  if (opts.curator) addGroupMember(core, w.groups.curators, bob.id, alice.id);
  // alphabot and alice-helper propose through the `propose` operation (outside the agent core).
  w.fullSet('alphabot', 'alice-helper');
  const b = makeClient('rest', h, token);
  const ctx: Ctx = {
    h,
    w,
    bob,
    b,
    as: (name) => w.client(name),
    async send(from, to, title, extra = {}) {
      return (await w.client(from).call<{ message: Msg }>('handoff_send', { to, title, body: `${title}.`, ...extra })).message;
    },
    async propose(path, content, o = {}) {
      const r = await w.client(o.by ?? 'alphabot').call<{ proposal: { id: string } }>('propose', {
        space: o.space ?? 'proj-alpha',
        path,
        content,
        message: `proposal ${path}`,
        ...(o.base_rev !== undefined ? { base_rev: o.base_rev } : {}),
      });
      return r.proposal.id;
    },
    async write(space, path, content, by = 'alphabot', expectedRev) {
      const r = await w.client(by).call<{ doc: { id: string; rev: number } }>('write', {
        space,
        path,
        content,
        message: `seed ${path}`,
        ...(expectedRev !== undefined ? { expected_rev: expectedRev } : {}),
      });
      return { id: r.doc.id, rev: r.doc.rev };
    },
    grant,
    msgAt: (id, t) => void core.db.prepare('UPDATE handoff_messages SET changed_at = ? WHERE doc_id = ?').run(t, id),
    propAt: (id, t) => void core.db.prepare('UPDATE proposals SET created_at = ? WHERE id = ?').run(t, id),
    docCreatedAt: (id, t) => void core.db.prepare('UPDATE documents SET created_at = ? WHERE id = ?').run(t, id),
    today: (input = {}) => b.call<TodayOut>('today', input),
    now: () => h.clock.now(),
  };
  return ctx;
}

const ids = (o: TodayOut): string[] => o.items.map((i) => i.id);

async function allPages(c: Ctx, input: Record<string, unknown>): Promise<{ pages: TodayOut[]; items: Item[] }> {
  const pages: TodayOut[] = [];
  let cursor: string | undefined;
  do {
    const page = await c.today({ ...input, ...(cursor ? { cursor } : {}) });
    pages.push(page);
    cursor = page.next_cursor;
  } while (cursor !== undefined);
  return { pages, items: pages.flatMap((p) => p.items) };
}

describe('§6.1 S1: messages to you', () => {
  it('lists an unresolved message to bob with the messageOut fields; not mail between others, nor answers to his own mail', async () => {
    const c = await setup();
    const m = await c.send('alphabot', 'bob', 'Deploy window', { body: 'Can we deploy at noon?\nThanks.' });
    await c.send('alphabot', 'alice-helper', 'Between two others');
    const mine = (await c.b.call<{ message: Msg }>('handoff_send', { to: 'alphabot', title: 'Question from bob', body: 'Q.' })).message;
    await c.as('alphabot').call('handoff_ack', { id: mine.id, expected_rev: mine.rev, status: 'done', note: 'answered' });
    const t = await c.today();
    expect(ids(t)).toEqual([m.id]);
    const it0 = t.items[0]!;
    expect(it0).toMatchObject({ kind: 'message', bucket: 'messages', title: 'Deploy window', space: 'handoff', from: 'alphabot', status: 'new', rev: m.rev, old: false });
    expect(it0.snippet).toBe('Can we deploy at noon? Thanks.');
    expect(it0.due_at).toBeUndefined();
    expect(t.counts).toMatchObject({ messages: 1, proposals: 0, unsorted: 0, total: 1 });
  });

  it('a message acknowledged as received still waits; done and declined leave', async () => {
    const c = await setup();
    const a = await c.send('alphabot', 'bob', 'Received only');
    const d = await c.send('alphabot', 'bob', 'Will be done');
    const x = await c.send('alphabot', 'bob', 'Will be declined');
    await c.b.call('handoff_ack', { id: a.id, expected_rev: a.rev, status: 'received' });
    await c.b.call('handoff_ack', { id: d.id, expected_rev: d.rev, status: 'done' });
    await c.b.call('handoff_ack', { id: x.id, expected_rev: x.rev, status: 'declined', note: 'no' });
    const t = await c.today();
    expect(ids(t)).toEqual([a.id]);
    expect(t.items[0]!.status).toBe('received');
  });

  it('excludes mail in a space where bob is message-only (Guest), before counts, ranks and new_since_visit; his ordinary inbox stays', async () => {
    const c = await setup();
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const studio = createSpace(core, { slug: 'studio', name: 'Studio', inbox: true }, alice.id);
    // bob: a Guest in handoff (message-only there) and a writer in studio.
    // The space-level grant changes from write to guest (same key).
    c.grant(c.w.spaces.handoff, c.bob, 'guest');
    c.grant(studio, c.bob, 'write');
    c.grant(studio, c.w.principals.alphabot, 'write');
    const guestMail: Msg[] = [];
    for (let i = 0; i < 3; i++) guestMail.push(await c.send('alphabot', 'bob', `Guest-space mail ${i}`, { space: 'handoff' }));
    setMessageMeta(core.db, guestMail[0]!.id, { options: null, due_at: c.now() + HOUR });
    const ordinary = await c.send('alphabot', 'bob', 'Studio mail', { space: 'studio' });
    // The 1.20 inbox still shows the Guest-space mail (unchanged surface).
    const inbox = await c.b.call<{ messages: { id: string }[] }>('handoff_inbox', {});
    expect(inbox.messages.map((m) => m.id)).toEqual(expect.arrayContaining(guestMail.map((m) => m.id)));
    const t = await c.today({ mark_visit: true });
    expect(ids(t)).toEqual([ordinary.id]);
    expect(t.counts).toMatchObject({ messages: 1, total: 1, new_since_visit: 1 });
    expect(t.items.some((i) => i.bucket === 'due')).toBe(false);
  });

  it('related: links to a readable document and a visible message are resolved; links into a message-only space, hidden or trashed targets are dropped with no remnant', async () => {
    const c = await setup();
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const studio = createSpace(core, { slug: 'studio', name: 'Studio', inbox: true }, alice.id);
    c.grant(studio, c.bob, 'write');
    c.grant(studio, c.w.principals.alphabot, 'write');
    const readable = await c.write('proj-alpha', 'readme.md', '# Alpha readme\n');
    const hidden = await c.write('proj-alpha', 'private/x.md', '# Private x\n');
    const trashed = await c.write('proj-alpha', 'trash-me.md', '# Trashed target\n');
    c.grant(c.w.spaces['proj-alpha'], c.bob, 'none', { path: 'private/' });
    // An envelope-less document in bob's handoff folder, committed while bob was not a recipient there: as a Guest he
    // can read it by id, never list it.
    removeGrant(core, { spaceId: c.w.spaces.handoff.id, scope: 'space', subjectType: 'principal', subjectId: c.bob.id });
    const report = await c.write('handoff', 'bob/report.md', '# Report\n', 'alice');
    c.grant(c.w.spaces.handoff, c.bob, 'guest');
    const handoffMsg = await c.send('alphabot', 'bob', 'In the Guest space', { space: 'handoff' });
    const studioPeer = await c.send('alphabot', 'bob', 'Earlier studio note', { space: 'studio' });
    const src = await c.send('alphabot', 'bob', 'With links', { space: 'studio' });
    insertItemLinks(core.db, src.id, [
      { kind: 'message', id: handoffMsg.id },
      { kind: 'doc', id: report.id },
      { kind: 'doc', id: hidden.id },
    ]);
    const src2 = await c.send('alphabot', 'bob', 'With good links', { space: 'studio' });
    insertItemLinks(core.db, src2.id, [
      { kind: 'doc', id: readable.id },
      { kind: 'doc', id: trashed.id },
      { kind: 'doc', id: studioPeer.id },
    ]);
    expect((await c.b.raw('read', { id: report.id })).status).toBe(200);
    // Before it is trashed the target is resolved (positive control), then it is dropped with no remnant.
    expect((await c.today()).items.find((i) => i.id === src2.id)!.related!.map((r) => r.id)).toEqual([readable.id, trashed.id, studioPeer.id]);
    await c.as('alice').call('delete', { id: trashed.id });
    const t = await c.today();
    expect(JSON.stringify(t)).not.toContain(trashed.id);
    expect(JSON.stringify(t)).not.toContain('Trashed target');
    const bad = t.items.find((i) => i.id === src.id)!;
    expect(bad.related).toBeUndefined();
    expect(JSON.stringify(t)).not.toContain(handoffMsg.id);
    expect(JSON.stringify(t)).not.toContain(report.id);
    const good = t.items.find((i) => i.id === src2.id)!;
    expect(good.related).toEqual([
      { kind: 'doc', id: readable.id, title: 'Alpha readme' },
      { kind: 'message', id: studioPeer.id, title: 'Earlier studio note' },
    ]);
  });

  it('options and due_at come only from the message meta of that row; a due time later than 48 h stays in its bucket and keeps due_at', async () => {
    const c = await setup();
    const a = await c.send('alphabot', 'bob', 'Due tomorrow at noon 12:00, urgent');
    const b = await c.send('alphabot', 'bob', 'Due next week');
    const due = c.now() + 5 * DAY;
    setMessageMeta(c.h.core.db, b.id, { options: ['Yes', 'No'], due_at: due });
    const t = await c.today();
    const ia = t.items.find((i) => i.id === a.id)!;
    const ib = t.items.find((i) => i.id === b.id)!;
    expect(ia.due_at).toBeUndefined();
    expect(ia.bucket).toBe('messages');
    expect(ib).toMatchObject({ bucket: 'messages', options: ['Yes', 'No'] });
    expect(ib.due_at).toBe(due);
  });
});

describe('§6.1 S2: proposals you can decide', () => {
  it('lists an open proposal on a path bob administers, a creation without doc_id; not his own, not where he lacks admin', async () => {
    const c = await setup();
    const doc = await c.write('proj-alpha', 'team/plan.md', '# Team plan\n\nOne.\n');
    const onDoc = await c.propose('team/plan.md', '# Team plan\n\nTwo.\n', { base_rev: doc.rev });
    const creation = await c.propose('team/new.md', '# New page\n');
    await c.propose('readme.md', '# Readme proposal\n');
    // bob's own proposal under team/ (he is admin there): never listed.
    await c.b.call('propose', { space: 'proj-alpha', path: 'team/own.md', content: '# Own\n', message: 'mine' });
    const t = await c.today();
    expect(new Set(ids(t))).toEqual(new Set([onDoc, creation]));
    const pd = t.items.find((i) => i.id === onDoc)!;
    expect(pd).toMatchObject({ kind: 'proposal', bucket: 'proposals', title: 'Team plan', space: 'proj-alpha', from: 'alphabot' });
    expect(pd.proposal).toMatchObject({ doc_id: doc.id, path: 'team/plan.md', human_required: false, stale: false, diff_lines: ['-One.', '+Two.'] });
    const pc = t.items.find((i) => i.id === creation)!;
    expect(pc.proposal!.doc_id).toBeUndefined();
    expect(pc.title).toBe('new');
    expect(t.counts).toMatchObject({ proposals: 2, total: 2 });
  });

  it('archived target space, deleted target document: the proposal is not listed; a stale one stays with stale: true', async () => {
    const c = await setup();
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const other = createSpace(core, { slug: 'other', name: 'Other' }, alice.id);
    c.grant(other, c.bob, 'admin');
    c.grant(other, c.w.principals.alphabot, 'write');
    const inOther = await c.propose('x.md', '# X\n', { space: 'other' });
    const d1 = await c.write('proj-alpha', 'team/gone.md', '# Gone\n');
    const onGone = await c.propose('team/gone.md', '# Gone v2\n', { base_rev: d1.rev });
    const d2 = await c.write('proj-alpha', 'team/moving.md', '# Moving\n');
    const stale = await c.propose('team/moving.md', '# Moving v2\n', { base_rev: d2.rev });
    expect(new Set(ids(await c.today()))).toEqual(new Set([inOther, onGone, stale]));
    setArchived(core, other, true, alice.id);
    await c.as('alice').call('delete', { id: d1.id });
    await c.write('proj-alpha', 'team/moving.md', '# Moving, edited\n', 'alphabot', d2.rev);
    const t = await c.today();
    expect(ids(t)).toEqual([stale]);
    expect(t.items[0]!.proposal!.stale).toBe(true);
  });

  it('diff_lines is all or nothing: ≤ 6 changed lines each ≤ 200 code points, else absent', async () => {
    const c = await setup();
    c.grant(c.w.spaces['proj-alpha'], c.w.principals['alice-helper'], 'write');
    const base = await c.write('proj-alpha', 'team/d.md', 'a\nb\nc\nd\ne\nf\ng\nh\n');
    const six = await c.propose('team/d.md', 'A\nB\nC\nd\ne\nf\ng\nh\n', { base_rev: base.rev });
    const seven = await c.propose('team/d.md', 'A\nB\nC\nD\ne\nf\ng\nh\n', { base_rev: base.rev, by: 'alice-helper' });
    const b2 = await c.write('proj-alpha', 'team/long.md', 'short\n');
    const long = await c.propose('team/long.md', `${'ж'.repeat(205)}\n`, { base_rev: b2.rev });
    const t = await c.today();
    expect(t.items.find((i) => i.id === six)!.proposal!.diff_lines).toEqual(['-a', '-b', '-c', '+A', '+B', '+C']);
    expect(t.items.find((i) => i.id === seven)!.proposal!.diff_lines).toBeUndefined();
    expect(t.items.find((i) => i.id === long)!.proposal!.diff_lines).toBeUndefined();
  });

  it('losing admin on the target and accept, reject or withdraw: the proposal leaves', async () => {
    const c = await setup();
    const p1 = await c.propose('team/a.md', '# A\n');
    const p2 = await c.propose('team/b.md', '# B\n');
    const p3 = await c.propose('team/c.md', '# C\n');
    const p4 = await c.propose('team/d.md', '# D\n');
    const p5 = await c.propose('team/e/x.md', '# E\n');
    expect((await c.today()).counts.proposals).toBe(5);
    await c.b.call('proposal_decide', { id: p1, decision: 'accept' });
    await c.b.call('proposal_decide', { id: p2, decision: 'reject' });
    await c.as('alphabot').call('proposal_withdraw', { id: p3 });
    c.grant(c.w.spaces['proj-alpha'], c.bob, 'read', { path: 'team/e/' });
    const t = await c.today();
    expect(ids(t)).toEqual([p4]);
    expect(p5).toBeTruthy();
  });
});

describe('§6.1 S3: unsorted notes getting old', () => {
  it('only for curators and the superadmin: one aggregated row of notes older than 14 days, spaces capped at 3 with spaces_more', async () => {
    const c = await setup({ curator: true });
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const spaces: SpaceRow[] = [];
    for (const slug of ['s-one', 's-two', 's-three', 's-four']) {
      const s = createSpace(core, { slug, name: slug.toUpperCase() }, alice.id);
      c.grant(s, c.bob, 'write');
      c.grant(s, c.w.principals.alphabot, 'write');
      spaces.push(s);
    }
    const now = c.now();
    // s-two: 3 old notes, s-one and s-four: 2, s-three: 1, plus one fresh note (not counted).
    const plan: [string, number][] = [['s-two', 3], ['s-one', 2], ['s-four', 2], ['s-three', 1]];
    let k = 0;
    for (const [slug, n] of plan) {
      for (let i = 0; i < n; i++) {
        const d = await c.write(slug, `unsorted/note-${k}.md`, `# Note ${k}\n`);
        c.docCreatedAt(d.id, now - (15 + k) * DAY);
        k++;
      }
    }
    await c.write('s-one', 'unsorted/fresh.md', '# Fresh\n');
    const t = await c.today();
    expect(t.items).toHaveLength(1);
    const row = t.items[0]!;
    expect(row).toMatchObject({ kind: 'unsorted', bucket: 'unsorted', old: true, space: 's-two' });
    expect(row.unsorted).toEqual({
      count: 8,
      oldest_days: 22,
      spaces: [
        { slug: 's-two', name: 'S-TWO' },
        { slug: 's-four', name: 'S-FOUR' },
        { slug: 's-one', name: 'S-ONE' },
      ],
      spaces_more: 1,
    });
    expect(t.counts).toMatchObject({ unsorted: 1, total: 1 });
    // A person who is not a curator, with the same access, gets no row.
    const nina = createPrincipal(core, { name: 'nina', kind: 'human', trust: 'trusted', password: 'today-test-nina-password-1' }, alice.id);
    for (const s of spaces) c.grant(s, nina, 'write');
    const ninaClient = makeClient('rest', c.h, issueToken(core, nina.id, { label: 'nina', createdBy: alice.id }).token);
    expect((await ninaClient.call<TodayOut>('today', {})).items).toEqual([]);
  });

  it('the row leaves when no visible note is older than 14 days; opening a note does not remove it', async () => {
    const c = await setup({ curator: true });
    const d = await c.write('shared', 'unsorted/old.md', '# Old note\n', 'alice');
    c.grant(c.w.spaces.shared, c.bob, 'write');
    c.docCreatedAt(d.id, c.now() - 20 * DAY);
    expect((await c.today()).counts.unsorted).toBe(1);
    await c.b.call('read', { id: d.id });
    expect((await c.today()).counts.unsorted).toBe(1);
    // Sorted (moved out of unsorted/): the row leaves.
    await c.b.call('move', { id: d.id, to_path: 'sorted/old.md' });
    expect((await c.today()).counts.unsorted).toBe(0);
  });

  it('home_of on the unsorted row only under the home rule: bob’s own home is named, another principal’s home is a plain space for bob', async () => {
    const c = await setup({ curator: true });
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const bobHome = createSpace(core, { slug: 'bob-home', name: 'Bob home' }, alice.id);
    const helperHome = createSpace(core, { slug: 'helper-home', name: 'Helper home' }, alice.id);
    c.grant(bobHome, c.bob, 'admin');
    c.grant(helperHome, c.bob, 'read');
    c.grant(helperHome, c.w.principals['alice-helper'], 'write');
    core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(bobHome.id, c.bob.id);
    core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(helperHome.id, c.w.principals['alice-helper'].id);
    const a = await c.write('bob-home', 'unsorted/a.md', '# A\n', 'alice');
    const b = await c.write('helper-home', 'unsorted/b.md', '# B\n', 'alice');
    c.docCreatedAt(a.id, c.now() - 20 * DAY);
    c.docCreatedAt(b.id, c.now() - 21 * DAY);
    const row = (await c.today()).items[0]!;
    expect(row.unsorted!.spaces).toEqual([
      { slug: 'bob-home', name: 'Bob home', home_of: 'bob' },
      { slug: 'helper-home', name: 'Helper home' },
    ]);
    // alice (superadmin, admin capability) sees both homes named from the admin projection.
    const ar = (await c.as('alice').call<TodayOut>('today', {})).items.find((i) => i.kind === 'unsorted')!;
    expect(ar.unsorted!.spaces).toEqual(
      expect.arrayContaining([
        { slug: 'bob-home', name: 'Bob home', home_of: 'bob' },
        { slug: 'helper-home', name: 'Helper home', home_of: 'alice-helper' },
      ]),
    );
  });
});

describe('§6.2 order and tie-breaks', () => {
  it('reproduces the mock’s 9-item order: due soon, messages, proposals, old, unsorted', async () => {
    const c = await setup({ curator: true });
    const now = c.now();
    const core = c.h.core;
    const msg = async (title: string, ageMs: number, dueInMs?: number) => {
      const m = await c.send('alphabot', 'bob', title);
      c.msgAt(m.id, now - ageMs);
      if (dueInMs !== undefined) setMessageMeta(core.db, m.id, { options: null, due_at: now + dueInMs });
      return m.id;
    };
    const prop = async (path: string, ageMs: number) => {
      const id = await c.propose(path, `# ${path}\n`);
      c.propAt(id, now - ageMs);
      return id;
    };
    const deploy = await msg('Deploy', 2 * HOUR, 3 * HOUR);
    const boiler = await msg('Boiler service invoice', 1 * DAY, 30 * HOUR);
    const payout = await msg('Payout hold', 2 * HOUR);
    const streaming = await msg('Стриминг', 3 * DAY);
    const notes = await prop('team/notes-for-agents.md', 1 * HOUR);
    const metric = await prop('team/add-metric-c.md', 4 * DAY);
    const oskar = await msg('Oskar', 15 * DAY);
    const scout = await msg('Scout', 26 * DAY);
    c.grant(c.w.spaces.shared, c.bob, 'write');
    const note = await c.write('shared', 'unsorted/old.md', '# Old\n', 'alice');
    c.docCreatedAt(note.id, now - 27 * DAY);
    const t = await c.today();
    expect(ids(t)).toEqual([deploy, boiler, payout, streaming, notes, metric, oskar, scout, 'unsorted']);
    expect(t.items.map((i) => i.bucket)).toEqual(['due', 'due', 'messages', 'messages', 'proposals', 'proposals', 'old', 'old', 'unsorted']);
    expect(t.items.map((i) => i.old)).toEqual([false, false, false, false, false, false, true, true, true]);
    expect(t.counts).toMatchObject({ messages: 6, proposals: 2, unsorted: 1, total: 9 });
    expect(t.items[0]!.age_ms).toBe(t.now - t.items[0]!.t);
  });

  it('an overdue message is due soon whatever its age; old messages and proposals share bucket 4 by t descending', async () => {
    const c = await setup();
    const now = c.now();
    const overdue = await c.send('alphabot', 'bob', 'Overdue and old');
    c.msgAt(overdue.id, now - 30 * DAY);
    setMessageMeta(c.h.core.db, overdue.id, { options: null, due_at: now - HOUR });
    const oldMsg = await c.send('alphabot', 'bob', 'Old message');
    c.msgAt(oldMsg.id, now - 20 * DAY);
    const oldProp = await c.propose('team/old.md', '# Old\n');
    c.propAt(oldProp, now - 16 * DAY);
    const t = await c.today();
    expect(ids(t)).toEqual([overdue.id, oldProp, oldMsg.id]);
    expect(t.items.map((i) => i.bucket)).toEqual(['due', 'old', 'old']);
    expect(t.items[0]!.old).toBe(true);
  });

  it('exactly 14 days is old; an update re-dates a message (t = changed_at)', async () => {
    const c = await setup();
    const now = c.now();
    const m = await c.send('alice', 'bob', 'Edge');
    c.msgAt(m.id, now - 14 * DAY - 1000);
    expect((await c.today()).items[0]!.bucket).toBe('old');
    // alice edits her message: content_rev and changed_at advance, it is not old any more.
    await c.as('alice').call('write', { space: 'handoff', path: m.path, content: '# Edge\n\nEdited.\n', expected_rev: m.rev, message: 'edit' });
    const t = await c.today();
    expect(t.items[0]).toMatchObject({ id: m.id, bucket: 'messages', status: 'new' });
  });

  it('equal keys: message before proposal, then id ascending (also for equal due_at)', async () => {
    const c = await setup();
    const t0 = c.now() - HOUR;
    const p1 = await c.propose('team/p1.md', '# P1\n');
    const p2 = await c.propose('team/p2.md', '# P2\n');
    const m1 = await c.send('alphabot', 'bob', 'M1');
    const m2 = await c.send('alphabot', 'bob', 'M2');
    for (const id of [p1, p2]) c.propAt(id, t0);
    for (const m of [m1, m2]) c.msgAt(m.id, t0);
    const sorted = (a: string[]) => [...a].sort();
    const t = await c.today();
    // Messages bucket before proposals bucket anyway; inside each, id ascending.
    expect(ids(t)).toEqual([...sorted([m1.id, m2.id]), ...sorted([p1, p2])]);
    const d1 = await c.send('alphabot', 'bob', 'D1');
    const d2 = await c.send('alphabot', 'bob', 'D2');
    const due = c.now() + HOUR;
    for (const d of [d2, d1]) setMessageMeta(c.h.core.db, d.id, { options: null, due_at: due });
    expect(ids(await c.today()).slice(0, 2)).toEqual(sorted([d1.id, d2.id]));
  });
});

describe('§6.3 counts and paging', () => {
  it('counts.total = items over all pages; next_cursor iff more; pages concatenate to the single-page order', async () => {
    const c = await setup();
    for (let i = 0; i < 5; i++) await c.send('alphabot', 'bob', `Message ${i}`);
    for (let i = 0; i < 2; i++) await c.propose(`team/p${i}.md`, `# P${i}\n`);
    const whole = await c.today({ limit: 200 });
    expect(whole.next_cursor).toBeUndefined();
    const { pages, items } = await allPages(c, { limit: 3 });
    expect(pages.map((p) => p.items.length)).toEqual([3, 3, 1]);
    expect(pages.map((p) => p.next_cursor !== undefined)).toEqual([true, true, false]);
    expect(items.map((i) => i.id)).toEqual(ids(whole));
    for (const p of pages) expect(p.counts.total).toBe(items.length);
    expect(whole.counts.total).toBe(7);
    // Exactly `limit` items left: no cursor.
    const exact = await c.today({ limit: 7 });
    expect(exact.items).toHaveLength(7);
    expect(exact.next_cursor).toBeUndefined();
    // A cursor is bound to its parameters.
    const bad = await c.b.raw('today', { limit: 4, cursor: pages[0]!.next_cursor });
    expect(bad.status).toBe(400);
  });

  it('a page ends at the last whole item under 256 KB; text is cut at code points', async () => {
    const c = await setup();
    const core = c.h.core;
    const longTitle = (n: number) => `${'€'.repeat(480)} ${n}`;
    const targets: string[] = [];
    for (let i = 0; i < 3; i++) targets.push((await c.write('proj-alpha', `big/t${i}.md`, `---\ntitle: ${longTitle(i)}\n---\nx\n`)).id);
    const body = `${'😀'.repeat(301)} tail`;
    const sent: string[] = [];
    for (let i = 0; i < 60; i++) {
      const m = await c.send('alphabot', 'bob', `${'€'.repeat(190)} ${i}`, { body });
      insertItemLinks(core.db, m.id, targets.map((id) => ({ kind: 'doc' as const, id })));
      sent.push(m.id);
    }
    const r = await c.b.raw<TodayOut>('today', { limit: 200 });
    expect(Buffer.byteLength(r.text, 'utf8')).toBeLessThanOrEqual(256 * 1024);
    const first = (r.body as { ok: true; result: TodayOut }).result;
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items.length).toBeLessThan(60);
    expect(first.next_cursor).toBeDefined();
    for (const it of first.items) {
      expect([...it.snippet!].length).toBe(300);
      expect(Buffer.from(it.snippet!, 'utf8').toString('utf8')).toBe(it.snippet);
      expect(it.snippet!.endsWith('😀')).toBe(true);
      expect(it.related).toHaveLength(3);
    }
    const { items } = await allPages(c, { limit: 200 });
    expect(new Set(items.map((i) => i.id))).toEqual(new Set(sent));
    expect(first.counts.total).toBe(60);
  }, 60_000);
});

describe('§6.4 leave and stay', () => {
  it('messages: a Send-only reply, a read and received keep it; deleting the document, losing the grant or archiving the space removes it', async () => {
    const c = await setup();
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const replied = await c.send('alphabot', 'bob', 'Replied with Send only');
    await c.b.call('handoff_send', { to: 'alphabot', title: 'Re', body: 'On it.', reply_to: replied.id });
    const opened = await c.send('alphabot', 'bob', 'Opened');
    await c.b.call('read', { id: opened.id });
    const deleted = await c.send('alice', 'bob', 'Deleted');
    const denied = await c.send('alphabot', 'bob', 'Denied');
    const archive = createSpace(core, { slug: 'inbox-two', name: 'Inbox two', inbox: true }, alice.id);
    c.grant(archive, c.bob, 'write');
    c.grant(archive, c.w.principals.alphabot, 'write');
    c.grant(archive, alice, 'write');
    const archived = await c.send('alphabot', 'bob', 'In an archived space', { space: 'inbox-two' });
    // The superadmin's own message in the space that will be archived: listed for her before, gone after.
    const toAliceArchived = await c.send('alphabot', 'alice', 'To alice, archived later', { space: 'inbox-two' });
    expect(ids(await c.as('alice').call<TodayOut>('today', {}))).toContain(toAliceArchived.id);
    expect((await c.today()).counts.messages).toBe(5);
    await c.as('alice').call('delete', { id: deleted.id });
    c.grant(c.w.spaces.handoff, c.bob, 'none', { docId: denied.id });
    setArchived(core, archive, true, alice.id);
    const t = await c.today();
    expect(new Set(ids(t))).toEqual(new Set([replied.id, opened.id]));
    expect(t.counts.messages).toBe(2);
    expect(archived.id).toBeTruthy();
    // The superadmin still sees archived spaces, but archived mail is not on her Today either.
    expect((await c.as('alice').call<{ spaces: { slug: string }[] }>('spaces', {})).spaces.map((x) => x.slug)).toContain('inbox-two');
    const m = await c.send('alphabot', 'alice', 'To alice');
    const at = await c.as('alice').call<TodayOut>('today', {});
    expect(ids(at)).toEqual([m.id]);
    expect(JSON.stringify(at)).not.toContain(toAliceArchived.id);
  });

  it('a done message reopened by a new revision waits again', async () => {
    const c = await setup();
    const m = await c.send('alice', 'bob', 'Reopen me');
    await c.b.call('handoff_ack', { id: m.id, expected_rev: m.rev, status: 'done' });
    expect((await c.today()).items).toEqual([]);
    const head = await c.as('alice').call<{ doc: { rev: number } }>('read', { id: m.id });
    await c.as('alice').call('write', { space: 'handoff', path: m.path, content: '# Reopen me\n\nMore.\n', expected_rev: head.doc.rev, message: 'more' });
    const t = await c.today();
    expect(t.items[0]).toMatchObject({ id: m.id, status: 'updated' });
  });
});

describe('handled_week', () => {
  it('counts bob’s own current resolutions only: an edited one and an owner decline are not his; decided proposals count; last is the newest', async () => {
    const c = await setup();
    const kept = await c.send('alice', 'bob', 'Kept done');
    const edited = await c.send('alice', 'bob', 'Edited after done');
    const ownerDeclined = await c.send('alphabot', 'bob', 'Declined by the owner');
    await c.b.call('handoff_ack', { id: kept.id, expected_rev: kept.rev, status: 'done' });
    await c.b.call('handoff_ack', { id: edited.id, expected_rev: edited.rev, status: 'done' });
    await c.as('alice').call('handoff_ack', { id: ownerDeclined.id, expected_rev: ownerDeclined.rev, status: 'declined', note: 'not needed' });
    let t = await c.today();
    expect(t.handled_week).toMatchObject({ messages: 2, proposals: 0 });
    const head = await c.as('alice').call<{ doc: { rev: number } }>('read', { id: edited.id });
    await c.as('alice').call('write', { space: 'handoff', path: edited.path, content: '# Edited after done\n\nChanged.\n', expected_rev: head.doc.rev, message: 'edit' });
    t = await c.today();
    expect(t.handled_week.messages).toBe(1);
    expect(t.handled_week.last).toMatchObject({ kind: 'message', id: kept.id, title: 'Kept done', decision: 'done' });
    c.h.clock.advance(1000);
    const p = await c.propose('team/decided.md', '# Decided\n');
    await c.b.call('proposal_decide', { id: p, decision: 'reject', note: 'no' });
    t = await c.today();
    expect(t.handled_week).toMatchObject({ messages: 1, proposals: 1, last: { kind: 'proposal', id: p, title: 'decided', decision: 'rejected' } });
    // Older than 7 days: not counted.
    c.h.clock.advanceDays(8);
    expect((await c.today()).handled_week).toEqual({ messages: 0, proposals: 0 });
  });
});

describe('visit marker (§6.5, §9.3.1 mark_visit)', () => {
  it('mark_visit:false writes nothing; repeated loads within 30 minutes keep the visit; after 30 minutes a new one starts; new_since_visit uses prev_visit_at', async () => {
    const c = await setup();
    const db = c.h.core.db;
    const first = await c.send('alphabot', 'bob', 'Before the first visit');
    let t = await c.today();
    expect(t.visit).toEqual({ visit_at: null, prev_visit_at: null });
    expect(getVisit(db, c.bob.id)).toBeUndefined();
    // No previous visit: "new" = within the last 7 days.
    expect(t.counts.new_since_visit).toBe(1);
    t = await c.today({ mark_visit: true });
    const v1 = t.visit.visit_at!;
    expect(t.visit.prev_visit_at).toBeNull();
    c.h.clock.advance(20 * MIN);
    t = await c.today({ mark_visit: true });
    expect(t.visit).toEqual({ visit_at: v1, prev_visit_at: null });
    c.h.clock.advance(20 * MIN);
    t = await c.today({ mark_visit: true });
    expect(t.visit).toEqual({ visit_at: v1, prev_visit_at: null });
    c.h.clock.advance(31 * MIN);
    const second = await c.send('alphabot', 'bob', 'After the first visit');
    t = await c.today({ mark_visit: true });
    expect(t.visit.prev_visit_at).toBe(v1);
    expect(t.visit.visit_at).toBeGreaterThan(v1);
    expect(t.counts.new_since_visit).toBe(1);
    expect(ids(t)).toEqual([second.id, first.id]);
    // alice's visit is her own.
    expect((await c.as('alice').call<TodayOut>('today', {})).visit).toEqual({ visit_at: null, prev_visit_at: null });
  });

  it('the audit row of a today call carries no visit or list payload', async () => {
    const c = await setup();
    await c.send('alphabot', 'bob', 'Hello');
    await c.today({ mark_visit: true });
    const row = c.h.core.db.prepare("SELECT detail, doc_id, space_id FROM audit WHERE op = 'today' ORDER BY id DESC LIMIT 1").get() as { detail: string; doc_id: string | null; space_id: string | null };
    expect(row.doc_id).toBeNull();
    expect(row.space_id).toBeNull();
    expect(Object.keys(JSON.parse(row.detail) as object).sort()).toEqual(['contract', 'route']);
  });

  it('tz must be an IANA name; agents and Guests get the unknown-operation answer', async () => {
    const c = await setup();
    expect((await c.today({ tz: 'Europe/Berlin' })).items).toEqual([]);
    const bad = await c.b.raw('today', { tz: 'Mars/Olympus' });
    expect(bad.status).toBe(400);
    const agent = await c.as('alphabot').raw('today', {});
    const none = await c.as('alphabot').raw('no_such_op', {});
    expect(agent.status).toBe(404);
    expect((agent.body as { ok: false; error: { code: string; message: string } }).error).toEqual((none.body as { ok: false; error: unknown }).error);
  });
});

describe('handled_week: each candidate projected to an eligible row first; counts and last from that set', () => {
  /** A proposal by alphabot on a new document under team/, decided by bob after `advance` ms. */
  async function decided(c: Ctx, path: string, title: string, decision: 'accept' | 'reject'): Promise<{ id: string; docId: string }> {
    const doc = await c.write('proj-alpha', path, `# ${title}\n`);
    const id = await c.propose(path, `# ${title}\n\nv2\n`, { base_rev: doc.rev });
    c.h.clock.advance(1000);
    await c.b.call('proposal_decide', { id, decision });
    return { id, docId: doc.id };
  }

  it('a decision whose document is trashed is neither counted nor last, whether newer or older than a good last; restored, it counts again', async () => {
    const c = await setup();
    const older = await decided(c, 'team/older.md', 'Older bad', 'reject');
    const good = await decided(c, 'team/good.md', 'Good one', 'accept');
    const newer = await decided(c, 'team/newer.md', 'Newer bad', 'reject');
    let t = await c.today();
    expect(t.handled_week).toMatchObject({ proposals: 3, last: { kind: 'proposal', id: newer.id, title: 'Newer bad', decision: 'rejected' } });
    await c.as('alice').call('delete', { id: newer.docId });
    await c.as('alice').call('delete', { id: older.docId });
    t = await c.today();
    expect(t.handled_week).toEqual({ messages: 0, proposals: 1, last: { kind: 'proposal', id: good.id, title: 'Good one', decision: 'accepted', at: t.handled_week.last!.at } });
    expect(JSON.stringify(t)).not.toContain('Newer bad');
    expect(JSON.stringify(t)).not.toContain('Older bad');
    // Restored: both are readable again and count again; the newest is last again.
    await c.as('alice').call('restore', { id: newer.docId });
    await c.as('alice').call('restore', { id: older.docId });
    t = await c.today();
    expect(t.handled_week).toMatchObject({ proposals: 3, last: { id: newer.id, title: 'Newer bad' } });
  });

  it('a rejected creation (no document) is named by its path; a decision whose document is gone is never named by its path', async () => {
    const c = await setup();
    const creation = await c.propose('team/never-made.md', '# Never made\n');
    await c.b.call('proposal_decide', { id: creation, decision: 'reject' });
    c.h.clock.advance(1000);
    const onDoc = await decided(c, 'team/on-doc.md', 'On doc', 'reject');
    await c.as('alice').call('delete', { id: onDoc.docId });
    const t = await c.today();
    expect(t.handled_week).toMatchObject({ proposals: 1, last: { kind: 'proposal', id: creation, title: 'never-made', decision: 'rejected' } });
    expect(JSON.stringify(t.handled_week)).not.toMatch(/on-doc|On doc/);
  });

  it('target transfer: a self-rejected proposal whose document moves into bob’s Guest folder stops counting (newer and older than last); moved back, it counts', async () => {
    const c = await setup();
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const desk = createSpace(core, { slug: 'desk', name: 'Desk', inbox: true }, alice.id);
    c.grant(desk, c.bob, 'guest');
    // bob's own proposals on documents under team/ (he is admin there), rejected by himself.
    const own = async (path: string, title: string) => {
      const doc = await c.write('proj-alpha', path, `# ${title}\n`);
      const r = await c.b.call<{ proposal: { id: string } }>('propose', { space: 'proj-alpha', path, content: `# ${title}\n\nmine\n`, message: 'mine', base_rev: doc.rev });
      c.h.clock.advance(1000);
      await c.b.call('proposal_decide', { id: r.proposal.id, decision: 'reject' });
      return { id: r.proposal.id, docId: doc.id, path };
    };
    const older = await own('team/own-older.md', 'Own older');
    const good = await decided(c, 'team/kept.md', 'Kept decision', 'accept');
    const newer = await own('team/own-newer.md', 'Own newer');
    expect((await c.today()).handled_week).toMatchObject({ proposals: 3, last: { id: newer.id } });
    // The transfer (a fixture: ordinary `move` refuses other spaces): into desk, bob's folder there.
    const transfer = (docId: string, spaceId: string, path: string) =>
      void core.db.prepare('UPDATE documents SET space_id = ?, path = ?, path_key = ? WHERE id = ?').run(spaceId, path, path.toLowerCase(), docId);
    transfer(newer.docId, desk.id, 'bob/own-newer.md');
    transfer(older.docId, desk.id, 'bob/own-older.md');
    // bob can still read them by id there (an addressed read of his own folder), and the proposals stay visible to him as their author.
    expect((await c.b.raw('read', { id: newer.docId })).status).toBe(200);
    expect((await c.b.raw('proposal_get', { id: newer.id })).status).toBe(200);
    let t = await c.today();
    expect(t.handled_week).toEqual({ messages: 0, proposals: 1, last: { kind: 'proposal', id: good.id, title: 'Kept decision', decision: 'accepted', at: t.handled_week.last!.at } });
    expect(JSON.stringify(t)).not.toContain('Own newer');
    transfer(newer.docId, c.w.spaces['proj-alpha'].id, newer.path);
    transfer(older.docId, c.w.spaces['proj-alpha'].id, older.path);
    t = await c.today();
    expect(t.handled_week).toMatchObject({ proposals: 3, last: { id: newer.id, title: 'Own newer' } });
  });
});

describe('related: the exact source first (the local §9.2 resolver)', () => {
  it('never traverses the links of a source the caller cannot see; the same source resolves for its recipient', async () => {
    const c = await setup();
    const core = c.h.core;
    // A plain document both bob and alice-helper can read (both write in handoff).
    const readable = await c.write('handoff', 'notes/plain.md', '# Plain note\n', 'alice');
    const peer = await c.send('alphabot', 'bob', 'Visible peer');
    // A message between two others, linking targets bob could read on their own.
    const foreign = await c.send('alphabot', 'alice-helper', 'Between two others');
    insertItemLinks(core.db, foreign.id, [
      { kind: 'doc', id: readable.id },
      { kind: 'message', id: peer.id },
    ]);
    const fresh = (id: string) => core.db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as PrincipalRow;
    const ctxOf = (id: string) => contextFor(core, toAuthenticated(fresh(id)));
    expect(relatedOf(ctxOf(c.bob.id), foreign.id)).toBeUndefined();
    // Its recipient gets the document (the message to bob is not hers to see).
    expect(relatedOf(ctxOf(c.w.principals['alice-helper'].id), foreign.id)).toEqual([{ kind: 'doc', id: readable.id, title: 'Plain note' }]);
    // A source bob may see, with the same links: resolved for him.
    const mine = await c.send('alphabot', 'bob', 'To bob with links');
    insertItemLinks(core.db, mine.id, [
      { kind: 'doc', id: readable.id },
      { kind: 'message', id: peer.id },
    ]);
    expect(relatedOf(ctxOf(c.bob.id), mine.id)).toEqual([
      { kind: 'doc', id: readable.id, title: 'Plain note' },
      { kind: 'message', id: peer.id, title: 'Visible peer' },
    ]);
  });
});

describe('body excerpts and the read budget (§9.0.2f)', () => {
  it('snippets and diff lines are charged to bob’s read_bytes budget; with the budget spent, today is rate_limited', async () => {
    // 1 MB per minute: the bucket refills about 17 bytes per ms, far less than one page of excerpts.
    const c = await setup({ env: { BRAIN_RATE_READ_MB: '1' } });
    const limiter = c.h.core.limiter;
    const capacity = c.h.core.config.limits.readBytesPerMinute;
    for (let i = 0; i < 40; i++) await c.send('alphabot', 'bob', `Long body ${i}`, { body: '😀'.repeat(400) });
    // Leave 1,000 bytes in bob's bucket.
    expect(limiter.blocked('read_bytes', c.bob.id)).toBe(0);
    limiter.charge('read_bytes', c.bob.id, capacity - 1000);
    const t = await c.today();
    expect(t.items).toHaveLength(40);
    expect(t.items.every((i) => i.snippet === '😀'.repeat(300))).toBe(true);
    // 40 × 1,200 bytes were charged: the budget is spent, so the next call (like a `read`) is refused.
    expect(limiter.blocked('read_bytes', c.bob.id)).toBeGreaterThan(0);
    const again = await c.b.raw('today', {});
    expect(again.status).toBe(429);
    expect((again.body as { ok: false; error: { code: string } }).error.code).toBe('rate_limited');
    expect((await c.b.raw('read', { id: t.items[0]!.id })).status).toBe(429);
  });

  it('a page without excerpts charges nothing', async () => {
    const c = await setup();
    const limiter = c.h.core.limiter;
    const capacity = c.h.core.config.limits.readBytesPerMinute;
    expect(limiter.blocked('read_bytes', c.bob.id)).toBe(0);
    limiter.charge('read_bytes', c.bob.id, capacity - 1);
    for (let i = 0; i < 3; i++) expect((await c.today()).items).toEqual([]);
  });
});

describe('T2-style revocation for today (handled decisions, inbox off, group revocation, live cursors)', () => {
  it('handled decisions: revoking target admin, denying the document or its path removes the row from counts and last', async () => {
    const c = await setup();
    const doc1 = await c.write('proj-alpha', 'team/r1.md', '# R one\n');
    const p1 = await c.propose('team/r1.md', '# R one\n\nv2\n', { base_rev: doc1.rev });
    await c.b.call('proposal_decide', { id: p1, decision: 'reject' });
    c.h.clock.advance(1000);
    const doc2 = await c.write('proj-alpha', 'team/sub/r2.md', '# R two\n');
    const p2 = await c.propose('team/sub/r2.md', '# R two\n\nv2\n', { base_rev: doc2.rev });
    await c.b.call('proposal_decide', { id: p2, decision: 'accept' });
    c.h.clock.advance(1000);
    const doc3 = await c.write('proj-alpha', 'team/r3.md', '# R three\n');
    const p3 = await c.propose('team/r3.md', '# R three\n\nv2\n', { base_rev: doc3.rev });
    await c.b.call('proposal_decide', { id: p3, decision: 'reject' });
    expect((await c.today()).handled_week).toMatchObject({ proposals: 3, last: { id: p3 } });
    // Deny the newest one's document: gone from the count and from last.
    c.grant(c.w.spaces['proj-alpha'], c.bob, 'none', { docId: doc3.id });
    let t = await c.today();
    expect(t.handled_week).toMatchObject({ proposals: 2, last: { id: p2, title: 'R two' } });
    expect(JSON.stringify(t)).not.toContain('R three');
    // Revoke target admin only (bob keeps read on team/sub/): he is not the author, so the proposal is not his to see.
    c.grant(c.w.spaces['proj-alpha'], c.bob, 'read', { path: 'team/sub/' });
    t = await c.today();
    expect(t.handled_week).toMatchObject({ proposals: 1, last: { id: p1, title: 'R one' } });
    // Deny the path of the last one: nothing left.
    c.grant(c.w.spaces['proj-alpha'], c.bob, 'none', { path: 'team/' });
    t = await c.today();
    expect(t.handled_week).toEqual({ messages: 0, proposals: 0 });
  });

  it('inbox turned off after resolution: the handled message leaves handled_week and last', async () => {
    const c = await setup();
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const desk = createSpace(core, { slug: 'desk', name: 'Desk', inbox: true }, alice.id);
    c.grant(desk, c.bob, 'write');
    c.grant(desk, c.w.principals.alphabot, 'write');
    const kept = await c.send('alphabot', 'bob', 'Kept in handoff');
    await c.b.call('handoff_ack', { id: kept.id, expected_rev: kept.rev, status: 'done' });
    c.h.clock.advance(1000);
    const inDesk = await c.send('alphabot', 'bob', 'Answered in desk', { space: 'desk' });
    await c.b.call('handoff_ack', { id: inDesk.id, expected_rev: inDesk.rev, status: 'done' });
    expect((await c.today()).handled_week).toMatchObject({ messages: 2, last: { id: inDesk.id } });
    updateSpaceSettings(core, desk, { inbox: false });
    const t = await c.today();
    expect(t.handled_week).toMatchObject({ messages: 1, proposals: 0, last: { kind: 'message', id: kept.id, title: 'Kept in handoff' } });
    expect(JSON.stringify(t)).not.toContain(inDesk.id);
  });

  it('group revocation: open and handled items granted through a group leave items, counts and handled_week', async () => {
    const c = await setup();
    const core = c.h.core;
    const alice = c.w.principals.alice;
    const lab = createSpace(core, { slug: 'lab', name: 'Lab', inbox: true }, alice.id);
    const group = createGroup(core, 'lab-admins', 'Lab admins', alice.id);
    setGroupMembers(core, group, [c.bob.id], alice.id);
    setGrant(core, { spaceId: lab.id, scope: 'space', pathPrefix: null, docId: null, role: 'admin', subjectType: 'group', subjectId: group.id }, alice.id);
    c.grant(lab, c.w.principals.alphabot, 'write');
    // A recipient needs a personal grant in the inbox space when the mail is sent; it is removed right after, so
    // from then on bob reads lab only through the group.
    c.grant(lab, c.bob, 'write');
    const open = await c.send('alphabot', 'bob', 'Open in lab', { space: 'lab' });
    const handled = await c.send('alphabot', 'bob', 'Handled in lab', { space: 'lab' });
    removeGrant(core, { spaceId: lab.id, scope: 'space', subjectType: 'principal', subjectId: c.bob.id });
    await c.b.call('handoff_ack', { id: handled.id, expected_rev: handled.rev, status: 'done' });
    const openProp = await c.propose('open.md', '# Open lab proposal\n', { space: 'lab' });
    const decidedProp = await c.propose('decided.md', '# Decided lab proposal\n', { space: 'lab' });
    await c.b.call('proposal_decide', { id: decidedProp, decision: 'reject' });
    const kept = await c.send('alphabot', 'bob', 'Still in handoff');
    let t = await c.today();
    expect(new Set(ids(t))).toEqual(new Set([open.id, openProp, kept.id]));
    expect(t.handled_week).toMatchObject({ messages: 1, proposals: 1 });
    setGroupMembers(core, group, [], alice.id);
    t = await c.today();
    expect(ids(t)).toEqual([kept.id]);
    expect(t.counts).toMatchObject({ messages: 1, proposals: 0, total: 1 });
    expect(t.handled_week).toEqual({ messages: 0, proposals: 0 });
    for (const gone of [open.id, handled.id, openProp, decidedProp, 'lab']) expect(JSON.stringify(t)).not.toContain(gone);
  });

  it('a live cursor resumed after a revocation continues over the new eligible list: the revoked item is absent and nothing repeats', async () => {
    const c = await setup();
    const sent: Msg[] = [];
    for (let i = 0; i < 6; i++) {
      sent.push(await c.send('alphabot', 'bob', `Paged ${i}`));
      c.h.clock.advance(1000);
    }
    // Newest first: page 1 = Paged 5, 4; page 2 = Paged 3, 2; page 3 = Paged 1, 0.
    const p1 = await c.today({ limit: 2 });
    expect(ids(p1)).toEqual([sent[5]!.id, sent[4]!.id]);
    const p2 = await c.today({ limit: 2, cursor: p1.next_cursor });
    expect(ids(p2)).toEqual([sent[3]!.id, sent[2]!.id]);
    // Revoke an item not yet returned (on page 3), then resume page 2's cursor: it continues over the new list.
    c.grant(c.w.spaces.handoff, c.bob, 'none', { docId: sent[1]!.id });
    const p3 = await c.today({ limit: 2, cursor: p2.next_cursor });
    expect(ids(p3)).toEqual([sent[0]!.id]);
    expect(p3.next_cursor).toBeUndefined();
    expect(p3.counts).toMatchObject({ messages: 5, total: 5 });
    // Revoke an item already returned (on page 1), then resume page 1's cursor: offset 2 into Paged 4, 3, 2, 0.
    c.grant(c.w.spaces.handoff, c.bob, 'none', { docId: sent[5]!.id });
    const again = await c.today({ limit: 2, cursor: p1.next_cursor });
    expect(ids(again)).toEqual([sent[2]!.id, sent[0]!.id]);
    expect(again.next_cursor).toBeUndefined();
    expect(again.counts).toMatchObject({ messages: 4, total: 4 });
    expect(JSON.stringify(p3)).not.toContain(sent[1]!.id);
    expect(JSON.stringify(again)).not.toContain(sent[5]!.id);
    expect(JSON.stringify(again)).not.toContain(sent[1]!.id);
  });
});
