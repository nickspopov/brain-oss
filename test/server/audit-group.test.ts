// Grouped admin_audit_query (contract 1.23, spec §9.2, §9.4 audit cells, T6 cases owned by W5): groups are a fold
// over exactly the rows the ungrouped query returns under identical filters (at most the newest 10,000), the
// ungrouped output stays as in 1.20, `hide_polling` needs `group`, and `doc_title` appears only for a live document
// the caller can read now (absent for ops-admin and olga behind a narrower deny, while the logged id stays).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUDIT_GROUP_SCAN, familyOf, KNOWN_OPS, POLLING_OPS } from '../../src/core/audit.js';
import { createPrincipal } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import { listOps, hasOp } from '../../src/ops/registry.js';
import { listRouteOps } from '../../src/ops/routes.js';
import { insertAudit } from '../../src/store/audit.js';
import type { WriteResult } from '../helpers/api.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

interface Entry {
  id: number;
  ts: string;
  principal: string | null;
  via: string;
  op: string;
  outcome: string;
  space: string | null;
  doc_id: string | null;
  rev: number | null;
  request_id: string | null;
  ip: string | null;
  detail: Record<string, unknown> | null;
}
interface Group {
  family: string;
  ops: string[];
  principal: string | null;
  space?: string;
  doc_id?: string;
  doc_title?: string;
  count: number;
  first_ts: string;
  last_ts: string;
  outcomes: string[];
}
interface Grouped {
  entries: Entry[];
  groups: Group[];
  hidden_count: number;
  truncated?: true;
  next_cursor?: string;
}

const ENTRY_KEYS_120 = ['detail', 'doc_id', 'id', 'ip', 'op', 'outcome', 'principal', 'request_id', 'rev', 'space', 'token_id', 'ts', 'via'];

let h: Harness;
let w: World;
let alice: Client;
let olga: Client;
let opsAdmin: Client;
let bob: Client;
let docs: { open: string; priv: string; trashed: string };
/** Every row before this time is the seeded window; the queries themselves are logged after it. */
let until: string;

function person(name: string, opts: { admin?: boolean; kind?: 'human' | 'agent' } = {}): Client {
  const p = createPrincipal(h.core, { name, kind: opts.kind ?? 'human', trust: 'trusted', ownerId: w.principals.alice.id }, w.principals.alice.id);
  if (opts.admin) h.core.db.prepare('UPDATE principals SET can_admin = 1 WHERE id = ?').run(p.id);
  return makeClient('rest', h, issueToken(h.core, p.id, { label: `${name} test`, createdBy: w.principals.alice.id }).token);
}

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
  alice = w.client('alice');
  bob = person('bob');
  olga = person('olga', { admin: true });
  opsAdmin = person('ops-admin', { admin: true, kind: 'agent' });
  const { setGrant } = await import('../../src/core/grants.js');
  const pid = (name: string) => (h.core.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string }).id;
  const grant = (name: string, role: 'none' | 'read' | 'admin', path?: string) =>
    setGrant(
      h.core,
      { spaceId: w.spaces['proj-alpha'].id, scope: path ? 'path' : 'space', pathPrefix: path ?? null, docId: null, role, subjectType: 'principal', subjectId: pid(name) },
      w.principals.alice.id,
    );
  grant('bob', 'read');
  grant('bob', 'none', 'private/');
  grant('olga', 'admin');
  grant('olga', 'none', 'private/');
  grant('ops-admin', 'read');
  grant('ops-admin', 'none', 'private/');

  const write = (path: string, title: string) =>
    alice.call<WriteResult>('write', { space: 'proj-alpha', path, content: `# ${title}\n\nbody\n`, message: 'seed' }).then((r) => r.doc!.id);
  docs = {
    open: await write('open/plan.md', 'Open plan'),
    priv: await write('private/salary.md', 'Private salary review'),
    trashed: await write('open/old.md', 'Old trashed note'),
  };
  for (const id of [docs.open, docs.open, docs.priv, docs.trashed]) await alice.call('read', { id });
  await bob.call('read', { id: docs.open });
  await bob.raw('read', { id: docs.priv }); // refused: not_found
  for (let i = 0; i < 3; i++) await alice.call('whoami', {});
  await w.client('alphabot').call('handoff_inbox', {});
  await w.client('alphabot').raw('no_such_op', {});
  await alice.call('delete', { id: docs.trashed });
  until = new Date(h.clock.now() + 1).toISOString();
  h.clock.advance(5_000);
});

afterEach(async () => {
  await h?.close();
});

/** Every ungrouped entry under the filters, all pages. */
async function allEntries(c: Client, filters: Record<string, unknown>): Promise<Entry[]> {
  const out: Entry[] = [];
  let cursor: string | undefined;
  do {
    const r = await c.call<{ entries: Entry[]; next_cursor?: string }>('admin_audit_query', { ...filters, until, limit: 500, ...(cursor ? { cursor } : {}) });
    out.push(...r.entries);
    cursor = r.next_cursor;
  } while (cursor);
  return out;
}

/** Every group under the filters, all pages. */
async function allGroups(c: Client, filters: Record<string, unknown>, limit = 500): Promise<Grouped> {
  const groups: Group[] = [];
  let cursor: string | undefined;
  let first: Grouped | undefined;
  do {
    const r = await c.call<Grouped>('admin_audit_query', { ...filters, until, group: true, limit, ...(cursor ? { cursor } : {}) });
    first ??= r;
    expect(r.entries).toEqual([]);
    expect(r.hidden_count).toBe(first.hidden_count);
    groups.push(...r.groups);
    cursor = r.next_cursor;
  } while (cursor);
  return { ...first!, groups, next_cursor: undefined } as Grouped;
}

/** The reference fold: the spec's grouping written independently over ungrouped entries. */
function fold(entries: Entry[], hidePolling: boolean): { groups: Omit<Group, 'doc_title'>[]; hidden: number } {
  let hidden = 0;
  const m = new Map<string, Omit<Group, 'doc_title'> & { o: Set<string>; s: Set<string> }>();
  for (const e of entries) {
    if (hidePolling && ['handoff_wait', 'handoff_inbox', 'whoami', 'start_here'].includes(e.op)) {
      hidden++;
      continue;
    }
    const family = familyOf(e.op);
    const key = JSON.stringify([e.principal, family, e.space, e.doc_id]);
    let g = m.get(key);
    if (!g) {
      g = { family, ops: [], principal: e.principal, ...(e.space ? { space: e.space } : {}), ...(e.doc_id ? { doc_id: e.doc_id } : {}), count: 0, first_ts: e.ts, last_ts: e.ts, outcomes: [], o: new Set(), s: new Set() };
      m.set(key, g);
    }
    g.count++;
    if (e.ts < g.first_ts) g.first_ts = e.ts;
    if (e.ts > g.last_ts) g.last_ts = e.ts;
    g.o.add(KNOWN_OPS.includes(e.op) ? e.op : 'unknown');
    g.s.add(e.outcome);
  }
  const key = (g: Omit<Group, 'doc_title'>) => [g.principal ?? '', g.family, g.space ?? '', g.doc_id ?? ''].join('\u0000');
  const groups = [...m.values()]
    .map(({ o, s, ...g }) => ({ ...g, ops: [...o].sort(), outcomes: [...s].sort() }))
    .sort((a, b) => (a.last_ts !== b.last_ts ? (a.last_ts < b.last_ts ? 1 : -1) : key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { groups, hidden };
}

const withoutTitle = (gs: Group[]) => gs.map(({ doc_title: _t, ...g }) => g);

describe('admin_audit_query group (1.23)', () => {
  it('every registry operation has a family; the fixed sets are as the spec names them', () => {
    for (const op of listOps()) expect(KNOWN_OPS, op.name).toContain(op.name);
    for (const op of listRouteOps()) expect(KNOWN_OPS, op.name).toContain(op.name);
    for (const op of ['doc_raw', 'doc_media', 'file_get', 'export_download']) expect(familyOf(op), op).toBe('read');
    expect([...POLLING_OPS].sort()).toEqual(['handoff_inbox', 'handoff_wait', 'start_here', 'whoami']);
    expect(familyOf('handoff_send')).toBe('mail');
    expect(familyOf('admin_audit_query')).toBe('admin');
    expect(familyOf('read')).toBe('read');
    expect(familyOf('no_such_op')).toBe('other');
  });

  it('grouped output equals a fold over the raw rows under every filter, hidden_count included', async () => {
    const filters: Record<string, unknown>[] = [
      {},
      { principal: 'alice' },
      { principal: 'bob' },
      { op: 'read' },
      { outcome: 'not_found' },
      { space: 'proj-alpha' },
      { doc_id: docs.open },
      { principal: 'alphabot' },
      { op: 'whoami' },
    ];
    for (const f of filters) {
      const raw = await allEntries(alice, f);
      for (const hide of [false, true]) {
        const got = await allGroups(alice, hide ? { ...f, hide_polling: true } : f);
        const want = fold(raw, hide);
        expect(withoutTitle(got.groups), JSON.stringify(f)).toEqual(want.groups);
        expect(got.hidden_count, JSON.stringify(f)).toBe(want.hidden);
        expect(got.truncated).toBeUndefined();
      }
    }
    // All polling, hidden: no group, every row counted as hidden.
    const polling = await allGroups(alice, { op: 'whoami', hide_polling: true });
    expect(polling.groups).toEqual([]);
    expect(polling.hidden_count).toBe(3);
  });

  it('a non-existent principal or space gives no group and hidden_count 0, like the raw query gives no entry', async () => {
    for (const f of [{ principal: 'no-such-name' }, { space: 'no-such-space' }]) {
      expect((await allEntries(alice, f)).length).toBe(0);
      const g = await alice.call<Grouped>('admin_audit_query', { ...f, group: true, hide_polling: true });
      expect(g).toEqual({ entries: [], groups: [], hidden_count: 0 });
    }
  });

  it('groups carry family, ops, principal, logged space and id, count, span and outcomes; refusals are tagged', async () => {
    const g = await allGroups(alice, {});
    const reads = g.groups.find((x) => x.principal === 'alice' && x.family === 'read' && x.doc_id === docs.open)!;
    expect(reads).toMatchObject({ ops: ['read'], count: 2, outcomes: ['ok'], doc_title: 'Open plan' });
    // A read by id is logged without a space: the group never fills it in from the current document.
    expect(reads).not.toHaveProperty('space');
    expect(g.groups.find((x) => x.principal === 'alice' && x.family === 'write' && x.doc_id === docs.open)).toMatchObject({ space: 'proj-alpha', doc_title: 'Open plan' });
    const refused = g.groups.find((x) => x.principal === 'bob' && x.family === 'read' && x.outcomes.includes('not_found'))!;
    expect(refused, JSON.stringify(g.groups.filter((x) => x.principal === 'bob'))).toBeDefined();
    expect(refused.doc_id).toBeUndefined();
    const unknown = g.groups.find((x) => x.principal === 'alphabot' && x.family === 'other')!;
    expect(unknown.ops).toEqual(['unknown']);
    for (const x of g.groups) {
      expect(Object.keys(x).every((k) => ['family', 'ops', 'principal', 'space', 'doc_id', 'doc_title', 'count', 'first_ts', 'last_ts', 'outcomes'].includes(k))).toBe(true);
      expect(x.first_ts <= x.last_ts).toBe(true);
      for (const o of x.ops) expect(KNOWN_OPS).toContain(o);
    }
    // Ordered by last_ts desc, never by title.
    const ts = g.groups.map((x) => x.last_ts);
    expect([...ts].sort().reverse()).toEqual(ts);
  });

  it('doc_title only for a live document the caller can read now: absent for ops-admin and olga behind the private/ deny', async () => {
    const titleOf = (gs: Group[], id: string) => gs.filter((x) => x.doc_id === id && x.family === 'read').map((x) => x.doc_title);
    const forAlice = (await allGroups(alice, { principal: 'alice' })).groups;
    expect(titleOf(forAlice, docs.priv)).toEqual(['Private salary review']);
    expect(titleOf(forAlice, docs.open)).toEqual(['Open plan']);
    // A trashed document: the logged id stays, no title.
    expect(titleOf(forAlice, docs.trashed).every((t) => t === undefined)).toBe(true);
    expect(titleOf(forAlice, docs.trashed).length).toBeGreaterThan(0);
    for (const c of [opsAdmin, olga]) {
      const gs = (await allGroups(c, { principal: 'alice' })).groups;
      expect(titleOf(gs, docs.priv)).toEqual([undefined]);
      expect(gs.filter((x) => x.doc_id === docs.priv).length).toBe(2);
      expect(gs.filter((x) => x.doc_id === docs.priv).every((x) => x.doc_title === undefined)).toBe(true);
      expect(titleOf(gs, docs.open)).toEqual(['Open plan']);
      const text = JSON.stringify(gs);
      expect(text).not.toContain('Private salary review');
      // The same groups as alice's, titles aside.
      expect(withoutTitle(gs)).toEqual(withoutTitle(forAlice));
    }
  });

  it('doc_title of a private thread and an explicitly denied document: alice titled, olga (overseer, narrower deny) and ops-admin not; continuations follow access changes', async () => {
    const { setGrant, removeGrant } = await import('../../src/core/grants.js');
    const pid = (name: string) => (h.core.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string }).id;
    const docGrant = (space: 'handoff' | 'proj-alpha', name: string, docId: string) => ({
      spaceId: w.spaces[space].id,
      scope: 'doc' as const,
      pathPrefix: null,
      docId,
      subjectType: 'principal' as const,
      subjectId: pid(name),
    });
    // olga oversees handoff (space admin) — she sees mail between others — with a narrower deny on one thread root.
    setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'admin', subjectType: 'principal', subjectId: pid('olga') }, w.principals.alice.id);
    const root = (await w.client('alice-helper').call<{ message: { id: string } }>('handoff_send', { to: 'alphabot', title: 'Private merger thread', body: 'Private.' })).message.id;
    const reply = (await w.client('alphabot').call<{ message: { id: string } }>('handoff_send', { to: 'alice-helper', title: 'Re: merger', body: 'Ok.', reply_to: root })).message.id;
    setGrant(h.core, { ...docGrant('handoff', 'olga', root), role: 'none' }, w.principals.alice.id);
    // An explicit document deny on an ordinary document olga and ops-admin read through their space role.
    const denied = (await alice.call<WriteResult>('write', { space: 'proj-alpha', path: 'open/board.md', content: '# Board minutes\n\nbody\n', message: 'seed' })).doc!.id;
    for (const name of ['olga', 'ops-admin']) setGrant(h.core, { ...docGrant('proj-alpha', name, denied), role: 'none' }, w.principals.alice.id);
    // The access the test relies on, positively and negatively.
    expect((await olga.raw('read', { id: root })).body).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect((await olga.raw('read', { id: reply })).body).toMatchObject({ ok: true });
    expect((await olga.raw('read', { id: denied })).body).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect((await olga.raw('read', { id: docs.open })).body).toMatchObject({ ok: true });
    // alice reads all three; her latest read (docs.open) is the newest group, so the others are on later pages.
    for (const id of [root, reply, denied, docs.open]) await alice.call('read', { id });
    until = new Date(h.clock.now() + 1).toISOString();
    h.clock.advance(5_000);

    const titles = (gs: Group[]) => Object.fromEntries([root, reply, denied].map((id) => [id, gs.filter((x) => x.principal === 'alice' && x.family === 'read' && x.doc_id === id).map((x) => x.doc_title ?? null)]));
    const forAlice = (await allGroups(alice, { principal: 'alice' })).groups;
    expect(titles(forAlice)).toEqual({ [root]: ['Private merger thread'], [reply]: ['Re: merger'], [denied]: ['Board minutes'] });
    const forOlga = (await allGroups(olga, { principal: 'alice' })).groups;
    // The same logged ids and counts; no title where olga may not read now.
    expect(titles(forOlga)).toEqual({ [root]: [null], [reply]: ['Re: merger'], [denied]: [null] });
    expect(withoutTitle(forOlga)).toEqual(withoutTitle(forAlice));
    expect(JSON.stringify(forOlga)).not.toContain('Private merger thread');
    expect(JSON.stringify(forOlga)).not.toContain('Board minutes');
    const forOps = (await allGroups(opsAdmin, { principal: 'alice' })).groups;
    expect(titles(forOps)[denied]).toEqual([null]);
    expect(withoutTitle(forOps)).toEqual(withoutTitle(forAlice));

    // A continuation after access changes: the deny moves from the root to the reply between page 1 and the rest.
    const first = await olga.call<Grouped>('admin_audit_query', { principal: 'alice', until, group: true, limit: 1 });
    expect(first.groups.map((g) => g.doc_id)).toEqual([docs.open]);
    expect(removeGrant(h.core, docGrant('handoff', 'olga', root))).toBe(true);
    setGrant(h.core, { ...docGrant('handoff', 'olga', reply), role: 'none' }, w.principals.alice.id);
    const rest: Group[] = [];
    let cursor = first.next_cursor;
    while (cursor) {
      const r = await olga.call<Grouped>('admin_audit_query', { principal: 'alice', until, group: true, limit: 1, cursor });
      rest.push(...r.groups);
      cursor = r.next_cursor;
    }
    const paged = [...first.groups, ...rest];
    expect(withoutTitle(paged)).toEqual(withoutTitle(forAlice));
    expect(titles(paged)).toEqual({ [root]: ['Private merger thread'], [reply]: [null], [denied]: [null] });
  });

  it('ungrouped output is 1.20: no titles, no group fields; group:false is the same answer and paging', async () => {
    const a = await alice.call<Record<string, unknown>>('admin_audit_query', { until, limit: 3 });
    const b = await alice.call<Record<string, unknown>>('admin_audit_query', { until, limit: 3, group: false });
    for (const r of [a, b]) {
      expect(Object.keys(r).sort()).toEqual(['entries', 'next_cursor']);
      for (const e of r.entries as Entry[]) expect(Object.keys(e).sort()).toEqual(ENTRY_KEYS_120);
    }
    expect(a.entries).toEqual(b.entries);
    expect(JSON.stringify(a)).not.toContain('Open plan');
    // Paging through both gives the same rows; an ungrouped cursor does not open a grouped page and vice versa.
    const pa = await allEntries(alice, {});
    const pb = await allEntries(alice, { group: false });
    expect(pb).toEqual(pa);
    const grouped = await alice.call<Grouped>('admin_audit_query', { until, group: true, limit: 1 });
    expect((await alice.raw('admin_audit_query', { until, group: true, cursor: a.next_cursor })).body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect((await alice.raw('admin_audit_query', { until, cursor: grouped.next_cursor })).body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('hide_polling without group: true is invalid_input on hide_polling', async () => {
    for (const input of [{ hide_polling: true }, { hide_polling: false }, { hide_polling: true, group: false }]) {
      const r = await alice.raw('admin_audit_query', input);
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
      expect(r.text).toContain('hide_polling');
    }
  });

  it('pages hold at most limit groups, follow one ordering and stay stable while new rows arrive; the cursor is bound to the options', async () => {
    const all = (await allGroups(alice, {})).groups;
    expect(all.length).toBeGreaterThan(4);
    const first = await alice.call<Grouped>('admin_audit_query', { until, group: true, limit: 2 });
    expect(first.groups.length).toBe(2);
    // New rows (these very calls, and more reads) arrive between pages.
    await alice.call('read', { id: docs.open });
    const paged = await allGroups(alice, {}, 2);
    expect(paged.groups).toEqual(all);
    const second = await alice.call<Grouped>('admin_audit_query', { until, group: true, limit: 2, cursor: first.next_cursor });
    expect(second.groups).toEqual(all.slice(2, 4));
    for (const changed of [{ hide_polling: true }, { principal: 'alice' }, { op: 'read' }]) {
      const r = await alice.raw('admin_audit_query', { until, group: true, limit: 2, cursor: first.next_cursor, ...changed });
      expect(r.body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    }
    // Without `until`, new rows join a fresh first page but never the pages of an open cursor.
    const live = await alice.call<Grouped>('admin_audit_query', { group: true, limit: 1 });
    await alice.call('read', { id: docs.open });
    const next = await alice.call<Grouped>('admin_audit_query', { group: true, limit: 500, cursor: live.next_cursor });
    const fresh = (await alice.call<Grouped>('admin_audit_query', { group: true, limit: 500 })).groups;
    expect(next.groups.reduce((n, g) => n + g.count, 0) + live.groups[0]!.count).toBeLessThan(fresh.reduce((n, g) => n + g.count, 0));
  });

  it('over 10,000 matching rows: truncated, and a fold over exactly the newest 10,000', async () => {
    const insert = h.core.db.transaction(() => {
      const base = h.core.now() - 60_000;
      for (let i = 0; i < AUDIT_GROUP_SCAN + 150; i++) {
        insertAudit(h.core.db, {
          ts: base + i,
          principal_id: w.principals.alphabot.id,
          token_id: null,
          via: 'rest',
          op: i % 3 === 0 ? 'handoff_wait' : i % 3 === 1 ? 'read' : 'write',
          outcome: i % 7 === 0 ? 'not_found' : 'ok',
          space_id: i % 2 ? w.spaces['proj-alpha'].id : null,
        });
      }
    });
    insert();
    until = new Date(h.core.now() + 1).toISOString();
    h.clock.advance(5_000);
    const raw = await allEntries(alice, { principal: 'alphabot' });
    expect(raw.length).toBeGreaterThan(AUDIT_GROUP_SCAN);
    const newest = raw.slice(0, AUDIT_GROUP_SCAN);
    for (const hide of [false, true]) {
      const got = await allGroups(alice, { principal: 'alphabot', ...(hide ? { hide_polling: true } : {}) });
      expect(got.truncated).toBe(true);
      const want = fold(newest, hide);
      expect(withoutTitle(got.groups)).toEqual(want.groups);
      expect(got.hidden_count).toBe(want.hidden);
      // Not the fold over all rows.
      expect(got.groups.reduce((n, g) => n + g.count, 0) + got.hidden_count).toBe(AUDIT_GROUP_SCAN);
    }
    // The ungrouped query is untouched by the cap.
    expect(raw.length).toBe(AUDIT_GROUP_SCAN + 150 + 2);
  });

  it('a caller without the admin capability gets the unknown-op not_found, never validation hints', async () => {
    const none = await bob.raw('no_such_op', {});
    for (const c of [bob, w.client('alphabot'), w.client('alphabot', 'mcp')]) {
      for (const input of [{ group: true }, { hide_polling: true }, { group: true, limit: 0 }]) {
        const r = await c.raw('admin_audit_query', input);
        expect(r.body).toMatchObject({ ok: false, error: { code: 'not_found' } });
        if (c.adapter === 'rest') expect({ status: r.status, error: (r.body as { error: unknown }).error }).toEqual({ status: none.status, error: (none.body as { error: unknown }).error });
      }
    }
  });
});

describe('Connect preview (cut in round 2)', () => {
  it('admin_agent_connect_preview is not an operation: unknown for alice, ops-admin and agents', async () => {
    expect(hasOp('admin_agent_connect_preview')).toBe(false);
    expect(listOps().map((o) => o.name)).not.toContain('admin_agent_connect_preview');
    for (const c of [alice, opsAdmin, w.client('alphabot')]) {
      const r = await c.raw('no_such_admin_agent_connect_preview', { name: 'x' });
      expect(r.body).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
  });

  it('a refused admin_agent_connect (taken handle, transport, archived space) creates nothing', async () => {
    const count = () =>
      ['principals', 'tokens', 'grants', 'spaces', 'idempotency'].map((t) => (h.core.db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
    await alice.call('admin_space_archive', { slug: 'recipes' });
    const before = count();
    for (const input of [
      { name: 'alphabot', harness: 'claude-code', spaces: [{ space: 'shared', role: 'read' }] },
      { name: 'fresh-bot', harness: 'connectome', transport: 'http', spaces: [{ space: 'shared', role: 'read' }] },
      { name: 'fresh-bot', harness: 'claude-code', spaces: [{ space: 'shared', role: 'read' }, { space: 'recipes', role: 'read' }] },
    ]) {
      const r = await alice.raw('admin_agent_connect', { ...input, request_id: `req-${input.name}-${input.harness}-${input.spaces.length}` });
      expect(r.body.ok, JSON.stringify(input)).toBe(false);
      expect(count()).toEqual(before);
    }
  });
});
