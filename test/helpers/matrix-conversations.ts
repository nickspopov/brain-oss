// The conversations and conversation_get rows of the §9.4 matrix and their human-caller walk, on the W1 world
// (test/helpers/uiworld.ts) plus W3's fixture, shared by test/server/conversations.test.ts (W3, where they were
// written) and test/server/ui-v2-isolation.test.ts (W1's matrix): both files run these very checks, each on its own
// world built by `setup()`. Order: `cells`, then the walks, then `archiveCells` (the first archives old-space).
import { expect } from 'vitest';
import { getOp } from '../../src/ops/registry.js';
import type { IsolationTarget } from '../../src/ops/define.js';
import type { RawResponse } from './clients/index.js';
import { RANDOM_ID } from './fixtures.js';
import { startHarness, type Harness } from './harness.js';
import { allPageEnvelopes, cloneHarness, envelopeOf } from './twin.js';
import { buildUiWorld, missingShape, sessionLogin, uiPassword, type SessionClient, type UiWorld, type WMsg } from './uiworld.js';

export interface Thread {
  thread_id: string;
  title: string;
  space: string;
  participants: string[];
  count: number;
  last_at: string;
  last_from: string;
  snippet: string;
  state: 'waiting' | 'open' | 'closed';
  waiting_on?: string;
  waiting_since?: string;
  related: { thread_id: string; title: string }[];
  related_more: number;
}
export interface Threads {
  threads: Thread[];
  next_cursor?: string;
}
export interface TMsg {
  id: string;
  from: string;
  to: string;
  id_at: string;
  updated_at: string;
  rev: number;
  title: string;
  body: string;
  truncated: boolean;
  status: string;
  note?: string;
  options?: string[];
  due_at?: string;
}
export interface Conv {
  thread_id: string;
  title: string;
  space: string;
  participants: string[];
  participants_more: number;
  you: string;
  messages: TMsg[];
  next_cursor?: string;
  related: { thread_id: string; title: string; participants: string[]; participants_more: number; count: number; last_at: string }[];
  related_more: number;
  related_docs: { id: string; title: string; space: string; path: string }[];
  related_docs_more: number;
}
export interface Sent {
  message: WMsg;
}

/** The W3 world (the §9.4 world plus W3's fixture) with its matrix cells and walks. */
export function conversationsMatrix() {
  let h: Harness;
  let u: UiWorld;
  let bob: SessionClient;


  /** Fixtures added on top of the world (built in beforeAll). */
  const fx = {} as {
    report: string;
    recipes: string[];
    /** alice → dora in studio: root links report + r1 + r2, reply links r3; the twin thread without the report link. */
    withReport: WMsg[];
    withoutReport: WMsg[];
    /** bob ↔ alphabot thread with links to four visible threads, a hidden message, four readable documents and a hidden one. */
    capRoot: WMsg;
    capThreads: string[];
    capDocs: string[];
    /** bob ↔ alphabot thread whose only link targets a hidden message of a thread with a visible root. */
    siblingRoot: WMsg;
    /** A reply in visibleRoot's thread denied to bob, carrying a link. */
    hiddenLinkSource: WMsg;
  };


  const send = async (from: Parameters<UiWorld['client']>[0], input: Record<string, unknown>): Promise<WMsg> =>
    (await u.client(from).call<Sent>('handoff_send', { body: `${String(input.title)}.`, ...input })).message;
  const write = async (who: Parameters<UiWorld['client']>[0], space: string, path: string, content: string): Promise<string> =>
    (await u.client(who).call<{ doc: { id: string } }>('write', { space, path, content, message: 'seed' })).doc.id;

  async function setup(): Promise<void> {
    h = await startHarness();
    u = await buildUiWorld(h);
    bob = await u.session('bob');

    // dora's plain-document target: committed under her handoff folder, then its envelope row removed (as if written
    // before dora was a recipient) — readable by her by id, never listable.
    fx.report = await write('alice', 'handoff', 'dora/report.md', '# Dora report\n\nNo envelope.\n');
    h.core.db.prepare('DELETE FROM handoff_messages WHERE doc_id = ?').run(fx.report);
    fx.recipes = [await write('alice', 'recipes', 'w3/one.md', '# Recipe one\n'), await write('alice', 'recipes', 'w3/two.md', '# Recipe two\n'), await write('alice', 'recipes', 'w3/three.md', '# Recipe three\n')];
    const [r1, r2, r3] = fx.recipes.map((id) => ({ kind: 'doc', id }));
    const a = await send('alice', { to: 'dora', title: 'With report', space: 'studio', related_to: [{ kind: 'doc', id: fx.report }, r1, r2] });
    const b = await send('alice', { to: 'dora', title: 'With report, part two', reply_to: a.id, related_to: [r3] });
    const c = await send('alice', { to: 'dora', title: 'Without report', space: 'studio', related_to: [r1, r2] });
    const d = await send('alice', { to: 'dora', title: 'Without report, part two', reply_to: c.id, related_to: [r3] });
    fx.withReport = [a, b];
    fx.withoutReport = [c, d];

    // Caps: four visible target threads (V, D, C, X), one hidden message; four readable documents and one hidden.
    const x = await send('bob', { to: 'alphabot', title: 'Fourth thread' });
    const fresh = await write('alphabot', 'proj-alpha', 'team/fourth.md', '# Fourth doc\n');
    const r = await send('bob', {
      to: 'alphabot',
      title: 'Caps root',
      related_to: [
        { kind: 'message', id: u.mail.visibleRoot.id },
        { kind: 'message', id: u.mail.deniedRootReply.id },
        { kind: 'message', id: u.mail.carolToBob.id },
      ],
    });
    const r2m = await send('alphabot', { to: 'bob', title: 'Caps reply', reply_to: r.id, related_to: [{ kind: 'message', id: u.mail.privateRoot.id }, { kind: 'message', id: x.id }] });
    const r3m = await send('bob', {
      to: 'alphabot',
      title: 'Caps docs',
      reply_to: r2m.id,
      related_to: [
        { kind: 'doc', id: u.docs.alphaReadme },
        { kind: 'doc', id: u.docs.teamPlan },
        { kind: 'doc', id: u.docs.indexerDoc },
      ],
    });
    await send('alphabot', { to: 'bob', title: 'Caps docs two', reply_to: r3m.id, related_to: [{ kind: 'doc', id: u.docs.teamHidden }, { kind: 'doc', id: fresh }] });
    fx.capRoot = r;
    fx.capThreads = [u.mail.visibleRoot.thread_id, u.mail.deniedRootReply.thread_id, u.mail.carolToBob.thread_id, x.thread_id];
    fx.capDocs = [u.docs.alphaReadme, u.docs.teamPlan, u.docs.indexerDoc, fresh];

    // A link to a hidden message whose thread has a visible sibling (deniedReply in visibleRoot's thread).
    const s = await send('bob', { to: 'alphabot', title: 'Sibling root' });
    await send('alphabot', { to: 'bob', title: 'Sibling reply', reply_to: s.id, related_to: [{ kind: 'message', id: u.mail.deniedReply.id }] });
    fx.siblingRoot = s;
    // A link stored on a row denied to bob: a further reply in visibleRoot's thread, then denied.
    fx.hiddenLinkSource = await send('alphabot', { to: 'bob', title: 'Hidden reply with a link', reply_to: u.mail.visibleRoot.id, related_to: [{ kind: 'doc', id: u.docs.teamPlan }] });
    u.grant('handoff', 'bob', 'none', { docId: fx.hiddenLinkSource.id });
  }
  async function teardown(): Promise<void> {
    await h?.close();
  }

  const list = (c: { call<T>(op: string, input?: unknown): Promise<T> }, input: Record<string, unknown> = {}) => c.call<Threads>('conversations', input);
  /** All pages of conversations for one filter. */
  async function allThreads(c: SessionClient, input: Record<string, unknown> = {}): Promise<Thread[]> {
    const out: Thread[] = [];
    let cursor: string | undefined;
    do {
      const page = await list(c, { ...input, limit: 50, ...(cursor ? { cursor } : {}) });
      out.push(...page.threads);
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  }
  /**
   * Strings that must never reach bob. The id of a denied thread root stays out of this list: it is the `thread_id`
   * (and `reply_to`) of its visible reply, public since 1.20 through handoff_inbox and read.handoff.
   */
  const hiddenMarkers = (): string[] => u.hiddenForBob().filter((m) => m !== u.mail.deniedRoot.id);
  const noLeak = (r: RawResponse, markers: readonly string[], where: string): void => {
    const lower = r.text.toLowerCase();
    for (const m of markers) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 16)}`).toBe(false);
  };

  /** In this order, on one world. */
  const cells = {
    'conversations × proj-beta: space:proj-beta ≡ missing slug (empty)': async () => {
      const hidden = await bob.raw('conversations', { space: 'proj-beta' });
      const missing = await bob.raw('conversations', { space: 'no-such-space' });
      expect(missingShape(hidden)).toBe(missingShape(missing));
      expect((hidden.body as { ok: true; result: Threads }).result.threads).toEqual([]);
      // Also a space bob reads but that is not an inbox: empty, same shape.
      expect(missingShape(await bob.raw('conversations', { space: 'proj-alpha' }))).toBe(missingShape(missing));
    },
    'conversations × thread between two others: absent; participant:alphabot = bob’s own visible threads filtered by alphabot, never the alice-helper one': async () => {
      const all = await allThreads(bob);
      const ids = all.map((t) => t.thread_id);
      expect(ids).not.toContain(u.mail.privateRoot.thread_id);
      const r = await bob.raw('conversations', { limit: 50 });
      noLeak(r, [u.mail.privateRoot.id, u.mail.privateReply.id, u.mail.privateRoot.title, u.mail.deniedRoot.title, u.mail.deniedReply.title], 'conversations');
      const withAlpha = await allThreads(bob, { participant: 'alphabot' });
      expect(withAlpha.map((t) => t.thread_id)).toEqual(all.filter((t) => t.participants.includes('alphabot')).map((t) => t.thread_id));
      expect(withAlpha.map((t) => t.thread_id)).not.toContain(u.mail.privateRoot.thread_id);
      expect(withAlpha.map((t) => t.thread_id)).toContain(u.mail.visibleRoot.thread_id);
      // Visible reply with a denied root: listed, titled from the reply, nothing of the root.
      const denied = all.find((t) => t.thread_id === u.mail.deniedRoot.thread_id)!;
      expect(denied).toMatchObject({ title: u.mail.deniedRootReply.title, count: 1, last_from: 'alphabot' });
      // Visible root with a denied reply (and a denied later reply carrying a link): only the visible rows count.
      const vis = all.find((t) => t.thread_id === u.mail.visibleRoot.thread_id)!;
      expect(vis).toMatchObject({ title: u.mail.visibleRoot.title, count: 1, last_from: 'bob' });
      // An unknown participant ≡ a name with no visible thread.
      expect(await list(bob, { participant: 'no-such-name' })).toEqual(await list(bob, { participant: 'gammabot' }));
    },
    'conversations × ext-carol / erin: not_found': async () => {
      const carol = u.client('ext-carol');
      expect(missingShape(await carol.raw('conversations', {}))).toBe(missingShape(await carol.raw('no_such_operation', {})));
      const erin = await u.session('erin');
      expect(missingShape(await erin.raw('conversations', {}))).toBe(missingShape(await erin.raw('no_such_operation', {})));
      // Agents too (human-only): bob-helper, alphabot, ops-admin.
      for (const who of ['bob-helper', 'alphabot', 'ops-admin'] as const) {
        const c = u.client(who);
        expect(missingShape(await c.raw('conversations', {})), who).toBe(missingShape(await c.raw('no_such_operation', {})));
      }
    },
    'conversations × old-indexer: its thread with bob listed; waiting_on only from envelopes, never "disabled"': async () => {
      const t = (await allThreads(bob)).find((x) => x.thread_id === u.mail.indexerToBob.thread_id)!;
      expect(t).toMatchObject({ title: u.mail.indexerToBob.title, participants: ['old-indexer', 'bob'], waiting_on: 'bob', state: 'waiting' });
      expect(JSON.stringify(t)).not.toMatch(/disabled/i);
      expect((await u.client('old-indexer').raw('conversations', {})).status).toBe(401);
    },
    'conversation_get × thread between two others: the thread id or any of its message ids ≡ RANDOM_ID': async () => {
      const missing = missingShape(await bob.raw('conversation_get', { id: RANDOM_ID }));
      const missingT = missingShape(await bob.raw('conversation_get', { thread_id: RANDOM_ID }));
      for (const id of [u.mail.privateRoot.id, u.mail.privateReply.id]) {
        expect(missingShape(await bob.raw('conversation_get', { id })), id).toBe(missing);
        expect(missingShape(await bob.raw('conversation_get', { thread_id: id })), id).toBe(missingT);
      }
      // A hidden message in a thread with a visible sibling ≡ random as well.
      for (const id of [u.mail.deniedReply.id, u.mail.deniedRoot.id, fx.hiddenLinkSource.id]) expect(missingShape(await bob.raw('conversation_get', { id })), id).toBe(missing);
    },
    'conversation_get × ext-carol / erin: not_found': async () => {
      const carol = u.client('ext-carol');
      expect(missingShape(await carol.raw('conversation_get', { id: u.mail.carolToBob.id }))).toBe(missingShape(await carol.raw('no_such_operation', {})));
      const erin = await u.session('erin');
      expect(missingShape(await erin.raw('conversation_get', { id: RANDOM_ID }))).toBe(missingShape(await erin.raw('no_such_operation', {})));
      // A lookup denial answers `not_found` too, so the probes above cannot tell an invisible op from an admitted caller
      // that found nothing. Requests no handler can accept (neither selector, both selectors) separate the two: for
      // carol and erin (token and session) they are the unknown-op answer, while bob — who has the op — gets
      // `invalid_input` on `thread_id` for the very same requests.
      const invalid: Record<string, unknown>[] = [{}, { limit: 5 }, { id: RANDOM_ID, thread_id: RANDOM_ID }, { id: u.mail.carolToBob.id, thread_id: u.mail.carolToBob.thread_id }];
      for (const [who, c] of [['ext-carol', carol], ['erin (session)', erin], ['erin (token)', u.client('erin')]] as const) {
        const unknown = missingShape(await c.raw('no_such_operation', {}));
        expect(JSON.parse(unknown).status, who).toBe(404);
        for (const input of [...invalid, { id: u.mail.carolToBob.id }, { thread_id: u.mail.carolToBob.thread_id }, { id: RANDOM_ID }]) {
          expect(missingShape(await c.raw('conversation_get', input)), `${who} ${JSON.stringify(input)}`).toBe(unknown);
        }
      }
      for (const input of invalid) {
        const r = await bob.raw('conversation_get', input);
        expect(r.status, JSON.stringify(input)).toBe(400);
        const err = (r.body as { ok: false; error: { code: string; details?: { issues?: { path: string }[] } } }).error;
        expect(err.code, JSON.stringify(input)).toBe('invalid_input');
        expect(err.details?.issues?.map((i) => i.path), JSON.stringify(input)).toContain('thread_id');
      }
    },
    'conversation_get × old-indexer: its thread with bob readable': async () => {
      const c = await bob.call<Conv>('conversation_get', { id: u.mail.indexerToBob.id });
      expect(c).toMatchObject({ thread_id: u.mail.indexerToBob.thread_id, title: u.mail.indexerToBob.title, you: 'recipient', participants: ['old-indexer', 'bob'] });
      expect(c.messages.map((m) => m.id)).toEqual([u.mail.indexerToBob.id]);
      expect(c.messages[0]!.body).toContain(u.mail.indexerToBob.title);
      expect(JSON.stringify(c)).not.toMatch(/disabled/i);
    },
  } satisfies Record<string, () => Promise<void>>;

  /** The human-caller walk of one op (frozen twin world, then more hidden content here only). */
  const walk = (name: 'conversations' | 'conversation_get') => async (): Promise<void> => {
    const op = getOp(name)!;
    if (op.isolation.kind !== 'inputs') throw new Error('isolation inputs expected');
    const target: IsolationTarget = {
      space: 'proj-beta',
      paths: [u.docs.beta.paths.secret],
      // Not deniedRoot.id: it is the thread id of a visible reply (public through read.handoff.thread_id since 1.20).
      docIds: [u.docs.beta.secret.doc.id, u.docs.gammaNote, u.mail.privateRoot.id, u.mail.privateReply.id, u.mail.deniedReply.id],
      proposalIds: [u.docs.gammaProposal],
      queries: [u.canary.beta.title, u.mail.privateRoot.title, u.mail.deniedRoot.title],
    };
    const { addressed, broad } = op.isolation.build(target);
    expect(addressed.length + broad.length).toBeGreaterThan(0);
    // The frozen twin: a copy of this world now; then only this world gets more hidden content — another private
    // thread whose subjects match the broad queries and link bob's visible thread, a reply in the private thread,
    // a reply in bob's visible thread denied to him, and a proj-beta document.
    const twin = await cloneHarness(h);
    try {
      const tag = `w${name.length}`;
      const extra = await send('alphabot', { to: 'alice-helper', title: `${u.mail.privateRoot.title} ${tag}`, related_to: [{ kind: 'message', id: u.mail.visibleRoot.id }] });
      await send('alphabot', { to: 'alice-helper', title: `${u.canary.beta.title} ${tag}`, reply_to: u.mail.privateRoot.id });
      // The denied replies carry links (a visible thread and readable documents): bob's threads must show neither the
      // replies nor their links, counts or participants.
      const deniedMore = await send('alphabot', {
        to: 'bob',
        title: `${u.mail.deniedRoot.title} ${tag}`,
        reply_to: u.mail.deniedRootReply.id,
        related_to: [{ kind: 'doc', id: u.docs.alphaReadme }, { kind: 'message', id: u.mail.visibleRoot.id }],
      });
      u.grant('handoff', 'bob', 'none', { docId: deniedMore.id });
      const deniedVisible = await send('alphabot', {
        to: 'bob',
        title: `Denied reply in a visible thread ${tag}`,
        reply_to: u.mail.visibleRoot.id,
        related_to: [{ kind: 'doc', id: u.docs.indexerDoc }, { kind: 'message', id: u.mail.deniedRootReply.id }, { kind: 'doc', id: u.docs.teamPlan }],
      });
      u.grant('handoff', 'bob', 'none', { docId: deniedVisible.id });
      const deniedCap = await send('bob', { to: 'alphabot', title: `Denied cap reply ${tag}`, reply_to: fx.capRoot.id, related_to: [{ kind: 'doc', id: u.docs.oldDoc }, { kind: 'message', id: u.mail.oldSpaceToBob.id }] });
      u.grant('handoff', 'bob', 'none', { docId: deniedCap.id });
      await write('alice', 'proj-beta', `walk/${tag}.md`, `# ${u.canary.beta.title} ${tag}\n\n${u.canary.beta.body}\n`);
      const bobTwin = await sessionLogin(twin, 'bob', uiPassword('bob'));
      const markers = [...hiddenMarkers(), extra.id, deniedMore.id, deniedVisible.id, deniedCap.id];
      for (const a of addressed) {
        const hidden = await bob.raw(name, a.input);
        expect(missingShape(hidden), JSON.stringify(a.input)).toBe(missingShape(await bob.raw(name, a.missing)));
        noLeak(hidden, markers, `${name} addressed`);
        expect(envelopeOf(hidden), `${name} addressed twin ${JSON.stringify(a.input)}`).toEqual(envelopeOf(await bobTwin.raw(name, a.input)));
      }
      for (const b of broad) {
        for (const limit of [1, 50]) {
          const input = { ...(b as Record<string, unknown>), limit };
          const here = await allPageEnvelopes(bob, name, input);
          for (const e of here) noLeak({ status: e.status, headers: {}, text: JSON.stringify(e.body), body: e.body as never }, markers, `${name} broad`);
          // Equal to the world without the added hidden content: counts, order, continuations, whole envelopes.
          expect(here, `${name} broad twin ${JSON.stringify(input)}`).toEqual(await allPageEnvelopes(bobTwin, name, input));
        }
      }
      // Successful, seeded opens (conversation_get has no target-free input): bob's own threads that the added denied
      // replies and their links touch here only — by message id and by thread id, every page (limit 1 and 50), each
      // continuation followed with bob's credential — equal to the world without them, with the visible fields as
      // controls.
      if (name === 'conversation_get') {
        const opens: [string, Record<string, unknown>, (c: Conv) => void][] = [];
        const visibleThread = (c: Conv) => {
          expect(c).toMatchObject({ thread_id: u.mail.visibleRoot.thread_id, title: u.mail.visibleRoot.title, participants: ['bob', 'alphabot'], you: 'sender' });
          expect(c.messages.map((m) => m.id)).toEqual([u.mail.visibleRoot.id]);
          expect([c.related, c.related_more, c.related_docs, c.related_docs_more]).toEqual([[], 0, [], 0]);
        };
        const deniedRootThread = (c: Conv) => {
          expect(c).toMatchObject({ thread_id: u.mail.deniedRoot.id, title: u.mail.deniedRootReply.title, you: 'recipient' });
          expect(c.messages.map((m) => m.id)).toEqual([u.mail.deniedRootReply.id]);
          expect([c.related, c.related_more, c.related_docs, c.related_docs_more]).toEqual([[], 0, [], 0]);
        };
        const capThread = (c: Conv) => {
          expect(c.thread_id).toBe(fx.capRoot.thread_id);
          expect(c.messages.map((m) => m.id)[0]).toBe(fx.capRoot.id);
          expect(c.messages.map((m) => m.id)).not.toContain(deniedCap.id);
          expect(c.related.length).toBeGreaterThan(0);
          expect(c.related_docs.length).toBeGreaterThan(0);
          expect(c.related.map((t) => t.thread_id)).not.toContain(u.mail.oldSpaceToBob.thread_id);
          expect(c.related_docs.map((d) => d.id)).not.toContain(u.docs.oldDoc);
        };
        opens.push(['visible root, denied replies', { id: u.mail.visibleRoot.id }, visibleThread], ['visible root, denied replies', { thread_id: u.mail.visibleRoot.thread_id }, visibleThread]);
        opens.push(['denied root, visible reply', { id: u.mail.deniedRootReply.id }, deniedRootThread], ['denied root, visible reply', { thread_id: u.mail.deniedRoot.id }, deniedRootThread]);
        opens.push(['caps', { id: fx.capRoot.id }, capThread], ['caps', { thread_id: fx.capRoot.thread_id }, capThread]);
        for (const [what, ref, check] of opens) {
          for (const limit of [1, 50]) {
            const input = { ...ref, limit };
            const here = await allPageEnvelopes(bob, name, input);
            expect(here[0]!.status, `${what} ${JSON.stringify(input)}`).toBe(200);
            for (const e of here) noLeak({ status: e.status, headers: {}, text: JSON.stringify(e.body), body: e.body as never }, markers, `${name} ${what}`);
            expect(here, `${name} ${what} twin ${JSON.stringify(input)}`).toEqual(await allPageEnvelopes(bobTwin, name, input));
            // The visible fields, over all pages: the messages of every page in order, the header of the first.
            const pages = here.map((e) => (e.body as { result: Conv }).result);
            check({ ...pages[0]!, messages: pages.flatMap((pg) => pg.messages) });
            if (limit === 1 && what === 'caps') expect(pages.length, 'caps thread pages').toBeGreaterThan(1);
          }
        }
      }
      // Positive control: alice sees the added content, so the twins really differ.
      expect((await (await u.session('alice')).call<Threads>('conversations', { match: tag, limit: 50 })).threads.length).toBeGreaterThan(0);
    } finally {
      await twin.close();
    }
  };

  /** conversation_get of the old-space thread before archiving (by id and by thread id): the getter's positive control. */
  let preArchive: { byId: RawResponse; byThread: RawResponse } | undefined;
  /** Last: the first one archives old-space. */
  const archiveCells = {
    'conversations × old-space: threads vanish after archiving': async () => {
      expect((await allThreads(bob)).map((t) => t.thread_id)).toContain(u.mail.oldSpaceToBob.thread_id);
      // Before archiving, the getter serves this space: the thread opens by message id and by thread id.
      preArchive = {
        byId: await bob.raw('conversation_get', { id: u.mail.oldSpaceToBob.id }),
        byThread: await bob.raw('conversation_get', { thread_id: u.mail.oldSpaceToBob.thread_id }),
      };
      for (const r of [preArchive.byId, preArchive.byThread]) {
        expect(r.status).toBe(200);
        expect((r.body as { ok: true; result: Conv }).result).toMatchObject({ thread_id: u.mail.oldSpaceToBob.thread_id, space: 'old-space', messages: [{ id: u.mail.oldSpaceToBob.id }] });
      }
      u.archiveOldSpace();
      expect((await allThreads(bob)).map((t) => t.thread_id)).not.toContain(u.mail.oldSpaceToBob.thread_id);
      expect(await list(bob, { space: 'old-space' })).toEqual({ threads: [] });
    },
    'conversation_get × old-space: ≡ missing after archiving': async () => {
      // The same calls answered before archiving (recorded by the first archive cell, before it archived).
      expect(preArchive, 'pre-archive opens recorded').toBeDefined();
      expect([preArchive!.byId.status, preArchive!.byThread.status]).toEqual([200, 200]);
      expect((preArchive!.byId.body as { ok: true; result: Conv }).result.messages.map((m) => m.id)).toEqual([u.mail.oldSpaceToBob.id]);
      expect(missingShape(await bob.raw('conversation_get', { id: u.mail.oldSpaceToBob.id }))).toBe(missingShape(await bob.raw('conversation_get', { id: RANDOM_ID })));
      expect(missingShape(await bob.raw('conversation_get', { thread_id: u.mail.oldSpaceToBob.thread_id }))).toBe(missingShape(await bob.raw('conversation_get', { thread_id: RANDOM_ID })));
    },
  } satisfies Record<string, () => Promise<void>>;

  return {
    get env() {
      return { h, u, bob };
    },
    fx,
    setup,
    teardown,
    cells,
    walk,
    archiveCells,
    send,
    write,
    list,
    allThreads,
    hiddenMarkers,
    noLeak,
  };
}
