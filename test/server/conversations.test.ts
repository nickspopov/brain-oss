// conversations and conversation_get (contract 1.22, spec §9.3.5–9.3.6), W3: the §9.4 matrix cells of both ops, the
// human-caller walk, and the W3 cases of T3 (mail ACL, partial threads, Guest spaces, plain-document targets, id_at of
// imported threads) and T7 (caps with *_more, the 512 KB page, code-point-safe snippets and bodies). Cells carry the
// exact it.todo names of test/server/ui-v2-isolation.test.ts (listed in W3-NOTES.md).
import { decodeTime } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSuperadmin } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import { makeClient } from '../helpers/clients/index.js';
import { ALICE_PASSWORD, buildWorld, RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes } from '../helpers/twin.js';
import { conversationsMatrix, type Conv, type Sent, type Threads } from '../helpers/matrix-conversations.js';
import { missingShape, sessionLogin, type SessionClient, type UiWorld, type WMsg } from '../helpers/uiworld.js';

let h: Harness;
let u: UiWorld;
let bob: SessionClient;

// The world, W3's fixture, the matrix cells and the walks are shared with test/server/ui-v2-isolation.test.ts
// (test/helpers/matrix-conversations.ts).
const cw = conversationsMatrix();
const fx = cw.fx;
const { send, list, allThreads, noLeak } = cw;

beforeAll(async () => {
  await cw.setup();
  ({ h, u, bob } = cw.env);
}, 240_000);
afterAll(async () => {
  await cw.teardown();
});

describe('matrix: conversations (W3)', () => {
  for (const [name, check] of Object.entries(cw.cells)) if (name.startsWith('conversations ×')) it(name, check);
});

describe('matrix: conversation_get (W3)', () => {
  for (const [name, check] of Object.entries(cw.cells)) if (name.startsWith('conversation_get ×')) it(name, check);
});

describe('partial threads, links and caps (T3, T7)', () => {
  it('conversation_get by a visible reply of a denied root: only the visible rows, title from the reply, no root field', async () => {
    const c = await bob.call<Conv>('conversation_get', { id: u.mail.deniedRootReply.id });
    expect(c.messages.map((m) => m.id)).toEqual([u.mail.deniedRootReply.id]);
    expect(c.title).toBe(u.mail.deniedRootReply.title);
    const r = await bob.raw('conversation_get', { thread_id: u.mail.deniedRoot.thread_id });
    noLeak(r, [u.mail.deniedRoot.title], 'denied root');
    // The inverse: visible root, denied replies (one carrying a link to team/plan.md): absent with their link.
    const v = await bob.raw<Conv>('conversation_get', { id: u.mail.visibleRoot.id });
    noLeak(v, [u.mail.deniedReply.id, u.mail.deniedReply.title, fx.hiddenLinkSource.id, fx.hiddenLinkSource.title, u.docs.teamPlan], 'denied reply');
    const vc = (v.body as { ok: true; result: Conv }).result;
    expect(vc.related_docs).toEqual([]);
    expect(vc.related_docs_more).toBe(0);
  });

  it('a link to a hidden message whose thread has a visible sibling is absent, and not counted', async () => {
    const c = await bob.call<Conv>('conversation_get', { id: fx.siblingRoot.id });
    expect(c.related).toEqual([]);
    expect(c.related_more).toBe(0);
    const t = (await allThreads(bob)).find((x) => x.thread_id === fx.siblingRoot.thread_id)!;
    expect(t.related).toEqual([]);
    expect(t.related_more).toBe(0);
    // alphabot's own view (it can see deniedReply) — through alice, the superadmin, who sees everything.
    const a = await u.client('alice').call<Conv>('conversation_get', { id: fx.siblingRoot.id });
    expect(a.related.map((x) => x.thread_id)).toEqual([u.mail.visibleRoot.thread_id]);
  });

  it('related ≤ 3 + related_more and related_docs ≤ 3 + related_docs_more, in source order; failed targets never counted', async () => {
    const c = await bob.call<Conv>('conversation_get', { id: fx.capRoot.id, limit: 1 });
    expect(c.related.map((x) => x.thread_id)).toEqual(fx.capThreads.slice(0, 3));
    expect(c.related_more).toBe(1);
    expect(c.related_docs.map((x) => x.id)).toEqual(fx.capDocs.slice(0, 3));
    expect(c.related_docs_more).toBe(1);
    expect(c.related[0]).toMatchObject({ title: u.mail.visibleRoot.title, participants: ['bob', 'alphabot'], participants_more: 0, count: 1 });
    // The denied-root thread is titled from its visible reply.
    expect(c.related[1]!.title).toBe(u.mail.deniedRootReply.title);
    expect(c.related_docs[0]).toEqual({ id: u.docs.alphaReadme, title: 'Alpha readme', space: 'proj-alpha', path: 'readme.md' });
    // The same on every page.
    let cursor = c.next_cursor;
    let pages = 1;
    while (cursor) {
      const p = await bob.call<Conv>('conversation_get', { id: fx.capRoot.id, limit: 1, cursor });
      expect(p.related).toEqual(c.related);
      expect(p.related_docs).toEqual(c.related_docs);
      expect([p.related_more, p.related_docs_more]).toEqual([1, 1]);
      cursor = p.next_cursor;
      pages++;
    }
    expect(pages).toBe(4);
    noLeak(await bob.raw('conversation_get', { id: fx.capRoot.id }), [u.mail.privateRoot.id, u.mail.privateRoot.title, u.docs.teamHidden, u.canary.hiddenWord], 'caps');
    // conversations: the same selection of threads.
    const t = (await allThreads(bob)).find((x) => x.thread_id === fx.capRoot.thread_id)!;
    expect(t.related.map((x) => x.thread_id)).toEqual(fx.capThreads.slice(0, 3));
    expect(t.related_more).toBe(1);
  });

  it('no output carries a resolver name or a resolution time; a done message shows its read.handoff note', async () => {
    const c = await bob.raw<Conv>('conversation_get', { id: u.mail.bobToMailbot.id });
    expect(c.text).not.toMatch(/resolved_by|resolved_at|"resolution"/);
    const conv = (c.body as { ok: true; result: Conv }).result;
    expect(conv.messages[0]).toMatchObject({ status: 'done', note: 'Report filed.' });
    const l = await bob.raw('conversations', { limit: 50 });
    expect(l.text).not.toMatch(/resolved_by|resolved_at|"resolution"|closed_by/);
    const t = (await allThreads(bob)).find((x) => x.thread_id === u.mail.bobToMailbot.thread_id)!;
    expect(t.state).toBe('closed');
    expect(t.waiting_on).toBeUndefined();
  });

  it('state and filters: waiting, open (= not closed), closed, exclude_waiting_on_me, with, match, space', async () => {
    const all = await allThreads(bob);
    const by = async (input: Record<string, unknown>) => (await allThreads(bob, input)).map((t) => t.thread_id);
    expect(await by({ state: 'closed' })).toEqual(all.filter((t) => t.state === 'closed').map((t) => t.thread_id));
    expect(await by({ state: 'waiting' })).toEqual(all.filter((t) => t.state === 'waiting').map((t) => t.thread_id));
    expect(await by({ state: 'open' })).toEqual(all.filter((t) => t.state !== 'closed').map((t) => t.thread_id));
    expect(await by({ exclude_waiting_on_me: true })).toEqual(all.filter((t) => t.waiting_on !== 'bob').map((t) => t.thread_id));
    expect(await by({ with: 'mailbot' })).toEqual([u.mail.bobToMailbot.thread_id]);
    expect(await by({ match: 'CAPS ROOT' })).toEqual([fx.capRoot.thread_id]);
    expect(await by({ space: 'old-space' })).toEqual([u.mail.oldSpaceToBob.thread_id]);
    // Newest last_at first, ties by thread id.
    const keys = all.map((t) => [t.last_at, t.thread_id] as const);
    const sorted = [...keys].sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? 1 : -1) : a[0] < b[0] ? 1 : -1));
    expect(keys).toEqual(sorted);
  });

  it('conversations pages: limit and next_cursor over the eligible list; a cursor is bound to the filters', async () => {
    const all = await allThreads(bob);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const p = await list(bob, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(p.threads.length).toBeLessThanOrEqual(2);
      seen.push(...p.threads.map((t) => t.thread_id));
      cursor = p.next_cursor;
    } while (cursor);
    expect(seen).toEqual(all.map((t) => t.thread_id));
    const first = await list(bob, { limit: 1 });
    const r = await bob.raw('conversations', { limit: 1, state: 'closed', cursor: first.next_cursor });
    expect(r.status).toBe(400);
    // Another principal's cursor is refused too.
    const alice = await u.session('alice');
    expect((await alice.raw('conversations', { limit: 1, cursor: first.next_cursor })).status).toBe(400);
  });
});

describe('dora (mixed Guest): no handoff mail in the new views', () => {
  const doraIds = () => [...u.mail.doraSent, ...u.mail.doraReceived];

  it('no handoff thread under any space / participant / state / with filter; studio threads listed', async () => {
    const dora = await u.session('dora');
    const handoffThreads = new Set(doraIds().map((m) => m.thread_id));
    for (const input of [{}, { space: 'handoff' }, { participant: 'dora' }, { participant: 'bob' }, { participant: 'alphabot' }, { with: 'alice' }, { state: 'open' }, { state: 'waiting' }, { state: 'closed' }, { exclude_waiting_on_me: true }, { match: 'Dora request' }, { match: 'For dora' }]) {
      // The whole HTTP envelope of every page, not only `result`: no legacy hint (it counts the Guest inbox).
      for (const e of await allPageEnvelopes(dora, 'conversations', { ...input, limit: 50 })) {
        expect(e.status, JSON.stringify(input)).toBe(200);
        expect(Object.keys(e.body as object).sort(), JSON.stringify(input)).toEqual(['ok', 'result']);
      }
      const threads = await allThreads(dora, input);
      for (const t of threads) {
        expect(t.space, JSON.stringify(input)).toBe('studio');
        expect(handoffThreads.has(t.thread_id), JSON.stringify(input)).toBe(false);
      }
    }
    expect((await allThreads(dora, { space: 'handoff' })).length).toBe(0);
    expect((await allThreads(dora)).map((t) => t.thread_id)).toContain(u.mail.studioToDora.thread_id);
  });

  it('conversation_get of any handoff id (sent, received, older, due) ≡ random id', async () => {
    const dora = await u.session('dora');
    const missing = missingShape(await dora.raw('conversation_get', { id: RANDOM_ID }));
    const missingT = missingShape(await dora.raw('conversation_get', { thread_id: RANDOM_ID }));
    for (const m of [...u.mail.doraSent.slice(0, 5), u.mail.doraDeclinedByOwner, u.mail.doraDeclinedByRecipient, ...u.mail.doraReceivedOld, ...u.mail.doraDue, u.mail.doraReceived[55]!]) {
      expect(missingShape(await dora.raw('conversation_get', { id: m.id })), m.title).toBe(missing);
      expect(missingShape(await dora.raw('conversation_get', { thread_id: m.thread_id })), m.title).toBe(missingT);
    }
  });

  it('the studio message linking a handoff message shows no related entry (conversations, conversation_get)', async () => {
    const dora = await u.session('dora');
    const c = await dora.raw<Conv>('conversation_get', { id: u.mail.studioToDora.id });
    expect(c.status).toBe(200);
    noLeak(c, [u.mail.studioLinkTarget.id, u.mail.studioLinkTarget.title, u.mail.studioLinkTarget.thread_id], 'studio link');
    const conv = (c.body as { ok: true; result: Conv }).result;
    expect([conv.related, conv.related_more]).toEqual([[], 0]);
    const t = (await allThreads(dora)).find((x) => x.thread_id === u.mail.studioToDora.thread_id)!;
    expect([t.related, t.related_more]).toEqual([[], 0]);
    // alice, not message-only there, sees the link.
    const a = await u.client('alice').call<Conv>('conversation_get', { id: u.mail.studioToDora.id });
    expect(a.related.map((x) => x.thread_id)).toEqual([u.mail.studioLinkTarget.thread_id]);
  });

  it('the envelope-less handoff/dora/report.md: related_docs equal to the same fixture without that link (3 → 0), on every page', async () => {
    const dora = await u.session('dora');
    const pages = async (id: string) => {
      const out: Conv[] = [];
      let cursor: string | undefined;
      do {
        const p = await dora.call<Conv>('conversation_get', { id, limit: 1, ...(cursor ? { cursor } : {}) });
        out.push(p);
        cursor = p.next_cursor;
      } while (cursor);
      return out;
    };
    const withR = await pages(fx.withReport[0]!.id);
    const without = await pages(fx.withoutReport[0]!.id);
    expect(withR.length).toBe(without.length);
    expect(withR.length).toBe(2);
    for (let i = 0; i < withR.length; i++) {
      expect(withR[i]!.related_docs).toEqual(without[i]!.related_docs);
      expect(withR[i]!.related_docs_more).toBe(0);
      expect(withR[i]!.related_docs.map((d) => d.id)).toEqual(fx.recipes);
      expect([withR[i]!.related, withR[i]!.related_more]).toEqual([without[i]!.related, without[i]!.related_more]);
      expect(Boolean(withR[i]!.next_cursor)).toBe(Boolean(without[i]!.next_cursor));
      expect(JSON.stringify(withR[i])).not.toContain(fx.report);
      expect(JSON.stringify(withR[i])).not.toContain('Dora report');
    }
    // alice sees the report link (she may read it): 4 eligible documents → 3 + 1.
    const a = await u.client('alice').call<Conv>('conversation_get', { id: fx.withReport[0]!.id });
    expect(a.related_docs.map((d) => d.id)).toEqual([fx.report, ...fx.recipes.slice(0, 2)]);
    expect(a.related_docs_more).toBe(1);
  });
});

describe('bounds (T7)', () => {
  it('a conversation_get page that hits 512 KB before limit ends at a whole message; the next page starts at the first unreturned one', async () => {
    const big = 'b'.repeat(60 * 1024 - 200);
    const root = await send('bob', { to: 'alphabot', title: 'Big 0', body: big });
    let prev = root;
    for (let i = 1; i < 10; i++) prev = await send(i % 2 === 1 ? 'alphabot' : 'bob', { to: i % 2 === 1 ? 'bob' : 'alphabot', title: `Big ${i}`, body: big, reply_to: prev.id });
    const p1 = await bob.raw<Conv>('conversation_get', { id: root.id, limit: 20 });
    expect(Buffer.byteLength(p1.text, 'utf8')).toBeLessThanOrEqual(512 * 1024);
    const c1 = (p1.body as { ok: true; result: Conv }).result;
    expect(c1.messages.length).toBeGreaterThan(1);
    expect(c1.messages.length).toBeLessThan(10);
    expect(c1.next_cursor).toBeDefined();
    const c2 = await bob.call<Conv>('conversation_get', { id: root.id, limit: 20, cursor: c1.next_cursor });
    expect([...c1.messages, ...c2.messages].map((m) => m.title)).toEqual(Array.from({ length: 10 }, (_, i) => `Big ${i}`));
    expect(c2.next_cursor).toBeUndefined();
    // Oldest first by id_at, then id.
    const all = [...c1.messages, ...c2.messages];
    expect(all.map((m) => m.id)).toEqual([...all.map((m) => m.id)].sort());
  });

  it('the exact 512 KiB ceiling on the finished HTTP body (real cursor included): a page of exactly 524,288 bytes is kept, one byte more defers the last message, which starts the next page', async () => {
    const big = 'b'.repeat(63 * 1024);
    /** A thread of 8 big messages, then `filler` (body of `fillerBytes` ASCII bytes), then a big tail that never fits. */
    const thread = async (tag: string, fillerBytes: number) => {
      const ids: string[] = [];
      let prev: WMsg | undefined;
      for (let i = 0; i < 10; i++) {
        const fromBob = i % 2 === 0;
        const body = i === 8 ? 'f'.repeat(fillerBytes) : big;
        prev = await send(fromBob ? 'bob' : 'alphabot', { to: fromBob ? 'alphabot' : 'bob', title: `${tag} ${i}`, body, ...(prev ? { reply_to: prev.id } : {}) });
        ids.push(prev.id);
      }
      return ids;
    };
    const page = async (ids: string[]) => {
      const r = await bob.raw<Conv>('conversation_get', { id: ids[0], limit: 20 });
      expect(r.status).toBe(200);
      return { size: Buffer.byteLength(r.text, 'utf8'), conv: (r.body as { ok: true; result: Conv }).result };
    };
    const CEILING = 512 * 1024;
    // Probe: the same shape with a 1-byte filler gives the size of the first nine messages plus the real cursor.
    const probe = await page(await thread('Probe', 1));
    expect(probe.conv.messages).toHaveLength(9);
    expect(probe.conv.next_cursor).toBeDefined();
    const room = CEILING - probe.size;
    expect(room).toBeGreaterThan(100);
    // Exactly at the ceiling: kept whole.
    const exactIds = await thread('Exact', 1 + room);
    const exact = await page(exactIds);

    expect(exact.conv.messages.map((m) => m.id)).toEqual(exactIds.slice(0, 9));
    expect(exact.conv.next_cursor).toBeDefined();
    expect(exact.size).toBe(CEILING);
    // One byte over: the filler is deferred and starts the next page.
    const overIds = await thread('Overs', 2 + room);
    const over = await page(overIds);
    expect(over.size).toBeLessThanOrEqual(CEILING);
    expect(over.conv.messages.map((m) => m.id)).toEqual(overIds.slice(0, 8));
    const next = await bob.call<Conv>('conversation_get', { id: overIds[0], limit: 20, cursor: over.conv.next_cursor });
    expect(next.messages.map((m) => m.id)).toEqual(overIds.slice(8));
    expect(next.next_cursor).toBeUndefined();
  });

  it('a body over 64 KB is cut at a code-point boundary (truncated); a snippet is ≤ 300 code points and never splits one', async () => {
    const body = 'é😀'.repeat(15_000); // 6 bytes per pair: 90,000 bytes
    const m = await send('bob', { to: 'alphabot', title: 'Wide body', body });
    const c = await bob.call<Conv>('conversation_get', { id: m.id });
    const got = c.messages[0]!;
    expect(got.truncated).toBe(true);
    expect(Buffer.byteLength(got.body, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(got.body).not.toContain('\uFFFD');
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(got.body)).toBe(false);
    const t = (await allThreads(bob)).find((x) => x.thread_id === m.thread_id)!;
    expect([...t.snippet].length).toBeLessThanOrEqual(300);
    expect(t.snippet).not.toContain('\uFFFD');
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(t.snippet)).toBe(false);
    expect(t.snippet.startsWith('é😀')).toBe(true);
  });

  it('options and due_at of a message are shown in conversation_get; id_at is the id time', async () => {
    const dueAt = h.clock.now() + 3 * 24 * 60 * 60 * 1000;
    const m = await send('bob', { to: 'alphabot', title: 'With options', options: ['One', 'Two'], due_at: dueAt });
    const c = await bob.call<Conv>('conversation_get', { thread_id: m.thread_id });
    expect(c.messages[0]).toMatchObject({ options: ['One', 'Two'], due_at: new Date(dueAt).toISOString(), id_at: new Date(decodeTime(m.id)).toISOString() });
  });
});

describe('jump matches a thread on its eligible subjects (§9.3.8: threadsFor(ctx, {match}))', () => {
  interface JumpOut {
    conversations: { thread_id: string; title: string; participants: string[]; space: string }[];
  }
  it('a query present only in a visible reply finds the thread, titled by its oldest visible message', async () => {
    const root = await send('bob', { to: 'alphabot', title: 'Kiwi orchard root' });
    await send('alphabot', { to: 'bob', title: 'Zq mango reply', reply_to: root.id });
    const j = await bob.call<JumpOut>('jump', { query: 'zq mango', limit: 10 });
    expect(j.conversations).toEqual([{ thread_id: root.thread_id, title: 'Kiwi orchard root', participants: ['bob', 'alphabot'], space: 'handoff' }]);
    // The same thread as conversations({match}).
    expect((await allThreads(bob, { match: 'zq mango' })).map((t) => t.thread_id)).toEqual([root.thread_id]);
  });

  it('the inverse: a query present only in a denied reply finds nothing for bob, the thread for alice', async () => {
    const q = 'visible root (denied';
    expect(u.mail.deniedReply.title.toLowerCase()).toContain(q);
    expect(u.mail.visibleRoot.title.toLowerCase()).not.toContain(q);
    expect((await bob.call<JumpOut>('jump', { query: q, limit: 10 })).conversations).toEqual([]);
    expect(await allThreads(bob, { match: q })).toEqual([]);
    const alice = await u.session('alice');
    expect((await alice.call<JumpOut>('jump', { query: q, limit: 10 })).conversations.map((c) => [c.thread_id, c.title])).toEqual([[u.mail.visibleRoot.thread_id, u.mail.visibleRoot.title]]);
  });
});

describe('human-caller walk as bob over REST (new ops)', () => {
  for (const name of ['conversations', 'conversation_get'] as const) it(`walk ${name}: each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, cw.walk(name));
});

describe('inbox turned off, archive (last: they change the world)', () => {
  it('a thread whose space stops being an inbox after resolution yields nothing (no thread, no sidecar)', async () => {
    const dora = await u.session('dora');
    expect((await allThreads(dora)).length).toBeGreaterThan(0);
    // Resolve the open studio mail first (an inbox with open messages cannot be turned off).
    const open = await u.client('dora').call<{ messages: { id: string; rev: number }[] }>('handoff_inbox', { space: 'studio' });
    for (const m of open.messages) await u.client('dora').call('handoff_ack', { id: m.id, expected_rev: m.rev, status: 'done' });
    await u.client('alice').call('admin_space_update', { slug: 'studio', inbox: false });
    expect(await allThreads(dora)).toEqual([]);
    expect(missingShape(await dora.raw('conversation_get', { id: u.mail.studioToDora.id }))).toBe(missingShape(await dora.raw('conversation_get', { id: RANDOM_ID })));
    await u.client('alice').call('admin_space_update', { slug: 'studio', inbox: true });
    expect((await allThreads(dora)).length).toBeGreaterThan(0);
  });

  for (const [name, check] of Object.entries(cw.archiveCells)) it(name, check);
});

describe('id_at of imported threads (round 4 nit)', () => {
  it('a restore-imported thread keeps its original id times, an as-new-imported one gets the import time; both order by id_at', async () => {
    const src = await startHarness();
    const tgt = await startHarness();
    try {
      const w = buildWorld(src);
      const c = (n: 'alice-helper' | 'alphabot') => makeClient('rest', src, w.tokens[n]);
      const root = (await c('alice-helper').call<Sent>('handoff_send', { to: 'alphabot', title: 'Imported root', body: 'x' })).message;
      const reply = (await c('alphabot').call<Sent>('handoff_send', { to: 'alice-helper', title: 'Imported reply', body: 'y', reply_to: root.id })).message;
      const exp = await makeClient('rest', src, w.tokens.alice).call<{ download_path: string }>('export', { space: 'handoff', mode: 'full' });
      const res = await fetch(`${src.url}${exp.download_path}`, { headers: { authorization: `Bearer ${w.tokens.alice}` } });
      const archive = new Uint8Array(await res.arrayBuffer());
      tgt.clock.advanceDays(10);
      const admin = createSuperadmin(tgt.core, 'alice', ALICE_PASSWORD);
      const token = issueToken(tgt.core, admin.id).token;
      for (const [space, mode] of [['mail-restored', 'restore'], ['mail-new', 'as-new']] as const) {
        const r = await fetch(`${tgt.url}/api/v1/import?space=${space}&mode=${mode}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/gzip' }, body: archive });
        expect(r.status, mode).toBe(200);
      }
      const alice = await sessionLogin(tgt, 'alice', ALICE_PASSWORD);
      const threads = (await alice.call<Threads>('conversations', { limit: 50 })).threads;
      expect(threads.map((t) => t.space).sort()).toEqual(['mail-new', 'mail-restored']);
      const restored = await alice.call<Conv>('conversation_get', { thread_id: root.id });
      expect(restored.messages.map((m) => [m.id, m.id_at])).toEqual([
        [root.id, new Date(decodeTime(root.id)).toISOString()],
        [reply.id, new Date(decodeTime(reply.id)).toISOString()],
      ]);
      const asNew = await alice.call<Conv>('conversation_get', { thread_id: threads.find((t) => t.space === 'mail-new')!.thread_id });
      expect(asNew.messages).toHaveLength(2);
      for (const m of asNew.messages) {
        expect(Date.parse(m.id_at)).toBeGreaterThanOrEqual(Date.parse(restored.messages[1]!.id_at) + 9 * 24 * 60 * 60 * 1000);
        expect(m.id_at).toBe(new Date(decodeTime(m.id)).toISOString());
      }
      expect(asNew.messages.map((m) => m.id_at)).toEqual([...asNew.messages.map((m) => m.id_at)].sort());
      // The envelope created_at (1.20 projection) is kept: it is not the id time after as-new.
      const inbox = await alice.call<{ messages: { id: string; created_at: string }[] }>('handoff_inbox', { box: 'all', include_done: true, space: 'mail-new' });
      const env = inbox.messages.find((m) => m.id === asNew.messages[0]!.id)!;
      expect(env.created_at).not.toBe(asNew.messages[0]!.id_at);
    } finally {
      await src.close();
      await tgt.close();
    }
  });
});
