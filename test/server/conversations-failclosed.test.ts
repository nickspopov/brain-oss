// One exact-id live-read eligibility check for the mail views (re-review of W3, blocker): a row that the candidate
// query admits but that `requireDoc(ctx, {id}, 'read')` refuses is removed before anything is projected — matching,
// grouping, titles, counts, links (linked-thread headers included), ranking, paging and continuations — so the views
// answer exactly as in a world without that row: a normal 200 with readable siblings and unrelated threads, no
// placeholder, no cursor position, never a 500. The refusal is injected into requireDoc for chosen document ids only.
//
// The twin: one world is built, then copied (same ids, same tokens); in the copy `none` the refused rows are deleted
// (absent from every mail view), in `refused` they stay live and the guard refuses them. Every response is compared as
// the complete raw envelope over all pages, only cursor values masked.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import type * as Guard from '../../src/core/guard.js';
import { createPrincipal } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes, cloneHarness } from '../helpers/twin.js';
import { missingShape } from '../helpers/uiworld.js';

const refused = vi.hoisted(() => new Set<string>());

vi.mock('../../src/core/guard.js', async (importOriginal) => {
  const m = await importOriginal<typeof Guard>();
  const { notFound } = await import('../../src/core/errors.js');
  return {
    ...m,
    requireDoc: (...args: Parameters<typeof m.requireDoc>) => {
      const ref = args[1];
      if (ref.id !== undefined && refused.has(ref.id)) throw notFound();
      return m.requireDoc(...args);
    },
  };
});

interface Msg {
  id: string;
  thread_id: string;
}

let h: Harness;
let none: Harness;
let bob: Client;
let bobNone: Client;
let bobToken: string;
let root: Msg;
let reply: Msg;
/** Readable rows (both worlds) and refused rows (live only in `h`), by role in the scenario. */
const m: Record<string, Msg> = {};
const REFUSED = ['oldest', 'middle', 'only', 'newest'] as const;
const SECRET = 'zq-refused';

beforeAll(async () => {
  h = await startHarness();
  const w = buildWorld(h);
  const p = createPrincipal(h.core, { name: 'bob', kind: 'human', trust: 'trusted' }, w.principals.alice.id);
  setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'write', subjectType: 'principal', subjectId: p.id }, w.principals.alice.id);
  setGrant(h.core, { spaceId: w.spaces.shared.id, scope: 'space', pathPrefix: null, docId: null, role: 'read', subjectType: 'principal', subjectId: p.id }, w.principals.alice.id);
  bobToken = issueToken(h.core, p.id, { label: 'bob test', createdBy: w.principals.alice.id }).token;
  bob = makeClient('rest', h, bobToken);
  const alphabot = w.client('alphabot');
  const send = async (c: Client, input: Record<string, unknown>): Promise<Msg> =>
    (await c.call<{ message: Msg }>('handoff_send', { body: `${String(input.title)} body.`, ...input })).message;
  const doc = async (path: string, title: string): Promise<string> =>
    (await w.client('alice').call<{ doc: { id: string } }>('write', { space: 'shared', path, content: `# ${title}\n\nText.\n`, message: 'seed' })).doc.id;
  const plainDoc = await doc('w3/plain.md', 'Plain readable doc');
  const refusedOnlyDoc = await doc('w3/zq-refused-doc.md', 'zq-refused linked doc');

  // The fail-closed pair of the earlier test, kept: root (readable), reply (refused newest of its thread).
  root = await send(bob, { to: 'alphabot', title: 'Root for bob' });
  reply = await send(alphabot, { to: 'bob', title: 'Reply to bob', body: 'Reply body zq-secret-reply.', reply_to: root.id });
  m.unrelated = await send(bob, { to: 'alphabot', title: 'Unrelated older thread' });
  // A thread whose oldest row (its root, which gives the title) is refused; the readable reply carries the thread.
  m.oldest = await send(alphabot, { to: 'bob', title: `${SECRET} oldest subject`, body: `${SECRET} oldest body`, related_to: [{ kind: 'doc', id: refusedOnlyDoc }] });
  m.afterOldest = await send(bob, { to: 'alphabot', title: 'Readable reply after a refused root', reply_to: m.oldest.id });
  m.linked = await send(bob, { to: 'alphabot', title: 'Linked thread' });
  // A long thread with a refused row in the middle: off the first page of conversation_get(limit 1).
  m.pagedRoot = await send(bob, { to: 'alphabot', title: 'Paged thread' });
  m.middle = await send(alphabot, { to: 'bob', title: `${SECRET} middle subject`, body: `${SECRET} middle body`, reply_to: m.pagedRoot.id, related_to: [{ kind: 'message', id: m.linked.id }] });
  // A thread of one refused row; a readable message links to it (a link to a refused message is no link).
  m.only = await send(alphabot, { to: 'bob', title: `${SECRET} only subject`, body: `${SECRET} only body` });
  m.pagedLast = await send(bob, { to: 'alphabot', title: 'Paged thread, last', reply_to: m.middle.id, related_to: [{ kind: 'message', id: m.only.id }, { kind: 'doc', id: plainDoc }] });
  // The newest row of all: a refused reply with a distinctive subject and links (to a thread and to a document).
  m.one = await send(bob, { to: 'alphabot', title: 'Thread one' });
  m.newest = await send(alphabot, {
    to: 'bob',
    title: `${SECRET} newest subject`,
    body: `${SECRET} newest body`,
    reply_to: m.one.id,
    related_to: [{ kind: 'message', id: m.linked.id }, { kind: 'doc', id: refusedOnlyDoc }],
  });

  // The world without the refused rows: a copy in which they are deleted (gone from every mail view and link).
  none = await cloneHarness(h);
  const del = none.core.db.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?');
  for (const k of REFUSED) del.run(Date.now(), m[k]!.id);
  bobNone = makeClient('rest', none, bobToken);
});

afterAll(async () => {
  await none?.close();
  await h?.close();
});

describe('a row the exact live-read check refuses is absent from the mail views', () => {
  it('before the refusal both views answer with the bodies (positive control)', async () => {
    const c = await bob.call<{ messages: { id: string; body: string }[] }>('conversation_get', { thread_id: root.thread_id });
    expect(c.messages.map((x) => x.id)).toEqual([root.id, reply.id]);
    expect(c.messages[1]!.body).toContain('zq-secret-reply');
    const l = await bob.call<{ threads: { thread_id: string; snippet: string }[] }>('conversations', {});
    expect(l.threads.find((t) => t.thread_id === root.thread_id)!.snippet).toContain('zq-secret-reply');
  });

  it('one refused reply: a normal 200 index with its readable sibling and every other thread; by its id ≡ missing at any limit', async () => {
    refused.add(reply.id);
    try {
      const r = await bob.raw('conversations', {});
      expect(r.status).toBe(200);
      const threads = (r.body as { result: { threads: { thread_id: string; title: string; count: number; snippet: string }[] } }).result.threads;
      const t = threads.find((x) => x.thread_id === root.thread_id)!;
      expect(t).toMatchObject({ title: 'Root for bob', count: 1, snippet: 'Root for bob body.' });
      expect(threads.map((x) => x.thread_id)).toContain(m.unrelated!.thread_id);
      expect(r.text).not.toContain('zq-secret-reply');
      expect(r.text).not.toContain('Reply to bob');
      for (const limit of [undefined, 1, 2]) {
        const lim = limit !== undefined ? { limit } : {};
        const byId = await bob.raw('conversation_get', { id: reply.id, ...lim });
        expect(missingShape(byId), `id, limit ${limit}`).toBe(missingShape(await bob.raw('conversation_get', { id: RANDOM_ID, ...lim })));
        const pages = await allPageEnvelopes(bob, 'conversation_get', { thread_id: root.thread_id, ...lim });
        expect(pages, `thread, limit ${limit}`).toHaveLength(1);
        expect(pages[0]!.status).toBe(200);
        expect(JSON.stringify(pages)).not.toContain(reply.id);
        expect(JSON.stringify(pages)).not.toContain('zq-secret-reply');
        const byRoot = await allPageEnvelopes(bob, 'conversation_get', { id: root.id, ...lim });
        expect(byRoot).toEqual(pages);
      }
    } finally {
      refused.delete(reply.id);
    }
  });

  describe('raw all-pages twin: refused newest / oldest / off-page / only rows ≡ the world without them', () => {
    const indexInputs: Record<string, unknown>[] = [
      {},
      { limit: 1 },
      { limit: 2 },
      { limit: 3 },
      { match: SECRET },
      { match: 'subject' },
      { match: 'thread' },
      { match: 'paged', limit: 1 },
      { participant: 'alphabot', limit: 2 },
      { with: 'bob', limit: 1 },
      { state: 'waiting', limit: 1 },
      { state: 'open', limit: 1 },
      { state: 'closed' },
      { exclude_waiting_on_me: true, limit: 1 },
      { space: 'handoff', limit: 2 },
    ];
    const jumpInputs = [{ query: SECRET }, { query: 'subject' }, { query: 'thread' }, { query: 'paged', limit: 10 }, { query: 'readable' }];
    const getInputs = (): Record<string, unknown>[] => {
      const ids = Object.values(m).map((x) => x.id);
      const threads = [...new Set(Object.values(m).map((x) => x.thread_id))];
      const refs = [...ids.map((id) => ({ id })), ...threads.map((thread_id) => ({ thread_id }))];
      return refs.flatMap((ref) => [ref, { ...ref, limit: 1 }, { ...ref, limit: 2 }]);
    };
    const refusedTexts = (): string[] => [SECRET, ...REFUSED.map((k) => m[k]!.id).filter((id) => id !== m.oldest!.id)];

    it('conversations, conversation_get and jump: every page of every input equals the world without the rows', async () => {
      for (const k of REFUSED) refused.add(m[k]!.id);
      try {
        for (const input of indexInputs) {
          const here = await allPageEnvelopes(bob, 'conversations', input);
          expect(here.every((p) => p.status === 200), `conversations ${JSON.stringify(input)}`).toBe(true);
          expect(here, `conversations ${JSON.stringify(input)}`).toEqual(await allPageEnvelopes(bobNone, 'conversations', input));
          for (const t of refusedTexts()) expect(JSON.stringify(here), `conversations ${JSON.stringify(input)}`).not.toContain(t);
        }
        for (const input of getInputs()) {
          const here = await allPageEnvelopes(bob, 'conversation_get', input);
          expect(here, `conversation_get ${JSON.stringify(input)}`).toEqual(await allPageEnvelopes(bobNone, 'conversation_get', input));
          expect(JSON.stringify(here), `conversation_get ${JSON.stringify(input)}`).not.toContain(SECRET);
        }
        // jump's conversations kind is built on the same thread population (threadsFor). Its docs kind is `search`'s
        // population, which the requireDoc-only injection here does not reach; it is compared only for its status.
        const jumpConversations = async (c: Client, input: Record<string, unknown>) => {
          const r = await c.raw('jump', input);
          return { status: r.status, conversations: (r.body as { result?: { conversations: unknown[] } }).result?.conversations };
        };
        for (const input of jumpInputs) {
          const here = await jumpConversations(bob, input);
          expect(here.status).toBe(200);
          expect(here, `jump ${JSON.stringify(input)}`).toEqual(await jumpConversations(bobNone, input));
          expect(JSON.stringify(here), `jump ${JSON.stringify(input)}`).not.toContain(SECRET);
        }
        // Addressed refused message ids and the thread of refused rows only ≡ missing, whatever the limit.
        for (const lim of [{}, { limit: 1 }, { limit: 50 }]) {
          for (const k of REFUSED) {
            const r = await bob.raw('conversation_get', { id: m[k]!.id, ...lim });
            expect(missingShape(r), `${k} ${JSON.stringify(lim)}`).toBe(missingShape(await bob.raw('conversation_get', { id: RANDOM_ID, ...lim })));
          }
          const t = await bob.raw('conversation_get', { thread_id: m.only!.thread_id, ...lim });
          expect(missingShape(t)).toBe(missingShape(await bob.raw('conversation_get', { thread_id: RANDOM_ID, ...lim })));
        }
        // The readable subsets that remain: titles from readable rows, no link resolved from or to a refused row.
        const two = await bob.call<{ title: string; messages: { id: string }[]; related: unknown[]; related_docs: unknown[] }>('conversation_get', { thread_id: m.oldest!.thread_id });
        expect(two.title).toBe('Readable reply after a refused root');
        expect(two.messages.map((x) => x.id)).toEqual([m.afterOldest!.id]);
        const paged = await bob.call<{ messages: { id: string }[]; related: { thread_id: string }[]; related_docs: { title: string }[] }>('conversation_get', { thread_id: m.pagedRoot!.thread_id });
        expect(paged.messages.map((x) => x.id)).toEqual([m.pagedRoot!.id, m.pagedLast!.id]);
        expect(paged.related).toEqual([]);
        expect(paged.related_docs.map((d) => d.title)).toEqual(['Plain readable doc']);
      } finally {
        refused.clear();
      }
    });

    it('positive control: without the refusal the twins differ (the rows really are live and readable here)', async () => {
      const here = await allPageEnvelopes(bob, 'conversations', {});
      expect(here).not.toEqual(await allPageEnvelopes(bobNone, 'conversations', {}));
      expect(JSON.stringify(here)).toContain(`${SECRET} newest body`);
      const paged = await bob.call<{ messages: { id: string }[]; related: { title: string }[] }>('conversation_get', { thread_id: m.pagedRoot!.thread_id });
      expect(paged.messages.map((x) => x.id)).toEqual([m.pagedRoot!.id, m.middle!.id, m.pagedLast!.id]);
      expect(paged.related.map((x) => x.title)).toEqual(expect.arrayContaining([`${SECRET} only subject`]));
      const j = await bob.call<{ conversations: { title: string }[] }>('jump', { query: SECRET });
      expect(j.conversations.map((x) => x.title)).toEqual(expect.arrayContaining([`${SECRET} only subject`, `${SECRET} oldest subject`]));
    });
  });
});
