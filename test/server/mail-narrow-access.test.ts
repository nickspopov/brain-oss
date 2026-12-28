// Mail for someone who has access to single documents or folders of a space with messages, not to the space itself
// (say, an agent of another project that may edit one bug report there): no mail, and no way to learn who is a member.
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import type { PrincipalRow, Role } from '../../src/store/types.js';
import { ApiError, makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
let alice: Client;
let ann: Client;

const idOf = (slug: string) => (h.core.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: string }).id;
function give(who: PrincipalRow, role: Role, at: { path?: string; doc?: string } = {}): void {
  setGrant(
    h.core,
    { spaceId: idOf('desk'), scope: at.doc ? 'doc' : at.path ? 'path' : 'space', pathPrefix: at.path ?? null, docId: at.doc ?? null, role, subjectType: 'principal', subjectId: who.id },
    w.principals.alice.id,
  );
}
function person(name: string): { row: PrincipalRow; c: Client } {
  const by = w.principals.alice.id;
  const row = createPrincipal(h.core, { name, kind: 'agent', trust: 'trusted', ownerId: by }, by);
  return { row, c: makeClient('rest', h, issueToken(h.core, row.id, { label: name, createdBy: by }).token) };
}
/** Code and text of a refusal (without the operation name), or `ok`. */
async function say(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return `${e.code}: ${e.message.replace(/^\S+ failed: \S+: /, '')}`;
  }
}
const send = (c: Client, to: string, extra: Record<string, unknown> = {}) => say(c.call('handoff_send', { to, title: 'T', body: 'B.', ...extra }));
const picker = async (c: Client) => (await c.call<{ recipients: { name: string }[] }>('handoff_recipients')).recipients.map((r) => r.name);
const ask = (c: Client, sender: string) => say(c.call('secret_open', { pubkey: randomBytes(32).toString('base64url'), names: ['A_KEY'], sender }));

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h, 'rest');
  alice = w.client('alice');
  await alice.call('admin_space_create', { slug: 'desk', name: 'Desk', inbox: true });
  const a = person('annabel');
  give(a.row, 'write');
  ann = a.c;
});
afterEach(async () => {
  await h.close();
});

/** One document or one ordinary folder: the same answers. */
async function narrow(kind: 'document' | 'folder'): Promise<Client> {
  const doc = (await alice.call<{ doc: { id: string } }>('write', { space: 'desk', path: 'bugs/inbox-solo.md', content: '# D\n\nx\n', message: 'm' })).doc.id;
  const p = person('solo');
  give(p.row, 'write', kind === 'document' ? { doc } : { path: 'bugs/' });
  expect(await say(p.c.call('edit', { id: doc, edits: [{ old_text: 'x', new_text: 'y' }], message: 'm' }))).toBe('ok');
  return p.c;
}

for (const kind of ['document', 'folder'] as const) {
  it(`one ${kind}: no mail in either direction, no picker entry, no profile, no secrets`, async () => {
    const solo = await narrow(kind);
    expect(await send(solo, 'annabel', { space: 'desk' })).not.toBe('ok');
    expect(await send(solo, 'annabel')).not.toBe('ok');
    expect(await send(ann, 'solo', { space: 'desk' })).toMatch(/^invalid_input: .*No agent "solo"/);
    expect([await picker(solo), (await picker(ann)).includes('solo')]).toEqual([[], false]);
    expect(await say(solo.call('profile_get', { name: 'annabel' }))).toMatch(/^not_found/);
    expect(await say(solo.call('profile_get', { name: 'annabel' }))).toBe(await say(solo.call('profile_get', { name: 'nobody-here' })));
    const refused = 'invalid_input: Input is invalid: sender: No such recipient.';
    expect([await ask(solo, 'annabel'), await ask(solo, 'nobody-here'), await ask(ann, 'solo'), await ask(ann, 'nobody-here')]).toEqual([refused, refused, refused, refused]);
    expect(await say(solo.call('write', { space: 'desk', path: 'annabel/x.md', content: 'x', message: 'm' }))).toBe(
      await say(solo.call('write', { space: 'desk', path: 'nobody-here/x.md', content: 'x', message: 'm' })),
    );
  });

  it(`one ${kind}: a refused send says the same for every name and gives no hint`, async () => {
    const solo = await narrow(kind);
    const names = ['annabel', 'annabe', 'alice', 'betabot', 'nobody-here', 'solo'];
    for (const extra of [{ space: 'desk' }, {}]) {
      const answers = await Promise.all(names.map(async (to) => (await solo.raw('handoff_send', { to, title: 'T', body: 'B.', ...extra })).body));
      for (const a of answers) expect(a).toEqual(answers[0]);
      expect(JSON.stringify(answers[0])).toContain('Access to single documents or folders does not include mail');
    }
    expect(await send(solo, 'annabel', { space: 'desk' })).toMatch(/You are not a member of desk\./);
    // A space it cannot see at all answers like one that does not exist.
    expect(await send(solo, 'annabel', { space: 'handoff' })).toBe(await send(solo, 'annabel', { space: 'no-such-space' }));
  });

  it(`one ${kind}: a real name costs no more work than an unknown one, for a send and a secret request`, async () => {
    const solo = await narrow(kind);
    const row = h.core.db.prepare("SELECT id FROM principals WHERE name = 'solo'").get() as { id: string };
    // Also a member elsewhere, so that its picker is not empty.
    setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'read', subjectType: 'principal', subjectId: row.id }, w.principals.alice.id);
    const queries = async (run: () => Promise<string>): Promise<[string, number]> => {
      const real = h.core.db;
      let n = 0;
      // The driver's methods are fixed properties: proxy an empty object, not the database itself.
      h.core.db = new Proxy({} as typeof real, {
        get(_, key) {
          if (key === 'prepare') n++;
          const v = Reflect.get(real, key, real) as unknown;
          return typeof v === 'function' ? (v.bind(real) as unknown) : v;
        },
      });
      try {
        return [await run(), n];
      } finally {
        h.core.db = real;
      }
    };
    for (const run of [(n: string) => () => ask(solo, n), (n: string) => () => send(solo, n, { space: 'desk' }), (n: string) => () => send(solo, n)]) {
      await run('warm-up')();
      const [hidden, a] = await queries(run('annabel'));
      const [missing, b] = await queries(run('zzzzzzz'));
      expect(missing).toMatch(/^invalid_input: .*(No such recipient|You are not a member of desk|No agent "zzzzzzz")/);
      expect(hidden).toBe(missing.replaceAll('zzzzzzz', 'annabel'));
      expect(a).toBeGreaterThan(0);
      expect(a).toBe(b);
    }
  });

  it(`an outbox-only leftover: an answer that arrives after the membership ended (${kind}) is still announced`, async () => {
    const p = person('left');
    give(p.row, 'read');
    const id = (await p.c.call<{ message: { id: string } }>('handoff_send', { to: 'annabel', title: 'Q', body: 'B.', space: 'desk' })).message.id;
    h.core.db.prepare('DELETE FROM grants WHERE subject_id = ?').run(p.row.id);
    h.core.acl.version++;
    give(p.row, 'read', kind === 'document' ? { doc: id } : { path: 'annabel/' });
    await ann.call('handoff_ack', { id, expected_rev: 1, status: 'done' });
    const out = await p.c.call<{ spaces: { slug: string; inbox?: { outbox: { answered: number } } }[] }>('start_here', {});
    expect(out.spaces.find((s) => s.slug === 'desk')?.inbox?.outbox.answered).toBe(1);
  });

  it(`one ${kind}: start_here shows no inbox there, and lists the space`, async () => {
    const solo = await narrow(kind);
    const out = await solo.call<{ spaces: { slug: string; inbox?: unknown }[]; mail?: unknown }>('start_here', {});
    expect(out.spaces.filter((s) => s.slug === 'desk').map((s) => s.inbox)).toEqual([undefined]);
    expect(out.mail).toBeUndefined();
  });

  it(`one ${kind} here and a membership elsewhere: mail works there, and names of this space stay unknown`, async () => {
    const solo = await narrow(kind);
    const row = h.core.db.prepare("SELECT id FROM principals WHERE name = 'solo'").get() as { id: string };
    setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'read', subjectType: 'principal', subjectId: row.id }, w.principals.alice.id);
    expect(await send(solo, 'betabot')).toBe('ok');
    const say2 = async (to: string) => (await send(solo, to)).replaceAll(to, 'NAME');
    expect(await say2('annabel')).toBe(await say2('nobody'));
    expect(await send(solo, 'annabe')).not.toContain('annabel');
  });

  it(`mail from before the membership ended stays readable through its owner's ${kind} access, and cannot be answered`, async () => {
    const p = person('left');
    give(p.row, 'read');
    expect(await send(ann, 'left', { space: 'desk' })).toBe('ok');
    const id = (h.core.db.prepare('SELECT doc_id AS id FROM handoff_messages WHERE recipient_id = ?').get(p.row.id) as { id: string }).id;
    h.core.db.prepare('DELETE FROM grants WHERE subject_id = ?').run(p.row.id);
    h.core.acl.version++;
    give(p.row, 'read', kind === 'document' ? { doc: id } : { path: 'left/' });
    expect(await say(p.c.call('read', { id }))).toBe('ok');
    expect(await send(p.c, 'annabel', { reply_to: id })).toMatch(/You are not a member of desk\./);
  });
}

it("write on a member's folder is not mail: no sending, no picker entry, and a document there is refused", async () => {
  const p = person('solo');
  give(p.row, 'write', { path: 'annabel/' });
  expect(await send(p.c, 'annabel', { space: 'desk' })).toMatch(/You are not a member of desk\./);
  expect([await picker(p.c), (await send(ann, 'solo')) === 'ok']).toEqual([[], false]);
  expect(await say(p.c.call('write', { space: 'desk', path: 'annabel/x.md', content: 'x', message: 'm' }))).toBe('invalid_input: Input is invalid: path: desk/annabel/ is reserved for messages; use another folder.');
});

it('write on a folder that resembles a member: the note about a misspelt name does not name the member', async () => {
  const p = person('solo');
  // Even with write on the member's folder too: that it is a member's is what must not show.
  give(p.row, 'write', { path: 'anabel/' });
  give(p.row, 'write', { path: 'annabel/' });
  const mcp = makeClient('mcp', h, issueToken(h.core, p.row.id, { label: 'mcp', createdBy: w.principals.alice.id }).token);
  const args = { space: 'desk', path: 'anabel/x.md', content: 'x', message: 'm' };
  const text = (await mcp.raw('write', args)).text;
  expect(text).toContain('Committed: desk/anabel/x.md');
  expect(text).not.toContain('annabel');
  // Control: a member gets the note (in a folder that holds nothing yet).
  const m = person('mate');
  give(m.row, 'write');
  const mate = makeClient('mcp', h, issueToken(h.core, m.row.id, { label: 'mcp', createdBy: w.principals.alice.id }).token);
  expect((await mate.raw('write', { ...args, path: 'annable/y.md' })).text).toContain('To write to annabel use handoff_send');
});

it('a grant on a folder with its own name is not a mailbox: nobody can write to it', async () => {
  const p = person('solo');
  give(p.row, 'write', { path: 'solo/' });
  expect(await send(ann, 'solo', { space: 'desk' })).toMatch(/No agent "solo"/);
  expect([(await picker(ann)).includes('solo'), (await send(p.c, 'annabel')) === 'ok']).toEqual([false, false]);
  expect(await say(p.c.call('write', { space: 'desk', path: 'solo/x.md', content: 'x', message: 'm' }))).toBe('ok');
});
