// Review fixes of W3 (review-code-w3-w5.md, W3 section; spec §9.0.2f–g, §9.3.5–9.3.6, §9.4.1 T1):
// - conversations / conversation_get are people-only UI ops: their raw HTTP envelopes are equal with 0 and with
//   more than 50 pending Guest messages (W3-B1), whole bodies and every continuation, only cursor values masked;
// - snippets and bodies come from one exact-id, authorized, bounded live-head reader that respects the read budget
//   and never records a read;
// - the candidate SQL carries the read predicate (another pair's mail is not materialized for an unrelated reader).
// The page builder and a long thread's maximum are unit-tested in test/unit/conversations-page.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eligibleThreads } from '../../src/core/conversations.js';
import { setGrant } from '../../src/core/grants.js';
import { contextForRow } from '../../src/core/guard.js';
import { createPrincipal } from '../../src/core/principals.js';
import { lastRead } from '../../src/core/readstate.js';
import { createSpace } from '../../src/core/spaces.js';
import { issueToken } from '../../src/core/tokens.js';
import type { PrincipalRow, Role } from '../../src/store/types.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes, cloneHarness } from '../helpers/twin.js';
import { sessionLogin } from '../helpers/uiworld.js';

const DORA_PASSWORD = 'conversations-twin-dora-password-123';
const BOB_PASSWORD = 'conversations-review-bob-password-123';
/** Pending Guest messages to dora in the "many" world: more than the 50 rows handoff_inbox shows. */
const GUEST_PENDING = 56;

const open: Harness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (open.length) await open.pop()!.close();
});

async function harness(): Promise<Harness> {
  const h = await startHarness();
  open.push(h);
  return h;
}

const pid = (h: Harness, name: string): string => (h.core.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string }).id;
const sid = (h: Harness, slug: string): string => (h.core.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: string }).id;
const rowOf = (h: Harness, name: string): PrincipalRow => h.core.db.prepare('SELECT * FROM principals WHERE name = ?').get(name) as PrincipalRow;
function grant(h: Harness, w: World, space: string, who: string, role: Role): void {
  setGrant(h.core, { spaceId: sid(h, space), scope: 'space', pathPrefix: null, docId: null, role, subjectType: 'principal', subjectId: pid(h, who) }, w.principals.alice.id);
}

interface Sent {
  message: { id: string; thread_id: string };
}

describe('conversations and conversation_get: raw HTTP twins with 0 and > 50 pending Guest messages (W3-B1, T1)', () => {
  it('dora (Guest on handoff, writer in studio): whole envelopes and continuations equal; the legacy hint still differs', async () => {
    const a = await harness();
    const w = buildWorld(a);
    const alice = w.client('alice');
    const dora = createPrincipal(a.core, { name: 'dora', kind: 'human', trust: 'trusted', password: DORA_PASSWORD }, w.principals.alice.id);
    const doraToken = issueToken(a.core, dora.id, { label: 'dora test', createdBy: w.principals.alice.id }).token;
    createSpace(a.core, { slug: 'studio', name: 'Studio', inbox: true }, w.principals.alice.id);
    grant(a, w, 'handoff', 'dora', 'guest');
    grant(a, w, 'studio', 'dora', 'write');
    grant(a, w, 'studio', 'alice', 'write');
    // Identical ordinary mail in both worlds: three studio threads (one with a reply), and dora's own handoff message.
    const t1 = (await alice.call<Sent>('handoff_send', { to: 'dora', title: 'Studio one', body: 'First studio thread.', space: 'studio' })).message;
    await makeClient('rest', a, doraToken).call('handoff_send', { to: 'alice', title: 'Studio one, reply', body: 'Reply.', space: 'studio', reply_to: t1.id });
    const t2 = (await alice.call<Sent>('handoff_send', { to: 'dora', title: 'Studio two', body: 'Second.', space: 'studio' })).message;
    await alice.call('handoff_send', { to: 'dora', title: 'Studio three', body: 'Third.', space: 'studio' });
    await makeClient('rest', a, doraToken).call('handoff_send', { to: 'alice', title: 'Dora in handoff', body: 'Guest mail.', space: 'handoff' });

    // The twin: a copy now; only `many` then gets > 50 pending Guest messages to dora.
    const none = await cloneHarness(a);
    open.push(none);
    const many = a;
    for (let i = 0; i < GUEST_PENDING; i++) {
      await alice.call('handoff_send', { to: 'dora', title: `Handoff for dora ${i}`, body: `Guest mail ${i}.`, space: 'handoff' });
    }
    const clients = async (h: Harness): Promise<Record<'token' | 'session', Client>> => ({
      token: makeClient('rest', h, doraToken),
      session: await sessionLogin(h, 'dora', DORA_PASSWORD),
    });
    const worlds = { none: await clients(none), many: await clients(many) };
    const calls: [string, Record<string, unknown>][] = [
      ['conversations', {}],
      ['conversations', { limit: 1 }],
      ['conversations', { state: 'open', limit: 2 }],
      ['conversations', { participant: 'dora', limit: 1 }],
      ['conversations', { space: 'handoff' }],
      ['conversations', { match: 'dora' }],
      ['conversation_get', { thread_id: t1.thread_id }],
      ['conversation_get', { thread_id: t1.thread_id, limit: 1 }],
      ['conversation_get', { id: t2.id, limit: 1 }],
    ];
    for (const cred of ['token', 'session'] as const) {
      for (const [op, input] of calls) {
        const label = `${cred} ${op} ${JSON.stringify(input)}`;
        const got0 = await allPageEnvelopes(worlds.none[cred], op, input);
        const gotMany = await allPageEnvelopes(worlds.many[cred], op, input);
        expect(gotMany, label).toEqual(got0);
        for (const e of got0) {
          expect(e.status, label).toBe(200);
          expect(Object.keys(e.body as object).sort(), label).toEqual(['ok', 'result']);
        }
      }
      // Continuations really happen (3 threads at limit 1, 2 messages at limit 1).
      expect((await allPageEnvelopes(worlds.many[cred], 'conversations', { limit: 1 })).length).toBe(3);
      expect((await allPageEnvelopes(worlds.many[cred], 'conversation_get', { thread_id: t1.thread_id, limit: 1 })).length).toBe(2);
    }
    // The legacy surfaces still differ as intended (an existing op's hint counts the Guest inbox).
    for (const cred of ['token', 'session'] as const) {
      const s0 = (await worlds.none[cred].raw('spaces', {})).body as { handoff?: { inbox_waiting: number } };
      const sMany = (await worlds.many[cred].raw('spaces', {})).body as typeof s0;
      expect(sMany.handoff?.inbox_waiting, cred).toBe((s0.handoff?.inbox_waiting ?? 0) + GUEST_PENDING);
      expect((await worlds.many[cred].call<{ messages: unknown[] }>('handoff_inbox', {})).messages.length, cred).toBe(50);
    }
  });
});

describe('the shared live-head reader: read budget, no recorded read; the candidate SQL carries the read predicate', () => {
  async function mailWorld() {
    const h = await harness();
    const w = buildWorld(h);
    const bob = createPrincipal(h.core, { name: 'bob', kind: 'human', trust: 'trusted', password: BOB_PASSWORD }, w.principals.alice.id);
    const bobToken = issueToken(h.core, bob.id, { label: 'bob test', createdBy: w.principals.alice.id }).token;
    grant(h, w, 'handoff', 'bob', 'write');
    const bobClient = makeClient('rest', h, bobToken);
    const mine = (await bobClient.call<Sent>('handoff_send', { to: 'alphabot', title: 'Bob asks alphabot', body: '# Heading\n\nThe body of bob.' })).message;
    await w.client('alphabot').call('handoff_send', { to: 'bob', title: 'Alphabot answers', body: 'Answer body.', reply_to: mine.id });
    return { h, w, bob, bobToken, bobClient, mine };
  }

  it('conversations refuses with rate_limited when the read budget is spent, and charges its snippet bytes', async () => {
    const { h, bob, bobClient, mine } = await mailWorld();
    const ok = await bobClient.raw<{ threads: { snippet: string }[] }>('conversations', {});
    expect(ok.status).toBe(200);
    const snippets = (ok.body as { ok: true; result: { threads: { snippet: string }[] } }).result.threads.map((t) => t.snippet);
    expect(snippets).toEqual(['Answer body.']);
    // Spend the whole budget: both mail views answer rate_limited, like read.
    h.core.limiter.charge('read_bytes', bob.id, 1e12);
    const calls: [string, Record<string, unknown>][] = [
      ['conversations', {}],
      ['conversation_get', { thread_id: mine.thread_id }],
      ['read', { id: mine.id }],
    ];
    for (const [op, input] of calls) {
      const r = await bobClient.raw(op, input);
      expect(r.status, op).toBe(429);
      expect(r.body, op).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    }
  });

  it('snippet bytes are charged to read_bytes', async () => {
    const { h, bob, bobClient } = await mailWorld();
    const spy = vi.spyOn(h.core.limiter, 'charge');
    await bobClient.call('conversations', {});
    expect(spy).toHaveBeenCalledWith('read_bytes', bob.id, Buffer.byteLength('Answer body.', 'utf8'));
  });

  it('neither view records a read: no read state, no read mark, no read audit target', async () => {
    const { h, w, bob, mine } = await mailWorld();
    const session = await sessionLogin(h, 'bob', BOB_PASSWORD);
    const marks = () => (h.core.db.prepare('SELECT count(*) AS n FROM read_marks').get() as { n: number }).n;
    const marks0 = marks();
    await session.call('conversations', {});
    const c = await session.call<{ messages: { id: string; body: string }[] }>('conversation_get', { thread_id: mine.thread_id });
    expect(c.messages.map((m) => m.body.includes('The body of bob.') || m.body.includes('Answer body.'))).toEqual([true, true]);
    expect(marks()).toBe(marks0);
    const keys = [`p:${bob.id}`, ...(h.core.db.prepare('SELECT id FROM tokens WHERE principal_id = ?').all(bob.id) as { id: string }[]).map((t) => `t:${t.id}`)];
    for (const s of h.core.db.prepare('SELECT id_hash FROM sessions WHERE principal_id = ?').all(bob.id) as { id_hash: string }[]) keys.push(`s:${s.id_hash.slice(0, 16)}`);
    for (const m of c.messages) for (const k of keys) expect(lastRead(h.core, k, m.id), `${k} ${m.id}`).toBeUndefined();
    // Positive control: a `read` from the same session records its read under one of these keys.
    await session.call('read', { id: c.messages[0]!.id });
    expect(keys.some((k) => lastRead(h.core, k, c.messages[0]!.id) !== undefined)).toBe(true);
    const audited = h.core.db.prepare("SELECT count(*) AS n FROM audit WHERE op IN ('conversations', 'conversation_get') AND doc_id IS NOT NULL").get() as { n: number };
    expect(audited.n).toBe(0);
    void w;
  });

  it('another pair\'s mail in a shared inbox is not materialized for bob (rows fetched = bob\'s eligible rows)', async () => {
    const { h, w } = await mailWorld();
    for (let i = 0; i < 120; i++) await w.client('alice-helper').call('handoff_send', { to: 'alphabot', title: `Private ${i}`, body: 'Not for bob.' });
    // Count the rows the candidate SQL hands back: the context's core sees the database through a counting proxy.
    const db = h.core.db;
    let fetched = 0;
    const counting = (st: ReturnType<typeof db.prepare>) =>
      new Proxy(st, {
        get(t, k) {
          if (k === 'all') {
            return (...args: unknown[]) => {
              const r = (t.all as (...a: unknown[]) => unknown[])(...args);
              fetched += r.length;
              return r;
            };
          }
          const v = Reflect.get(t, k, t) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
    // The views only prepare statements on ctx.core.db.
    const dbProxy = { prepare: (sql: string) => (sql.startsWith('SELECT m.*') ? counting(db.prepare(sql)) : db.prepare(sql)) } as unknown as typeof db;
    const ctxOf = (name: string) => {
      const ctx = contextForRow(h.core, rowOf(h, name));
      return { ...ctx, core: Object.create(h.core, { db: { value: dbProxy } }) as typeof h.core };
    };
    const threads = eligibleThreads(ctxOf('bob'), {});
    expect(threads.map((t) => t.count)).toEqual([2]);
    expect(fetched).toBe(2);
    // alice (Admin of handoff) still sees every thread: the predicate is the mail rule, not a party filter.
    fetched = 0;
    const all = eligibleThreads(ctxOf('alice'), {});
    expect(all.length).toBe(121);
    expect(fetched).toBe(122);
  });
});
