// The thread index over a large eligible space (re-review of W3, should-fix "argument limit on the actual index
// path"): `eligible()` in src/core/inbox.ts collected each space's rows with `rows.push(...visible(...))`, and a space
// with more rows than the engine accepts as call arguments (about 120,000 here) made the whole index fail. Here one
// inbox space holds 130,001 eligible messages — the seed, 125,000 single-message threads and then one thread of 5,000 —
// and the real REST operations answer: the index collects and aggregates every row, and the long thread opens.
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const SINGLE = 125_000;
const LONG = 5_000;

let h: Harness;
let bob: Client;
let longThread: string;
let newestSingle: string;

beforeAll(async () => {
  h = await startHarness();
  const w = buildWorld(h);
  const p = createPrincipal(h.core, { name: 'bob', kind: 'human', trust: 'trusted' }, w.principals.alice.id);
  setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'write', subjectType: 'principal', subjectId: p.id }, w.principals.alice.id);
  bob = makeClient('rest', h, issueToken(h.core, p.id, { label: 'bob test', createdBy: w.principals.alice.id }).token);
  const seed = (await bob.call<{ message: { id: string } }>('handoff_send', { to: 'alphabot', title: 'Seed', body: 'Seed body.' })).message.id;

  // Copies of the seed message (document, head revision, envelope) under new ids, in one transaction.
  const db = h.core.db;
  const cols = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name).filter((c) => c !== 'seq');
  const copy = (table: string, key: string, set: Record<string, string>) => {
    const c = cols(table);
    return db.prepare(`INSERT INTO ${table} (${c.join(', ')}) SELECT ${c.map((x) => (x in set ? set[x] : x)).join(', ')} FROM ${table} WHERE ${key} = @seed`);
  };
  const doc = copy('documents', 'id', { id: '@id', num: '@num', path: '@path', path_key: '@path_key', title: '@title' });
  let num = (db.prepare('SELECT max(num) AS n FROM documents').get() as { n: number }).n;
  const rev = copy('revisions', 'doc_id', { doc_id: '@id', path: '@path' });
  const msg = copy('handoff_messages', 'doc_id', { doc_id: '@id', thread_id: '@thread', reply_to: '@reply' });
  const next = monotonicFactory();
  db.transaction(() => {
    let prev: string | null = null;
    for (let i = 0; i < SINGLE + LONG; i++) {
      const id = next();
      const inLong = i >= SINGLE;
      if (i === SINGLE) longThread = id;
      if (!inLong) newestSingle = id;
      const path = `bob/bulk-${i}.md`;
      doc.run({ seed, id, num: ++num, path, path_key: path, title: inLong ? `Long ${i - SINGLE}` : `Single ${i}` });
      rev.run({ seed, id, path });
      msg.run({ seed, id, thread: inLong ? longThread : id, reply: inLong ? prev : null });
      if (inLong) prev = id;
    }
  })();
}, 300_000);

afterAll(async () => {
  await h?.close();
});

describe('a large eligible space through the real index path', () => {
  it(`conversations collects ${SINGLE + LONG + 1} eligible rows of one space, aggregates the long thread and pages`, async () => {
    const r = await bob.raw('conversations', { limit: 50 });
    expect(r.status).toBe(200);
    const { threads, next_cursor } = (r.body as { result: { threads: { thread_id: string; count: number }[]; next_cursor?: string } }).result;
    expect(threads).toHaveLength(50);
    expect(next_cursor).toBeTypeOf('string');
    // Every copy has the seed's updated_at: ties are ordered by thread id, newest first — the long thread, then singles.
    expect(threads[0]).toMatchObject({ thread_id: longThread, count: LONG });
    expect(threads[1]).toMatchObject({ thread_id: newestSingle, count: 1 });
  }, 300_000);

  it(`conversation_get opens the thread of ${LONG} messages`, async () => {
    const r = await bob.call<{ messages: { id: string }[]; next_cursor?: string }>('conversation_get', { thread_id: longThread, limit: 2 });
    expect(r.messages.map((x) => x.id)[0]).toBe(longThread);
    expect(r.next_cursor).toBeTypeOf('string');
  }, 300_000);
});
