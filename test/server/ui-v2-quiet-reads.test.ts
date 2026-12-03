// The people-only UI v2 reads and the legacy handoff hint, jump's audit row and its rate class (security review of
// W3/W5: W3-B1 shared with W5, W5-B1, W5 should-fix "jump bypasses the search rate class"; spec §9.0.2g, §9.4.1 T1).
//
// Twin worlds are cloned from one database (`VACUUM INTO`), so every common row has the same id in both; they then
// differ only in the hidden thing under test. Responses are compared as complete HTTP envelopes: status, the headers
// the API sets, the whole body and every continuation, with only cursor values masked.
import { afterEach, describe, expect, it } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { createSpace } from '../../src/core/spaces.js';
import { issueToken } from '../../src/core/tokens.js';
import { getOp, hasOp, listOps } from '../../src/ops/registry.js';
import type { Role } from '../../src/store/types.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes, cloneHarness } from '../helpers/twin.js';
import { NEW_OPS, sessionLogin } from '../helpers/uiworld.js';

const DORA_PASSWORD = 'quiet-reads-dora-password-123';
/** Pending Guest messages to dora in the "many" world: more than the 50 rows handoff_inbox shows. */
const GUEST_PENDING = 56;
/** Of those, already received at their current content (no longer `waiting` in the legacy hint). */
const GUEST_RECEIVED = 6;

const open: Harness[] = [];

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

async function harness(env?: Record<string, string>): Promise<Harness> {
  const h = await startHarness(env ? { env } : {});
  open.push(h);
  return h;
}

async function clone(a: Harness): Promise<Harness> {
  const h = await cloneHarness(a);
  open.push(h);
  return h;
}

const pid = (h: Harness, name: string): string => (h.core.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string }).id;
const sid = (h: Harness, slug: string): string => (h.core.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: string }).id;
function grant(h: Harness, w: World, space: string, who: string, role: Role, pathPrefix?: string): void {
  setGrant(
    h.core,
    { spaceId: sid(h, space), scope: pathPrefix ? 'path' : 'space', pathPrefix: pathPrefix ?? null, docId: null, role, subjectType: 'principal', subjectId: pid(h, who) },
    w.principals.alice.id,
  );
}

async function restToolList(h: Harness, token: string): Promise<string[]> {
  const r = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${token}` } });
  const d = (await r.json()) as { paths: Record<string, { post?: { operationId: string } }> };
  return Object.entries(d.paths)
    .filter(([p]) => p.startsWith('/api/v1/ops/'))
    .map(([, v]) => v.post!.operationId)
    .sort();
}

const peopleOnlyUiOps = (): string[] => listOps().filter((o) => o.peopleOnlyUi === true).map((o) => o.name);

describe('people-only UI reads carry no legacy handoff hint (W3-B1, §9.0.2g, T1)', () => {
  it('every new UI v2 op in the registry declares peopleOnlyUi; legacy ops do not', () => {
    const registered = NEW_OPS.filter((name) => hasOp(name));
    expect(registered).toEqual(expect.arrayContaining(['jump', 'catalog']));
    for (const name of registered) expect(getOp(name)!.peopleOnlyUi, name).toBe(true);
    expect(peopleOnlyUiOps().sort()).toEqual([...registered].sort());
  });

  it('dora (Guest on handoff): jump and catalog envelopes are equal with 0 and with > 50 pending Guest messages; legacy ops still differ', async () => {
    // --- the common world: dora is Guest on handoff, writer in the inbox space studio, reader of recipes ------------
    const a = await harness();
    const w = buildWorld(a);
    const alice = w.client('alice');
    const dora = createPrincipal(a.core, { name: 'dora', kind: 'human', trust: 'trusted', password: DORA_PASSWORD }, w.principals.alice.id);
    const doraToken = issueToken(a.core, dora.id, { label: 'dora test', createdBy: w.principals.alice.id }).token;
    createSpace(a.core, { slug: 'studio', name: 'Studio', inbox: true }, w.principals.alice.id);
    grant(a, w, 'handoff', 'dora', 'guest');
    grant(a, w, 'recipes', 'dora', 'read');
    grant(a, w, 'studio', 'dora', 'write');
    await alice.call('write', { space: 'recipes', path: 'plan-soup.md', content: '# Soup plan for dora\n\nA plan.\n', message: 'seed' });
    // Identical ordinary mail in both worlds: an open studio message to dora (the legacy hint is present in both),
    // and dora's own message in handoff.
    await alice.call('handoff_send', { to: 'dora', title: 'Studio plan for dora', body: 'Studio plan.', space: 'studio' });
    await makeClient('rest', a, doraToken).call('handoff_send', { to: 'alice', title: 'Dora plan in handoff', body: 'Plan.', space: 'handoff' });

    // --- the twin: a copy now; then only `many` gets > 50 pending Guest messages to dora -------------------------
    const none = await clone(a);
    const many = a;
    for (let i = 0; i < GUEST_PENDING; i++) {
      await alice.call('handoff_send', { to: 'dora', title: `Handoff plan for dora ${i}`, body: `Guest mail ${i}.`, space: 'handoff' });
    }
    // Some already received at their current content (status `received`, as an import leaves them), the rest unreceived.
    many.core.db
      .prepare('UPDATE handoff_messages SET received_rev = content_rev, received_at = ? WHERE doc_id IN (SELECT m.doc_id FROM handoff_messages m JOIN documents d ON d.id = m.doc_id WHERE m.recipient_id = ? AND d.space_id = ? ORDER BY m.doc_id LIMIT ?)')
      .run(many.core.now(), dora.id, sid(many, 'handoff'), GUEST_RECEIVED);

    const clients = async (h: Harness): Promise<Record<string, Client>> => ({
      token: makeClient('rest', h, doraToken),
      session: await sessionLogin(h, 'dora', DORA_PASSWORD),
    });
    const worlds = { none: await clients(none), many: await clients(many) };

    const calls: [string, Record<string, unknown>][] = [
      ['catalog', {}],
      ...['plan', 'dora', 'handoff', 'studio', 'alice', 'for dora'].flatMap((query): [string, Record<string, unknown>][] => [
        ['jump', { query }],
        ['jump', { query, limit: 10 }],
      ]),
    ];
    for (const cred of ['token', 'session'] as const) {
      for (const [op, input] of calls) {
        const label = `${cred} ${op} ${JSON.stringify(input)}`;
        const got0 = await allPageEnvelopes(worlds.none[cred]!, op, input);
        const gotMany = await allPageEnvelopes(worlds.many[cred]!, op, input);
        expect(gotMany, label).toEqual(got0);
        for (const e of got0) {
          expect((e as { status: number }).status, label).toBe(200);
          expect(e, label).not.toHaveProperty('body.handoff');
        }
      }
    }
    // Positive control: the same query finds dora's studio thread, so the envelopes compared are not empty.
    const plan = (await worlds.many.session!.call<{ conversations: { title: string }[] }>('jump', { query: 'plan', limit: 10 })).conversations;
    expect(plan.map((c) => c.title)).toEqual(['Studio plan for dora']);

    // The legacy surfaces still differ as intended: the hint on an existing op counts the Guest inbox, and
    // handoff_inbox lists it (each compared with its own world, not held equal).
    for (const cred of ['token', 'session'] as const) {
      const s0 = (await worlds.none[cred]!.raw('spaces', {})).body as { ok: true; handoff?: { inbox_waiting: number; newest?: { title: string | null } } };
      const sMany = (await worlds.many[cred]!.raw('spaces', {})).body as typeof s0;
      expect(s0.handoff?.inbox_waiting, cred).toBe(1);
      expect(s0.handoff?.newest?.title, cred).toBe('Studio plan for dora');
      expect(sMany.handoff?.inbox_waiting, cred).toBe(1 + GUEST_PENDING - GUEST_RECEIVED);
      expect(sMany.handoff?.newest?.title, cred).toBe(`Handoff plan for dora ${GUEST_PENDING - 1}`);
      const in0 = await worlds.none[cred]!.call<{ messages: unknown[] }>('handoff_inbox', {});
      const inMany = await worlds.many[cred]!.call<{ messages: unknown[]; more?: unknown }>('handoff_inbox', {});
      expect(in0.messages.length, cred).toBe(1);
      expect(inMany.messages.length, cred).toBe(50);
    }
  });
});

describe('jump audit row: the call and its outcome only (W5-B1)', () => {
  it("olga's audit view of alice's jump is identical with and without alice's private match", async () => {
    const a = await harness();
    const w = buildWorld(a);
    const olga = createPrincipal(a.core, { name: 'olga', kind: 'human', trust: 'trusted', admin: true }, w.principals.alice.id);
    const olgaToken = issueToken(a.core, olga.id, { label: 'olga test', createdBy: w.principals.alice.id }).token;
    grant(a, w, 'proj-alpha', 'olga', 'admin');
    grant(a, w, 'proj-alpha', 'olga', 'none', 'private/');
    await w.client('alice').call('write', { space: 'proj-alpha', path: 'open/readme.md', content: '# Readme\n\nopen\n', message: 'seed' });

    const without = await clone(a);
    const withMatch = a;
    // Only here: a private thread between two agents; alice (superadmin) observes it, olga has no role in handoff.
    await w.client('alice-helper').call('handoff_send', { to: 'alphabot', title: 'Zq orchard merger terms', body: 'Private.' });

    const results: Record<string, unknown> = {};
    for (const [name, h] of [['with', withMatch], ['without', without]] as const) {
      const alice = makeClient('rest', h, w.tokens.alice);
      const r = await alice.call<{ conversations: { title: string }[] }>('jump', { query: 'orchard', limit: 10 });
      results[name] = r.conversations.map((c) => c.title);
      // olga, the narrower audit reader, cannot see the thread herself.
      expect((await makeClient('rest', h, olgaToken).call<{ conversations: unknown[] }>('jump', { query: 'orchard' })).conversations).toEqual([]);
    }
    expect(results).toEqual({ with: ['Zq orchard merger terms'], without: [] });

    const rows = async (h: Harness) => {
      const r = await makeClient('rest', h, olgaToken).call<{ entries: Record<string, unknown>[] }>('admin_audit_query', { op: 'jump', limit: 500 });
      return r.entries.map(({ id: _id, ts: _ts, ...e }) => e);
    };
    const seen = { with: await rows(withMatch), without: await rows(without) };
    expect(seen.with).toEqual(seen.without);
    const alicesRows = seen.with.filter((e) => e.principal === 'alice');
    expect(alicesRows).toHaveLength(1);
    expect(alicesRows[0]).toMatchObject({ op: 'jump', outcome: 'ok' });
    // Only the request's own context (contract version, route), never the query or a hit count.
    expect(Object.keys(alicesRows[0]!.detail ?? {}).sort()).toEqual(['contract', 'route']);
    expect(JSON.stringify(seen.with)).not.toContain('orchard');
  });
});

describe('jump spends the search rate bucket (W5 should-fix)', () => {
  it('with the search bucket exhausted jump is rate_limited while ordinary reads still answer; jump spends the shared bucket', async () => {
    const h = await harness({ BRAIN_RATE_SEARCH: '2' });
    const w = buildWorld(h);
    const person = (name: string): Client => {
      const p = createPrincipal(h.core, { name, kind: 'human', trust: 'trusted' }, w.principals.alice.id);
      grant(h, w, 'shared', name, 'read');
      return makeClient('rest', h, issueToken(h.core, p.id, { label: `${name} test`, createdBy: w.principals.alice.id }).token);
    };
    const auditRows = (op: string, outcome: string, who: string) =>
      (h.core.db.prepare('SELECT count(*) AS n FROM audit WHERE op = ? AND outcome = ? AND principal_id = ?').get(op, outcome, pid(h, who)) as { n: number }).n;

    // bob: two searches exhaust the bucket; jump is refused before it runs; reads still answer.
    const bob = person('bob');
    await bob.call('search', { query: 'x' });
    await bob.call('search', { query: 'x' });
    expect((await bob.raw('search', { query: 'x' })).status).toBe(429);
    const refused = await bob.raw('jump', { query: 'x' });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    expect(refused.headers['retry-after']).toBeDefined();
    expect(auditRows('jump', 'rate_limited', 'bob')).toBe(1);
    expect(auditRows('jump', 'ok', 'bob')).toBe(0);
    expect((await bob.raw('whoami', {})).status).toBe(200);
    expect((await bob.raw('catalog', {})).status).toBe(200);
    expect((await bob.raw('list', { space: 'shared' })).status).toBe(200);

    // rita: two jumps take the same bucket, so a search is then refused (and a third jump).
    const rita = person('rita');
    await rita.call('jump', { query: 'x' });
    await rita.call('jump', { query: 'x' });
    expect((await rita.raw('search', { query: 'x' })).status).toBe(429);
    expect((await rita.raw('jump', { query: 'x' })).status).toBe(429);
    expect((await rita.raw('whoami', {})).status).toBe(200);
  });
});

describe('a Guest-only person stays Guest-only when its last Guest space is archived (W2 review, blocker 2)', () => {
  it('erin: people-only UI ops unlisted, the exact unknown-op error and no personal rows, before and after the archive', async () => {
    const h = await harness();
    const w = buildWorld(h);
    const alice = w.client('alice');
    const person = (name: string) => {
      const p = createPrincipal(h.core, { name, kind: 'human', trust: 'trusted', password: `${name}-quiet-reads-password-123` }, w.principals.alice.id);
      return issueToken(h.core, p.id, { label: `${name} test`, createdBy: w.principals.alice.id }).token;
    };
    // erin: a pure Guest (Guest on handoff, nothing else). zoe: a person with no membership at all (not a Guest).
    const erinToken = person('erin');
    grant(h, w, 'handoff', 'erin', 'guest');
    const zoeToken = person('zoe');
    const personalRows = () => ['visits', 'space_pins', 'read_marks'].map((t) => (h.core.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
    const rows0 = personalRows();
    // jump and catalog named explicitly as well, so the check does not depend on the flag it tests.
    const ui = [...new Set(['jump', 'catalog', ...peopleOnlyUiOps()])];
    const inputs: Record<string, Record<string, unknown>> = { jump: { query: 'handoff' } };

    const check = async (label: string) => {
      const listed = await restToolList(h, erinToken);
      for (const op of ui) expect(listed, `${label} ${op}`).not.toContain(op);
      for (const c of [makeClient('rest', h, erinToken), await sessionLogin(h, 'erin', 'erin-quiet-reads-password-123')]) {
        const none = await c.raw('no_such_op', {});
        expect(none.status).toBe(404);
        for (const op of ui) {
          const r = await c.raw(op, inputs[op] ?? {});
          expect({ status: r.status, body: r.body }, `${label} ${op}`).toEqual({ status: none.status, body: none.body });
        }
      }
      expect(personalRows(), label).toEqual(rows0);
      return listed;
    };

    const before = await check('before archive');
    expect(before).toContain('handoff_send');
    await alice.call('admin_space_archive', { slug: 'handoff' });
    const after = await check('after archive');

    // Legacy tool hygiene is unchanged: after the archive erin's tool set is that of a person with no membership,
    // without the people-only UI ops; zoe (no Guest membership) keeps them.
    const zoe = await restToolList(h, zoeToken);
    expect(zoe).toEqual(expect.arrayContaining(ui));
    expect(after).toEqual(zoe.filter((n) => !ui.includes(n)));
    expect((await makeClient('rest', h, zoeToken).raw('catalog', {})).status).toBe(200);
  });
});
