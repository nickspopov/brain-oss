// Review W4 blocker 1: a person who can read more spaces than SQLite's expression depth (MAX_EXPR_DEPTH = 1000). A
// write in a space the caller cannot read must leave every complete digest response equal (the quiet world vs the
// private-write world); before the fix it turned an empty digest into `internal`. Its own file: the harness clock moves
// 16 days, and ULIDs are monotonic per process, so no other world shares this process.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { createSpace } from '../../src/core/spaces.js';
import { issueToken } from '../../src/core/tokens.js';
import type { SpaceRow } from '../../src/store/types.js';
import type { WriteResult } from '../helpers/api.js';
import { makeClient, type Client, type RawResponse } from '../helpers/clients/index.js';
import { buildWorld } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const TZ = 'Europe/Berlin';

interface Ev {
  id: string;
  verb: string;
  objects: { id: string }[];
  space: string;
}
interface Out {
  days: { date: string; events: Ev[] }[];
  next_cursor?: string;
}

const TRANSPORT_HEADERS = new Set(['date', 'connection', 'keep-alive']);
/** The complete public envelope of a response: status, API-set headers and body, cursor values masked. */
function envelope(r: RawResponse): string {
  const body = JSON.parse(r.text, (k, v: unknown) => (/cursor$/.test(k) && typeof v === 'string' ? '<cursor>' : v)) as unknown;
  const headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !TRANSPORT_HEADERS.has(k.toLowerCase())).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify({ status: r.status, headers, body });
}
/** Every page, each cursor followed with the same credential. */
async function walk(c: Client, input: Record<string, unknown>): Promise<{ envelopes: string[]; events: Ev[]; texts: string[] }> {
  const envelopes: string[] = [];
  const events: Ev[] = [];
  const texts: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i++) {
    const r = await c.raw<Out>('digest', { ...input, ...(cursor ? { cursor } : {}) });
    envelopes.push(envelope(r));
    texts.push(r.text);
    if (!r.body.ok) return { envelopes, events, texts };
    events.push(...r.body.result.days.flatMap((d) => d.events));
    cursor = r.body.result.next_cursor;
    if (!cursor) return { envelopes, events, texts };
  }
  throw new Error('too many pages');
}

describe('large ACL: more readable spaces than the SQL expression depth (quiet world vs a private write)', () => {
  let h: Harness;
  let wide: Client;
  let spaces: SpaceRow[];
  let alice: Client;
  const N = 1_050;

  beforeAll(async () => {
    h = await startHarness();
    const w = buildWorld(h);
    const owner = w.principals.alice;
    const person = createPrincipal(h.core, { name: 'wide', kind: 'human', trust: 'trusted', password: 'wide-person-password-123', admin: false }, owner.id);
    spaces = [];
    for (let i = 0; i < N; i++) {
      const s = createSpace(h.core, { slug: `wide-${String(i).padStart(4, '0')}` }, owner.id);
      setGrant(h.core, { spaceId: s.id, scope: 'space', pathPrefix: null, docId: null, role: 'read', subjectType: 'principal', subjectId: person.id }, owner.id);
      spaces.push(s);
    }
    createSpace(h.core, { slug: 'not-wide' }, owner.id);
    wide = makeClient('rest', h, issueToken(h.core, person.id, { label: 'wide', createdBy: owner.id }).token);
    alice = w.client('alice');
    // Everything written so far lies before the look-back of a default window.
    h.clock.advanceDays(16);
  }, 180_000);
  afterAll(async () => {
    await h?.close();
  });

  const inputs = [{ tz: TZ }, { tz: TZ, kinds: ['docs', 'notes'] }, { tz: TZ, limit: 1 }, { tz: TZ, per_actor: 1, notable_only: true }, { tz: TZ, author: 'alice' }];

  it('a write in a space the caller cannot read leaves every complete response equal (no internal error)', async () => {
    const quiet = [];
    for (const input of inputs) quiet.push((await walk(wide, input)).envelopes);
    expect(JSON.parse(quiet[0]![0]!).status).toBe(200);
    await alice.call<WriteResult>('write', { space: 'not-wide', path: 'private/recent.md', content: '# Recent private\n\nzqwideprivate\n', message: 'private write' });
    for (let i = 0; i < inputs.length; i++) expect((await walk(wide, inputs[i]!)).envelopes, JSON.stringify(inputs[i])).toEqual(quiet[i]);
  });

  it('a write in the last of the readable spaces is listed (positive control across space batches)', async () => {
    const last = spaces[N - 1]!;
    const id = (await alice.call<WriteResult>('write', { space: last.slug, path: 'notes/visible.md', content: '# Visible far away\n', message: 'visible write' })).doc!.id;
    const all = await walk(wide, { tz: TZ });
    expect(JSON.parse(all.envelopes[0]!).status).toBe(200);
    expect(all.events.filter((e) => e.objects.some((o) => o.id === id))).toEqual([expect.objectContaining({ verb: 'doc.created', space: last.slug })]);
    expect((await walk(wide, { tz: TZ, space: last.slug })).events.map((e) => e.objects[0]!.id)).toEqual([id]);
    const text = all.texts.join('\n');
    for (const m of ['zqwideprivate', 'not-wide']) expect(text.includes(m), m).toBe(false);
  });
});

