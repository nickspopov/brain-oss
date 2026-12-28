// jump and catalog (contract 1.23, spec §9.3.8, §9.3.9; §9.4 rows jump/catalog; T4/T7 cases owned by W5).
// jump ranks only inside each eligible population (hidden matches never crowd out visible ones), lists no
// conversation of a message-only space, returns no count/cursor/*_more and stays under 64 KB with a compact doc
// preview; catalog.ops is the caller's own REST tool set. Both are people-only UI ops: unknown to every agent.
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addGroupMember } from '../../src/core/groups.js';
import { cutCodePoints } from '../../src/core/jump.js';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import { ERROR_CODES } from '../../src/ops/errors.js';
import { CORE_TOOLS } from '../../src/ops/orient.js';
import type { Role } from '../../src/store/types.js';
import type { WriteResult } from '../helpers/api.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, seedBeta, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { cloneHarness, envelopeOf } from '../helpers/twin.js';
import { SECRET_REST_OPS, SECRET_WRITE_OPS } from '../helpers/secret-ops.js';

interface JumpOut {
  docs: { id: string; space: string; path: string; title: string; updated_at: string; snippet?: string }[];
  conversations: { thread_id: string; title: string; participants: [string, string]; space: string }[];
  people: { name: string; display_name: string; kind?: string; external: boolean; disabled?: true }[];
  spaces: { slug: string; name: string; kind?: 'home'; archived?: true }[];
}
interface CatalogOut {
  ops: { name: string; family: string; effect: string }[];
  families: { family: string; ops: string[] }[];
  outcomes?: string[];
  harnesses: string[];
  transports: string[];
  roles: { role: string; ladder: string }[];
  review_modes: string[];
  trust: string[];
}

let h: Harness;
let w: World;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

function principal(name: string, kind: 'human' | 'agent', opts: { admin?: boolean; external?: boolean } = {}): Client {
  const p = createPrincipal(
    h.core,
    { name, kind, trust: opts.external ? 'limited' : 'trusted', ...(opts.external ? { external: true, ownerLabel: 'Outside' } : { ownerId: w.principals.alice.id }) },
    w.principals.alice.id,
  );
  if (opts.admin) h.core.db.prepare('UPDATE principals SET can_admin = 1 WHERE id = ?').run(p.id);
  ids[name] = p.id;
  tokens[name] = issueToken(h.core, p.id, { label: `${name} test`, createdBy: w.principals.alice.id }).token;
  return client(name);
}
const client = (name: string): Client => makeClient('rest', h, tokens[name] ?? w.tokens[name as 'alice']);
function grant(slug: string, name: string, role: Role, path?: string): void {
  const space = h.core.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: string };
  const subjectId = ids[name] ?? w.principals[name as 'alice'].id;
  setGrant(h.core, { spaceId: space.id, scope: path ? 'path' : 'space', pathPrefix: path ?? null, docId: null, role, subjectType: 'principal', subjectId }, w.principals.alice.id);
}
const write = async (c: Client, space: string, path: string, content: string): Promise<string> =>
  (await c.call<WriteResult>('write', { space, path, content, message: 'seed' })).doc!.id;
const send = (c: Client, to: string, title: string, space = 'handoff') => c.call<{ message: { id: string } }>('handoff_send', { to, title, body: `About ${title}.`, space });

async function openapiOps(token: string): Promise<string[]> {
  const r = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${token}` } });
  const d = (await r.json()) as { paths: Record<string, { post?: { operationId: string } }> };
  return Object.entries(d.paths)
    .filter(([p]) => p.startsWith('/api/v1/ops/'))
    .map(([, v]) => v.post!.operationId)
    .sort();
}
async function mcpTools(token: string): Promise<string[]> {
  const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp/v1`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const c = new SdkClient({ name: 'brain-test', version: '0.0.0' });
  await c.connect(transport);
  try {
    return (await c.listTools()).tools.map((t) => t.name).sort();
  } finally {
    await c.close();
  }
}

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
  // bob: the main caller (person, no admin capability).
  principal('bob', 'human');
  grant('proj-alpha', 'bob', 'read');
  grant('proj-alpha', 'bob', 'none', 'private/');
  grant('handoff', 'bob', 'write');
  // gammabot: the hidden identity (proj-beta only).
  principal('gammabot', 'agent');
  grant('proj-beta', 'gammabot', 'write');
  // olga: delegated admin capability, a person; rita: read-only person; cora: curator person.
  principal('olga', 'human', { admin: true });
  grant('proj-alpha', 'olga', 'admin');
  principal('rita', 'human');
  grant('shared', 'rita', 'read');
  principal('cora', 'human');
  grant('shared', 'cora', 'read');
  addGroupMember(h.core, w.groups.curators, ids.cora!, w.principals.alice.id);
  // Message-only callers: ext-carol (external agent) and erin (pure Guest person).
  principal('ext-carol', 'agent', { external: true });
  grant('handoff', 'ext-carol', 'guest');
  principal('erin', 'human');
  grant('handoff', 'erin', 'guest');
  // ops-admin: admin-capable agent; old-indexer: disabled later.
  principal('ops-admin', 'agent', { admin: true });
  grant('proj-alpha', 'ops-admin', 'read');
  principal('old-indexer', 'agent');
  grant('proj-alpha', 'old-indexer', 'write');
  grant('handoff', 'old-indexer', 'write');
});

afterEach(async () => {
  await h?.close();
});

describe('people-only UI ops: no agent gains a tool', () => {
  it('a plain agent keeps its 19 REST tools (18 on MCP); jump and catalog are unknown to every agent', async () => {
    const core = [...CORE_TOOLS].sort();
    expect(core.length).toBe(19);
    // 1.25: plus the secret channel ops on REST (every principal).
    expect(await openapiOps(w.tokens.alphabot)).toEqual([...core, ...SECRET_REST_OPS].sort());
    expect(await mcpTools(w.tokens.alphabot)).toEqual(core.filter((n) => n !== 'handoff_recipients'));
    for (const token of [w.tokens.alphabot, w.tokens['alice-assistant'], tokens['ops-admin']!]) {
      const listed = [...(await openapiOps(token)), ...(await mcpTools(token))];
      expect(listed).not.toContain('jump');
      expect(listed).not.toContain('catalog');
    }
    const agents = [w.client('alphabot'), w.client('alphabot', 'mcp'), w.client('alice-assistant'), client('ops-admin'), makeClient('mcp', h, tokens['ops-admin']!)];
    for (const c of agents) {
      const none = await c.raw('no_such_op', {});
      for (const [op, input] of [['jump', { query: 'alpha' }], ['catalog', {}], ['jump', { query: '' }]] as const) {
        const r = await c.raw(op, input);
        expect(r.body).toMatchObject({ ok: false, error: { code: 'not_found' } });
        if (c.adapter === 'rest') expect({ s: r.status, e: (r.body as { error: unknown }).error }).toEqual({ s: none.status, e: (none.body as { error: unknown }).error });
      }
    }
  });

  it('message-only callers (ext-carol, pure Guest erin) get not_found; a disabled principal gets 401', async () => {
    for (const name of ['ext-carol', 'erin']) {
      const c = client(name);
      const none = await c.raw('no_such_op', {});
      for (const [op, input] of [['jump', { query: 'alpha' }], ['catalog', {}]] as const) {
        const r = await c.raw(op, input);
        expect({ s: r.status, e: (r.body as { error: unknown }).error }).toEqual({ s: none.status, e: (none.body as { error: unknown }).error });
      }
    }
    await w.client('alice').call('admin_principal_disable', { name: 'old-indexer' });
    for (const [op, input] of [['jump', { query: 'alpha' }], ['catalog', {}]] as const) {
      expect((await client('old-indexer').raw(op, input)).status).toBe(401);
    }
  });
});

describe('catalog', () => {
  it('catalog.ops and the flattened families equal the REST tool list of each person (read-only, writer, curator, admin)', async () => {
    for (const name of ['bob', 'rita', 'cora', 'olga', 'alice']) {
      const c = client(name);
      const cat = await c.call<CatalogOut>('catalog', {});
      const rest = await openapiOps(tokens[name] ?? w.tokens.alice);
      expect(cat.ops.map((o) => o.name).sort(), name).toEqual(rest);
      const flat = cat.families.flatMap((f) => f.ops).sort();
      expect(flat, name).toEqual(rest);
      expect(cat.families.every((f) => f.ops.length > 0)).toBe(true);
      for (const o of cat.ops) expect(cat.families.find((f) => f.family === o.family)!.ops).toContain(o.name);
      expect(cat.ops.map((o) => o.name)).toContain('catalog');
      expect(cat.ops.map((o) => o.name)).toContain('jump');
      const admin = name === 'olga' || name === 'alice';
      expect(cat.ops.some((o) => o.name.startsWith('admin_')), name).toBe(admin);
      if (admin) expect(cat.outcomes).toEqual(['ok', ...ERROR_CODES]);
      else expect(cat).not.toHaveProperty('outcomes');
    }
    const rita = await client('rita').call<CatalogOut>('catalog', {});
    // A read-only person's only writes are on its own record: its profile and (W2, §9.3.2) its own space pins; and, since
    // 1.25, the secret channel writes every principal has.
    expect(rita.ops.filter((o) => o.effect === 'write').map((o) => o.name).sort()).toEqual(['profile_update', 'space_pin', ...SECRET_WRITE_OPS].sort());
    expect(rita.ops.some((o) => o.name.startsWith('handoff_'))).toBe(false);
    const cora = await client('cora').call<CatalogOut>('catalog', {});
    expect(cora.ops.map((o) => o.name)).toContain('curation_unsorted_list');
    expect((await client('bob').call<CatalogOut>('catalog', {})).ops.map((o) => o.name)).not.toContain('curation_unsorted_list');
  });

  it('the other sets are code constants', async () => {
    const cat = await client('bob').call<CatalogOut>('catalog', {});
    expect(cat.harnesses).toEqual(['claude-code', 'codex', 'connectome', 'hermes', 'letta', 'generic', 'script']);
    expect(cat.transports).toEqual(['http', 'stdio']);
    expect(cat.roles).toEqual([
      { role: 'none', ladder: 'none' },
      { role: 'guest', ladder: 'guest' },
      { role: 'read', ladder: 'viewer' },
      { role: 'propose', ladder: 'proposer' },
      { role: 'write', ladder: 'editor' },
      { role: 'admin', ladder: 'admin' },
    ]);
    expect(cat.review_modes).toEqual(['off', 'limited', 'all']);
    expect(cat.trust).toEqual(['admin', 'trusted', 'limited']);
    // No tenant data: the same answer in a world with more spaces, principals and audit rows.
    await w.client('alice').call('admin_space_create', { slug: 'extra-space', name: 'Extra' });
    principal('zed-bot', 'agent');
    expect(await client('bob').call<CatalogOut>('catalog', {})).toEqual(cat);
  });
});

describe('jump', () => {
  it("bob's jump('beta'): no proj-beta, no gammabot, no canary; betabot is listed (positive control) with none of its work", async () => {
    await seedBeta(w);
    await write(client('gammabot'), 'proj-beta', 'gamma-beta-notes.md', '# Beta gamma notes\n\nbeta work of gammabot\n');
    await write(w.client('alice'), 'proj-alpha', 'beta-ideas.md', '# Beta ideas for alpha\n\nbeta in the alpha project\n');
    const out = await client('bob').call<JumpOut>('jump', { query: 'beta', limit: 10 });
    const text = JSON.stringify(out);
    expect(text).not.toContain('proj-beta');
    expect(text).not.toContain('gammabot');
    expect(text).not.toContain(w.canary.prefix);
    expect(out.people.map((p) => p.name)).toContain('betabot');
    expect(out.people.find((p) => p.name === 'betabot')).toEqual({ name: 'betabot', display_name: 'betabot', kind: 'agent', external: false });
    expect(out.docs.map((d) => d.path)).toEqual(['beta-ideas.md']);
    expect(out.spaces).toEqual([]);
    // The canary itself finds nothing at all.
    expect(await client('bob').call<JumpOut>('jump', { query: w.canary.prefix })).toEqual({ docs: [], conversations: [], people: [], spaces: [] });
    // Alice (superadmin) sees the hidden space and gammabot: the population, not the query, decides.
    const forAlice = await w.client('alice').call<JumpOut>('jump', { query: 'beta', limit: 10 });
    expect(forAlice.spaces.map((s) => s.slug)).toContain('proj-beta');
    expect(forAlice.people.map((p) => p.name)).not.toContain('gammabot');
    expect((await w.client('alice').call<JumpOut>('jump', { query: 'gamma' })).people.map((p) => p.name)).toEqual(['gammabot']);
    expect((await client('bob').call<JumpOut>('jump', { query: 'gamma' })).people).toEqual([]);
  });

  it('hidden matches never crowd out a visible doc, space, eligible person or thread (more hidden than limit)', async () => {
    const alice = w.client('alice');
    for (let i = 0; i < 12; i++) {
      await write(client('gammabot'), 'proj-beta', `crowd-${i}.md`, `# Crowd hidden ${i}\n\ncrowd crowd crowd\n`);
      await alice.call('admin_space_create', { slug: `crowd-${String(i).padStart(2, '0')}`, name: `Crowd ${i}` });
      principal(`crowdbot-${i}`, 'agent');
      await send(w.client('alice-helper'), 'alphabot', `Crowd secret ${i}`);
    }
    await write(alice, 'proj-alpha', 'zz-crowd.md', '# Zz crowd seen\n\nonce crowd\n');
    await alice.call('admin_space_create', { slug: 'zz-crowd-open', name: 'Zz crowd open' });
    grant('zz-crowd-open', 'bob', 'read');
    principal('zz-crowd-pal', 'agent');
    grant('handoff', 'zz-crowd-pal', 'write');
    await send(client('bob'), 'alphabot', 'Zz crowd talk');
    const out = await client('bob').call<JumpOut>('jump', { query: 'crowd', limit: 1 });
    expect(out.docs.map((d) => d.path)).toEqual(['zz-crowd.md']);
    expect(out.spaces.map((s) => s.slug)).toEqual(['zz-crowd-open']);
    expect(out.people.map((p) => p.name)).toEqual(['zz-crowd-pal']);
    expect(out.conversations.map((c) => c.title)).toEqual(['Zz crowd talk']);
    expect(out.conversations[0]!.participants).toEqual(['bob', 'alphabot']);
    expect(out.conversations[0]!.space).toBe('handoff');
    // Visible ones in order: exact > prefix > substring, then name.
    const forAlice = await alice.call<JumpOut>('jump', { query: 'crowd-01', limit: 3 });
    expect(forAlice.spaces.map((s) => s.slug)).toEqual(['crowd-01']);
    const prefix = await alice.call<JumpOut>('jump', { query: 'crowd', limit: 10 });
    expect(prefix.spaces.map((s) => s.slug).slice(0, 3)).toEqual(['crowd-00', 'crowd-01', 'crowd-10']);
    for (const kind of ['docs', 'conversations', 'people', 'spaces'] as const) expect(prefix[kind].length).toBeLessThanOrEqual(10);
  });

  it('conversations: only threads the caller can read, never a thread between two others; none of a message-only space', async () => {
    const alice = w.client('alice');
    await send(w.client('alice-helper'), 'alphabot', 'Private plan between agents');
    await send(client('bob'), 'alphabot', 'Bob plan with alphabot');
    // dora: Guest on handoff, reader on recipes, writer in the inbox space studio.
    principal('dora', 'human');
    grant('handoff', 'dora', 'guest');
    grant('recipes', 'dora', 'read');
    await alice.call('admin_space_create', { slug: 'studio', name: 'Studio', inbox: true });
    grant('studio', 'dora', 'write');
    await send(client('dora'), 'alice', 'Dora plan in handoff');
    const back = await send(alice, 'dora', 'Studio plan for dora', 'studio');
    for (let i = 0; i < 3; i++) await send(alice, 'dora', `Handoff plan to dora ${i}`);
    const bob = await client('bob').call<JumpOut>('jump', { query: 'plan', limit: 10 });
    expect(bob.conversations.map((c) => c.title)).toEqual(['Bob plan with alphabot']);
    expect(JSON.stringify(bob)).not.toContain('Private plan');
    // The whole HTTP envelope, not only `result` (`.call()` discards the rest): the legacy handoff hint would name
    // the newest of the three Guest-space messages above (W3-B1).
    const doraRes = await client('dora').raw<JumpOut>('jump', { query: 'plan', limit: 10 });
    expect(doraRes.status).toBe(200);
    expect(Object.keys(doraRes.body).sort()).toEqual(['ok', 'result']);
    const dora = (doraRes.body as { ok: true; result: JumpOut }).result;
    expect(dora.conversations).toEqual([{ thread_id: back.message.id, title: 'Studio plan for dora', participants: ['alice', 'dora'], space: 'studio' }]);
    const doraText = doraRes.text;
    expect(doraText).not.toContain('Dora plan in handoff');
    expect(doraText).not.toContain('Handoff plan');
    expect(dora.docs.every((d) => d.space !== 'handoff')).toBe(true);
    expect(dora.spaces.map((s) => s.slug)).not.toContain('handoff');
    // The superadmin observer sees the agents' thread (space admin of handoff), as handoff_inbox(box:'all') does.
    const forAlice = await alice.call<JumpOut>('jump', { query: 'plan', limit: 10 });
    expect(forAlice.conversations.map((c) => c.title)).toContain('Private plan between agents');
  });

  it('disabled principals: not in people for bob, marked disabled for alice; their visible work stays', async () => {
    await send(client('old-indexer'), 'bob', 'Indexer report');
    await w.client('alice').call('admin_principal_disable', { name: 'old-indexer' });
    const bob = await client('bob').call<JumpOut>('jump', { query: 'indexer', limit: 10 });
    expect(bob.people).toEqual([]);
    expect(bob.conversations.map((c) => c.title)).toEqual(['Indexer report']);
    expect(JSON.stringify(bob)).not.toContain('disabled');
    const alice = await w.client('alice').call<JumpOut>('jump', { query: 'old-indexer', limit: 10 });
    expect(alice.people).toEqual([{ name: 'old-indexer', display_name: 'old-indexer', kind: 'agent', external: false, disabled: true }]);
    // olga (delegated admin, not superadmin) sees the admin projection too; rita (no admin) never `disabled`.
    expect((await client('olga').call<JumpOut>('jump', { query: 'old-indexer' })).people[0]).toMatchObject({ disabled: true });
  });

  it('archived space: not in spaces for bob after archiving; archived for alice. Home only by the home rule', async () => {
    const alice = w.client('alice');
    await alice.call('admin_space_create', { slug: 'old-space', name: 'Old space' });
    grant('old-space', 'bob', 'admin');
    expect((await client('bob').call<JumpOut>('jump', { query: 'old-space' })).spaces).toEqual([{ slug: 'old-space', name: 'Old space' }]);
    await alice.call('admin_space_archive', { slug: 'old-space' });
    expect((await client('bob').call<JumpOut>('jump', { query: 'old-space' })).spaces).toEqual([]);
    expect((await alice.call<JumpOut>('jump', { query: 'old-space' })).spaces).toEqual([{ slug: 'old-space', name: 'Old space', archived: true }]);
    // An agent's home: kind 'home' for an admin (admin projection), plain for bob who merely reads it.
    principal('homebot', 'agent');
    await alice.call('admin_home_space_create', { principal: 'homebot', dry_run: false });
    const home = (await alice.call<{ principals: { name: string; home_space: string | null }[] }>('admin_principal_list', {})).principals.find((p) => p.name === 'homebot')!.home_space!;
    grant(home, 'bob', 'read');
    expect((await alice.call<JumpOut>('jump', { query: home })).spaces[0]).toMatchObject({ slug: home, kind: 'home' });
    const forBob = (await client('bob').call<JumpOut>('jump', { query: home })).spaces[0]!;
    expect(forBob.slug).toBe(home);
    expect(forBob).not.toHaveProperty('kind');
  });

  it('people: kind only from profile_get or the admin projection, external from the recipients entry; never trust', async () => {
    const out = await client('bob').call<JumpOut>('jump', { query: 'bot', limit: 10 });
    for (const p of out.people) expect(Object.keys(p).every((k) => ['name', 'display_name', 'kind', 'external'].includes(k))).toBe(true);
    expect(JSON.stringify(out)).not.toContain('trust');
    // Someone bob can write to without a shared membership has no public profile, so no kind: the superadmin, once it has
    // no grant of its own where bob is. Folder access alone does not even make a recipient.
    principal('pathbot', 'agent');
    setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'path', pathPrefix: 'pathbot/', docId: null, role: 'write', subjectType: 'principal', subjectId: ids.pathbot! }, w.principals.alice.id);
    h.core.db.prepare('DELETE FROM grants WHERE subject_id = ?').run(w.principals.alice.id);
    h.core.acl.version++;
    const recipients = (await client('bob').call<{ recipients: { name: string; external?: boolean }[] }>('handoff_recipients', {})).recipients;
    const recips = recipients.map((r) => r.name);
    // Both actors must be sendable, or the checks below would pass on an empty list.
    expect(recips).toContain('alice');
    expect(recips).not.toContain('pathbot');
    expect(recips).toContain('ext-carol');
    // The independent outcome first: profile_get gives bob no profile of alice, so jump must carry no kind.
    const aliceProfile = await client('bob').raw('profile_get', { name: 'alice' });
    expect(aliceProfile.body).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const found = (await client('bob').call<JumpOut>('jump', { query: 'alice' })).people.filter((p) => p.name === 'alice');
    expect(found).toEqual([{ name: 'alice', display_name: 'Alice', external: false }]);
    expect((await client('bob').call<JumpOut>('jump', { query: 'pathbot' })).people).toEqual([]);
    // Positive control: betabot shares a space with bob, profile_get answers, and jump carries its kind.
    expect((await client('bob').raw('profile_get', { name: 'betabot' })).body).toMatchObject({ ok: true });
    const betabot = (await client('bob').call<JumpOut>('jump', { query: 'betabot' })).people;
    expect(betabot).toEqual([{ name: 'betabot', display_name: 'betabot', kind: 'agent', external: false }]);
    // The external agent: external from its recipients entry.
    expect(recipients.find((r) => r.name === 'ext-carol')).toMatchObject({ external: true });
    const carol = (await client('bob').call<JumpOut>('jump', { query: 'ext-carol' })).people;
    expect(carol.map((p) => [p.name, p.external])).toEqual([['ext-carol', true]]);
  });

  it('no count, no *_more, no cursor; docs are a compact preview; one oversized public hit fits, ten stay under 64 KB', async () => {
    const alice = w.client('alice');
    const astral = '\u{1D538}'; // 4 UTF-8 bytes, 2 UTF-16 code units
    const tags = Array.from({ length: 5400 }, (_, i) => `t${String(i).padStart(9, '0')}`).join(', ');
    const fm = (i: number) => `---\ntitle: "${astral.repeat(300)}${i}"\ntags: [${tags}]\n---\n`;
    expect(fm(0).length).toBeGreaterThan(60_000);
    expect(fm(0).length).toBeLessThan(65_536);
    const longPath = (i: number) => `big${i}/${'a'.repeat(120)}/${'b'.repeat(120)}/${'c'.repeat(120)}/${'d'.repeat(100)}-${i}.md`;
    expect(Buffer.byteLength(longPath(9))).toBeLessThanOrEqual(512);
    for (let i = 0; i < 10; i++) await write(alice, 'proj-alpha', longPath(i), `${fm(i)}${'oversized hit body. '.repeat(200)}\n`);
    const one = await client('bob').raw<JumpOut>('jump', { query: 'oversized', limit: 1 });
    expect(Buffer.byteLength(one.text)).toBeLessThanOrEqual(64 * 1024);
    const r1 = (one.body as { result: JumpOut }).result;
    expect(r1.docs.length).toBe(1);
    const d = r1.docs[0]!;
    expect(Object.keys(d).sort()).toEqual(['id', 'path', 'snippet', 'space', 'title', 'updated_at']);
    expect([...d.title].length).toBe(200);
    expect(d.title).toBe(astral.repeat(200));
    expect([...d.snippet!].length).toBeLessThanOrEqual(300);
    expect(one.text).not.toContain('t000000001');
    const ten = await client('bob').raw<JumpOut>('jump', { query: 'oversized', limit: 10 });
    expect(Buffer.byteLength(ten.text)).toBeLessThanOrEqual(64 * 1024);
    const r10 = (ten.body as { result: JumpOut }).result;
    expect(r10.docs.length).toBe(10);
    expect(Object.keys(r10).sort()).toEqual(['conversations', 'docs', 'people', 'spaces']);
    expect(ten.text).not.toMatch(/_more|cursor|"total"|"count"/);
  });

  it('cutCodePoints cuts at a code-point boundary, never inside a surrogate pair', () => {
    const s = 'a\u{1F600}'.repeat(150);
    const cut = cutCodePoints(s, 201);
    expect([...cut].length).toBe(201);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut)).toBe(false);
    expect(cut.endsWith('a')).toBe(true);
    expect(cutCodePoints('short', 200)).toBe('short');
  });

  it('isolation: bob\'s broad answers carry no hidden marker (search-like inputs of the registry factory)', async () => {
    // The twin without the hidden content: a copy of this world before proj-beta is seeded (same ids).
    const twin = await cloneHarness(h);
    try {
      const beta = await seedBeta(w);
      await write(client('gammabot'), 'proj-beta', 'gamma-plan.md', '# Gamma plan notes\n\nlaunch roadmap of gammabot\n');
      const markers = [w.canary.prefix, 'proj-beta', beta.secret.doc.id, beta.plain.doc.id, 'gammabot'];
      const bobTwin = makeClient('rest', twin, tokens.bob!);
      for (const query of ['beta', 'zqbeta', 'Plan', 'notes', 'Beta project', 'launch', 'roadmap', 'gamma', w.canary.prefix]) {
        for (const limit of [1, 10]) {
          const r = await client('bob').raw('jump', { query, limit });
          for (const m of markers) expect(r.text.toLowerCase(), `${query} ${m}`).not.toContain(m.toLowerCase());
          // The same result sets (and the whole envelope) as in the world without the hidden content.
          expect(envelopeOf(r), `${query} ${limit}`).toEqual(envelopeOf(await bobTwin.raw('jump', { query, limit })));
        }
      }
      // Positive control: alice sees the hidden content, so the twins really differ.
      expect(JSON.stringify(await w.client('alice').call('jump', { query: 'gamma', limit: 10 }))).toContain('gamma-plan.md');
    } finally {
      await twin.close();
    }
  });
});
