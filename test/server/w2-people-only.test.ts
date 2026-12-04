// W2's people-only ops (today, recents, space_pin) at the HTTP layer (spec §9.0.2g, §9.4.1 T1 and T4): their answers to
// a mixed Guest are the same whole envelopes with 0 and with > 50 pending Guest messages, and a Guest-only person never
// learns that they exist, also after its last Guest space is archived.
//
// Twin worlds are cloned from one database (test/helpers/twin.ts), so every common row has the same id in both; they
// then differ only in the Guest mail. Envelopes are compared whole: status, the headers the API sets, the body and
// every continuation, only cursor values masked; the clock is held still so `now` and ages match byte for byte.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { createSpace } from '../../src/core/spaces.js';
import { issueToken } from '../../src/core/tokens.js';
import { setReadMark } from '../../src/store/readmarks.js';
import type { Role } from '../../src/store/types.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes, cloneHarness, envelopeOf } from '../helpers/twin.js';
import { sessionLogin } from '../helpers/uiworld.js';

const W2_OPS = ['today', 'recents', 'space_pin'] as const;
const DORA_PASSWORD = 'w2-people-only-dora-password-123';
/** Pending Guest messages to dora in the "many" world: more than the 50 rows handoff_inbox shows. */
const GUEST_PENDING = 56;
/** Of those, already received at their current content. */
const GUEST_RECEIVED = 6;

const open: Harness[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (open.length) await open.pop()!.close();
});

const pid = (h: Harness, name: string): string => (h.core.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string }).id;
const sid = (h: Harness, slug: string): string => (h.core.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: string }).id;
function grant(h: Harness, w: World, space: string, who: string, role: Role): void {
  setGrant(h.core, { spaceId: sid(h, space), scope: 'space', pathPrefix: null, docId: null, role, subjectType: 'principal', subjectId: pid(h, who) }, w.principals.alice.id);
}

async function restToolList(h: Harness, token: string): Promise<string[]> {
  const r = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${token}` } });
  const d = (await r.json()) as { paths: Record<string, { post?: { operationId: string } }> };
  return Object.entries(d.paths)
    .filter(([p]) => p.startsWith('/api/v1/ops/'))
    .map(([, v]) => v.post!.operationId)
    .sort();
}

describe('today, recents and the space_pin receipt: whole envelopes with 0 and > 50 pending Guest messages (T1)', () => {
  it('dora (Guest on handoff, reader of recipes, writer in studio): every envelope is equal; the legacy surfaces still differ', async () => {
    const a = await startHarness();
    open.push(a);
    const w = buildWorld(a);
    const alice = w.client('alice');
    const dora = createPrincipal(a.core, { name: 'dora', kind: 'human', trust: 'trusted', password: DORA_PASSWORD }, w.principals.alice.id);
    const doraToken = issueToken(a.core, dora.id, { label: 'dora test', createdBy: w.principals.alice.id }).token;
    createSpace(a.core, { slug: 'studio', name: 'Studio', inbox: true }, w.principals.alice.id);
    grant(a, w, 'handoff', 'dora', 'guest');
    grant(a, w, 'recipes', 'dora', 'read');
    grant(a, w, 'studio', 'dora', 'write');
    const soup = (await alice.call<{ doc: { id: string } }>('write', { space: 'recipes', path: 'soup.md', content: '# Soup for dora\n\nA recipe.\n', message: 'seed' })).doc;
    setReadMark(a.core.db, dora.id, soup.id, 1, a.core.now());
    // A second eligible mark, so a recents page of one has a continuation that the twin actually follows.
    const stew = (await alice.call<{ doc: { id: string } }>('write', { space: 'recipes', path: 'stew.md', content: '# Stew for dora\n\nA second recipe.\n', message: 'seed' })).doc;
    setReadMark(a.core.db, dora.id, stew.id, 1, a.core.now());
    // Identical ordinary mail in both worlds: two open studio messages to dora (a today page of one has a continuation),
    // and dora's own message in handoff.
    const studio = (await alice.call<{ message: { id: string } }>('handoff_send', { to: 'dora', title: 'Studio plan for dora', body: 'Studio plan.', space: 'studio' })).message;
    const studio2 = (await alice.call<{ message: { id: string } }>('handoff_send', { to: 'dora', title: 'Studio follow-up for dora', body: 'Follow-up.', space: 'studio' })).message;
    await makeClient('rest', a, doraToken).call('handoff_send', { to: 'alice', title: 'Dora plan in handoff', body: 'Plan.', space: 'handoff' });

    // The twin: a copy now; then only `many` gets > 50 pending Guest messages to dora (two due within 48 h).
    const none = await cloneHarness(a);
    open.push(none);
    const many = a;
    for (let i = 0; i < GUEST_PENDING; i++) {
      await alice.call('handoff_send', {
        to: 'dora',
        title: `Handoff plan for dora ${i}`,
        body: `Guest mail ${i}.`,
        space: 'handoff',
        ...(i < 2 ? { due_at: many.core.now() + 3 * 60 * 60 * 1000 } : {}),
      });
    }
    many.core.db
      .prepare('UPDATE handoff_messages SET received_rev = content_rev, received_at = ? WHERE doc_id IN (SELECT m.doc_id FROM handoff_messages m JOIN documents d ON d.id = m.doc_id WHERE m.recipient_id = ? AND d.space_id = ? ORDER BY m.doc_id LIMIT ?)')
      .run(many.core.now(), dora.id, sid(many, 'handoff'), GUEST_RECEIVED);

    const clients = async (h: Harness): Promise<Record<'token' | 'session', Client>> => ({
      token: makeClient('rest', h, doraToken),
      session: await sessionLogin(h, 'dora', DORA_PASSWORD),
    });
    const worlds = { none: await clients(none), many: await clients(many) };

    // The same sequence in both worlds, the clock held still: reads, then pin writes (receipts), then a visit.
    const reads: [string, Record<string, unknown>][] = [
      ['today', {}],
      ['today', { limit: 1 }],
      ['recents', {}],
      ['recents', { limit: 1 }],
    ];
    const pins: Record<string, unknown>[] = [
      { space: 'studio', pinned: true },
      { space: 'recipes', pinned: true, before: 'studio' },
      { space: 'studio', pinned: false },
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    const run = async (c: Client) => {
      const out: unknown[] = [];
      for (const [op, input] of reads) out.push({ op, input, pages: await allPageEnvelopes(c, op, input) });
      for (const input of pins) out.push({ op: 'space_pin', input, receipt: envelopeOf(await c.raw('space_pin', input)) });
      out.push({ op: 'today', mark_visit: true, pages: await allPageEnvelopes(c, 'today', { mark_visit: true }) });
      for (const [op, input] of reads) out.push({ op, input, again: await allPageEnvelopes(c, op, input) });
      return out;
    };
    for (const cred of ['token', 'session'] as const) {
      const got0 = await run(worlds.none[cred]);
      const gotMany = await run(worlds.many[cred]);
      expect(gotMany, cred).toEqual(got0);
      const envelopes = JSON.parse(JSON.stringify(got0)) as { pages?: unknown[]; receipt?: unknown; again?: unknown[] }[];
      for (const e of envelopes.flatMap((x) => [...(x.pages ?? []), ...(x.again ?? []), ...(x.receipt ? [x.receipt] : [])]) as { status: number }[]) {
        expect(e.status, cred).toBe(200);
        expect(e, cred).not.toHaveProperty('body.handoff');
      }
      // Positive controls: the compared envelopes are not empty.
      expect(JSON.stringify(got0), cred).toContain(studio.id);
      expect(JSON.stringify(got0), cred).toContain(soup.id);
      for (const id of [studio2.id, stew.id]) expect(JSON.stringify(got0), cred).toContain(id);
      // Continuations are compared, not just their absence: each page-of-one read is two envelopes, the first carrying
      // a cursor, in both worlds, before and after the visit.
      type Paged = { op: string; input?: { limit?: number }; pages?: { body: { result: { next_cursor?: string } } }[]; again?: Paged['pages'] };
      const paged = (envelopes as Paged[]).filter((e) => e.input?.limit === 1);
      expect(paged.map((x) => x.op), cred).toEqual(['today', 'recents', 'today', 'recents']);
      for (const x of paged) {
        const pages = (x.pages ?? x.again)!;
        expect(pages, `${cred} ${x.op}`).toHaveLength(2);
        expect(pages[0]!.body.result.next_cursor, `${cred} ${x.op}`).toBe('<cursor>');
        expect(pages[1]!.body.result.next_cursor, `${cred} ${x.op}`).toBeUndefined();
      }
      expect((envelopes[4] as { receipt: { body: unknown } }).receipt.body).toEqual({ ok: true, result: { space: 'studio', pinned: true } });
    }
    vi.useRealTimers();

    // The legacy hint on an existing op still counts the Guest inbox in each world (not held equal).
    for (const cred of ['token', 'session'] as const) {
      const s0 = (await worlds.none[cred].raw('spaces', {})).body as { handoff?: { inbox_waiting: number } };
      const sMany = (await worlds.many[cred].raw('spaces', {})).body as typeof s0;
      // Both worlds: the two open studio messages; `many` also its unreceived Guest mail.
      expect(s0.handoff?.inbox_waiting, cred).toBe(2);
      expect(sMany.handoff?.inbox_waiting, cred).toBe(2 + GUEST_PENDING - GUEST_RECEIVED);
    }
  }, 120_000);
});

describe('a Guest-only person never sees today, recents or space_pin, also after its last Guest space is archived (T4)', () => {
  it('erin: not advertised, and each is the exact unknown-op answer, with a token and a session, before and after the archive', async () => {
    const h = await startHarness();
    open.push(h);
    const w = buildWorld(h);
    const erin = createPrincipal(h.core, { name: 'erin', kind: 'human', trust: 'trusted', password: 'w2-people-only-erin-password-123' }, w.principals.alice.id);
    const erinToken = issueToken(h.core, erin.id, { label: 'erin test', createdBy: w.principals.alice.id }).token;
    grant(h, w, 'handoff', 'erin', 'guest');
    const zoe = createPrincipal(h.core, { name: 'zoe', kind: 'human', trust: 'trusted' }, w.principals.alice.id);
    const zoeToken = issueToken(h.core, zoe.id, { label: 'zoe test', createdBy: w.principals.alice.id }).token;
    const personalRows = () => ['visits', 'space_pins', 'read_marks'].map((t) => (h.core.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
    const rows0 = personalRows();
    const inputs: Record<string, Record<string, unknown>> = { today: { mark_visit: true }, recents: {}, space_pin: { space: 'handoff', pinned: true } };

    const check = async (label: string) => {
      const listed = await restToolList(h, erinToken);
      for (const op of W2_OPS) expect(listed, `${label} ${op}`).not.toContain(op);
      for (const c of [makeClient('rest', h, erinToken), await sessionLogin(h, 'erin', 'w2-people-only-erin-password-123')]) {
        const none = await c.raw('no_such_op', {});
        expect(none.status).toBe(404);
        for (const op of W2_OPS) {
          for (const input of [inputs[op]!, {}]) {
            const r = await c.raw(op, input);
            expect({ status: r.status, body: r.body }, `${label} ${op} ${JSON.stringify(input)}`).toEqual({ status: none.status, body: none.body });
          }
        }
      }
      expect(personalRows(), label).toEqual(rows0);
    };

    await check('before archive');
    await w.client('alice').call('admin_space_archive', { slug: 'handoff' });
    await check('after archive (archived-only Guest)');
    // Positive control: zoe, a person with no membership at all (not a Guest), has them.
    const zoeOps = await restToolList(h, zoeToken);
    for (const op of W2_OPS) expect(zoeOps, op).toContain(op);
    expect((await makeClient('rest', h, zoeToken).raw('recents', {})).status).toBe(200);
  });
});
