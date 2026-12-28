// Who can write to whom in a space with messages (core/guard `isMailMember`): every member to
// every member, whatever the document role and the review mode. Sending opens exactly one new document.
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contextForRow, roleAt } from '../../src/core/guard.js';
import { setGrant } from '../../src/core/grants.js';
import { addGroupMember, createGroup } from '../../src/core/groups.js';
import { createPrincipal } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import type { PrincipalRow, Role } from '../../src/store/types.js';
import { ApiError, makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
let alice: Client;

interface Person {
  row: PrincipalRow;
  c: Client;
  mcp: Client;
}
interface Opts {
  external?: boolean;
  trust?: 'trusted' | 'limited';
}

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h, 'rest');
  alice = w.client('alice');
  // `desk`: the owner has no grant of its own there.
  await alice.call('admin_space_create', { slug: 'desk', name: 'Desk', inbox: true });
  h.core.db.prepare('DELETE FROM grants WHERE space_id = ?').run(idOf('desk'));
  h.core.acl.version++;
});
afterEach(async () => {
  expect(h.doctor().problems).toEqual([]);
  await h.close();
});

const idOf = (slug: string) => (h.core.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: string }).id;
function give(who: { id: string }, role: Role, at: { path?: string; doc?: string; group?: boolean } = {}): void {
  setGrant(
    h.core,
    { spaceId: idOf('desk'), scope: at.doc ? 'doc' : at.path ? 'path' : 'space', pathPrefix: at.path ?? null, docId: at.doc ?? null, role, subjectType: at.group ? 'group' : 'principal', subjectId: who.id },
    w.principals.alice.id,
  );
}
function person(name: string, opts: Opts = {}): Person {
  const by = w.principals.alice.id;
  const row = createPrincipal(h.core, { name, kind: 'agent', trust: opts.trust ?? 'trusted', ...(opts.external ? { external: true, ownerLabel: 'Carol' } : { ownerId: by }) }, by);
  const token = issueToken(h.core, row.id, { label: name, createdBy: by }).token;
  return { row, c: makeClient('rest', h, token), mcp: makeClient('mcp', h, token) };
}
function member(name: string, role: Role, opts: Opts = {}): Person {
  const p = person(name, opts);
  give(p.row, role);
  return p;
}
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    const why = e.details?.['reason'] ?? e.details?.['required_role'];
    return why === undefined ? e.code : `${e.code}:${String(why)}`;
  }
}
const send = (c: Client, to: string, extra: Record<string, unknown> = {}) => outcome(c.call('handoff_send', { to, title: 'T', body: 'B.', space: 'desk', ...extra }));
const ask = (c: Client, sender: string) => outcome(c.call('secret_open', { pubkey: randomBytes(32).toString('base64url'), names: ['A_KEY'], sender }));
const picker = async (c: Client) => (await c.call<{ recipients: { name: string }[] }>('handoff_recipients')).recipients.map((r) => r.name);
const last = (to: string) =>
  h.core.db
    .prepare('SELECT m.doc_id AS id, s.name AS sender, d.path FROM handoff_messages m JOIN documents d ON d.id = m.doc_id JOIN principals r ON r.id = m.recipient_id JOIN principals s ON s.id = m.sender_id WHERE r.name = ? ORDER BY m.created_at DESC, m.doc_id DESC')
    .get(to) as { id: string; sender: string; path: string } | undefined;
const count = (table: 'handoff_messages' | 'documents' | 'proposals') => (h.core.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const docIn = async (path: string) => (await alice.call<{ doc: { id: string } }>('write', { space: 'desk', path, content: '# D\n\nx\n', message: 'seed' })).doc.id;
const write = (c: Client, path: string, extra: Record<string, unknown> = {}) => outcome(c.call('write', { space: 'desk', path, content: '# D\n\ny\n', message: 'm', ...extra }));

const ROLES = ['guest', 'read', 'propose', 'write', 'admin'] as const;

describe('members write to members', () => {
  it('every role sends, answers, receives, acks, is in the picker and exchanges secrets, over REST and MCP', async () => {
    const ann = member('ann', 'write');
    for (const role of ROLES) {
      const m = member(`m-${role}`, role);
      expect([await send(m.c, 'ann'), await send(m.mcp, 'ann'), await send(ann.c, `m-${role}`)], role).toEqual(['ok', 'ok', 'ok']);
      const got = last(`m-${role}`)!;
      expect(await send(m.c, 'ann', { reply_to: got.id }), role).toBe('ok');
      expect(await outcome(m.c.call('handoff_ack', { id: got.id, expected_rev: 1, status: 'done' })), role).toBe('ok');
      expect([(await picker(ann.c)).includes(`m-${role}`), (await picker(m.c)).includes('ann')], role).toEqual([true, true]);
      expect([await ask(m.c, 'ann'), await ask(ann.c, `m-${role}`)], role).toEqual(['ok', 'ok']);
    }
  });

  it('two Viewers write to each other', async () => {
    const a = member('ann', 'read');
    const b = member('ben', 'read');
    expect([await send(a.c, 'ben'), await send(b.c, 'ann')]).toEqual(['ok', 'ok']);
  });

  it('review and limited trust do not hold mail; documents still wait', async () => {
    member('ann', 'write');
    for (const mode of ['limited', 'all'] as const) {
      await alice.call('admin_space_update', { slug: 'desk', review_mode: mode });
      for (const role of ['guest', 'read', 'propose', 'write'] as const) {
        const m = member(`${mode}-${role}`, role, { trust: 'limited' });
        const proposals = count('proposals');
        expect(await send(m.c, 'ann'), `${mode} ${role}`).toBe('ok');
        expect(count('proposals')).toBe(proposals);
        if (role === 'write') {
          expect(await write(m.c, 'notes/x.md')).toBe('ok');
          expect(count('proposals')).toBe(proposals + 1);
        }
      }
    }
  });

  it('the superadmin without a grant is a member: written to, answered, asked for secrets', async () => {
    const a = member('ann', 'read');
    expect([await send(alice, 'ann'), await send(a.c, 'alice'), await send(a.c, 'alice', { reply_to: last('ann')!.id })]).toEqual(['ok', 'ok', 'ok']);
    expect([await picker(a.c), await ask(a.c, 'alice'), await ask(alice, 'ann')]).toEqual([['alice'], 'ok', 'ok']);
    // Profiles stay for explicit co-members: being reachable does not open the owner's profile.
    expect(await outcome(a.c.call('profile_get', { name: 'alice' }))).toBe('not_found');
  });

  it('the admin capability alone is not a membership', async () => {
    const a = member('ann', 'write');
    const p = person('capable');
    h.core.db.prepare('UPDATE principals SET can_admin = 1 WHERE id = ?').run(p.row.id);
    // Without any space with messages the mail tools do not exist for it.
    expect([await send(p.c, 'ann'), await send(a.c, 'capable')]).toEqual(['not_found', 'invalid_input']);
  });

  it('membership through a named group counts both ways, also for an external; a personal none beats it', async () => {
    const a = member('ann', 'write');
    const g = createGroup(h.core, 'crew', '', w.principals.alice.id);
    give(g, 'read', { group: true });
    for (const opts of [{}, { external: true }]) {
      const name = opts.external ? 'x-crew' : 'crewman';
      const p = person(name, opts);
      addGroupMember(h.core, g.id, p.row.id, w.principals.alice.id);
      expect([await send(p.c, 'ann'), await send(a.c, name)], name).toEqual(['ok', 'ok']);
      const got = last(name)!.id;
      expect((await p.c.call<{ messages: { id: string }[] }>('handoff_inbox', {})).messages.map((m) => m.id), name).toEqual([got]);
      expect(await outcome(p.c.call('handoff_ack', { id: got, expected_rev: 1, status: 'received' })), name).toBe('ok');
      give(p.row, 'none');
      expect([await send(p.c, 'ann'), await send(a.c, name), await outcome(p.c.call('profile_get', { name: 'ann' }))], name).toEqual(['not_found', 'invalid_input', 'not_found']);
    }
  });

  it('a personal none beats the group for the target too: an eligible caller cannot write to it', async () => {
    const a = member('ann', 'write');
    const g = createGroup(h.core, 'crew', '', w.principals.alice.id);
    give(g, 'write', { group: true });
    const p = person('crewman');
    addGroupMember(h.core, g.id, p.row.id, w.principals.alice.id);
    expect((await picker(a.c)).includes('crewman')).toBe(true);
    give(p.row, 'none');
    expect([(await picker(a.c)).includes('crewman'), await send(a.c, 'crewman')]).toEqual([false, 'invalid_input']);
  });

  it('a manager is named only to who can write to that person too', async () => {
    const boss = createPrincipal(h.core, { name: 'boss', kind: 'human', trust: 'trusted' }, w.principals.alice.id);
    const a = member('ann', 'read');
    const p = createPrincipal(h.core, { name: 'managed', kind: 'agent', trust: 'trusted', ownerId: boss.id }, w.principals.alice.id);
    give(p, 'read');
    const managerSeenBy = async (c: Client) => (await c.call<{ recipients: { name: string; manager: string | null }[] }>('handoff_recipients')).recipients.find((r) => r.name === 'managed')!.manager;
    expect([await managerSeenBy(a.c), await managerSeenBy(alice)]).toEqual([null, 'boss']);
    give(boss, 'guest');
    expect(await managerSeenBy(a.c)).toBe('boss');
  });

  it('externals: any role is mail without documents, within their limits', async () => {
    const a = member('ann', 'write');
    const note = await docIn('notes/a.md');
    for (const role of ['guest', 'read', 'propose', 'write'] as const) {
      const x = member(`x-${role}`, role, { external: true });
      expect([await send(x.c, 'ann'), await send(a.c, `x-${role}`), await ask(x.c, 'ann')], role).toEqual(['ok', 'ok', 'ok']);
      expect([await outcome(x.c.call('read', { id: note })), await write(x.c, 'notes/x.md')], role).toEqual(['not_found', 'not_found']);
      expect(await send(x.c, 'ann', { body: 'x'.repeat(9000) }), role).toBe('too_large');
    }
  });

  it('disabled, removed and archived: no mail', async () => {
    const a = member('ann', 'write');
    const b = member('ben', 'read');
    h.core.db.prepare('DELETE FROM grants WHERE subject_id = ?').run(b.row.id);
    h.core.acl.version++;
    expect([await send(a.c, 'ben'), await send(b.c, 'ann')]).toEqual(['invalid_input', 'not_found']);
    give(b.row, 'read');
    expect(await send(a.c, 'ben')).toBe('ok');
    await alice.call('admin_principal_disable', { name: 'ben' });
    expect([await send(a.c, 'ben'), await picker(a.c)]).toEqual(['invalid_input', ['alice']]);
    await alice.call('admin_space_archive', { slug: 'desk' });
    expect(await send(a.c, 'alice')).toBe('not_found');
    // The superadmin still sees the archived space; it says so, and offers nobody there.
    await expect(alice.call('handoff_send', { to: 'alice', title: 'T', body: 'B.', space: 'desk' })).rejects.toThrow(/desk is archived/);
    expect((await alice.call<{ recipients: { spaces: string[] }[] }>('handoff_recipients')).recipients.flatMap((r) => r.spaces)).not.toContain('desk');
  });

  it('an explicit deny on a mail folder still blocks, looks like an unknown name, and is never suggested', async () => {
    const a = member('annabel', 'write');
    const e = member('editor', 'write');
    give(e.row, 'none', { path: 'annabel/' });
    const text = async (to: string) => {
      const r = await e.c.raw('handoff_send', { to, title: 'T', body: 'B.', space: 'desk' });
      return JSON.stringify(r.body).replaceAll(to, 'NAME');
    };
    expect(await text('annabel')).toBe(await text('nobodyy'));
    expect(await text('annabe')).not.toContain('annabel');
    expect([(await picker(e.c)).includes('annabel'), await send(a.c, 'editor')]).toEqual([false, 'ok']);
    give(a.row, 'none', { path: 'annabel/' });
    expect(await send(alice, 'annabel')).toBe('invalid_input');
  });

  it('a space without messages has no mail, and a folder named after a person is a folder', async () => {
    await alice.call('admin_grant_set', { space: 'proj-alpha', scope: 'space', subject: { type: 'principal', name: 'betabot' }, role: 'write' });
    const before = last('betabot');
    expect(await outcome(w.client('alphabot').call('write', { space: 'proj-alpha', path: 'betabot/x.md', content: '# X\n\nx\n', message: 'm' }))).toBe('ok');
    expect(last('betabot')).toEqual(before);
    expect(await send(w.client('alphabot'), 'betabot', { space: 'proj-alpha' })).toBe('invalid_input');
  });
});

describe('sending opens one new document and nothing else', () => {
  it('one message per send; the sender keeps its document role everywhere, also on what it sent', async () => {
    member('ann', 'write');
    for (const role of ['guest', 'read', 'propose'] as const) {
      const m = member(`m-${role}`, role);
      const [docs, mail] = [count('documents'), count('handoff_messages')];
      const sent = (await m.c.call<{ message: { id: string; path: string } }>('handoff_send', { to: 'ann', title: 'T', body: 'B.', space: 'desk' })).message;
      expect([count('documents') - docs, count('handoff_messages') - mail]).toEqual([1, 1]);
      const row = h.core.db.prepare("SELECT * FROM spaces WHERE slug = 'desk'").get() as never;
      const view = contextForRow(h.core, m.row);
      // The context of the send itself: that path, and nothing beside, below or at an existing document.
      const during = { ...view, inboxSend: { spaceId: idOf('desk'), pathKey: 'ann/new.md', recipientId: 'x' } };
      expect([roleAt(during, row, 'ann/new.md'), roleAt(during, row, 'ann/other.md'), roleAt(during, row, 'ann/'), roleAt(during, row), roleAt(during, row, 'ann/new.md', sent.id)].map((r) => r === 'write'), role).toEqual([true, false, false, false, false]);
      expect(roleAt(view, row, sent.path.toLowerCase()), role).not.toBe('write');
      expect(await outcome(m.c.call('delete', { id: sent.id, message: 'm' })), role).not.toBe('ok');
      expect(await outcome(m.c.call('read', { id: sent.id })), role).toBe('ok');
    }
  });

  it('mail of others stays unreadable for every role but Admin', async () => {
    const a = member('ann', 'read');
    member('ben', 'propose');
    const id = (await a.c.call<{ message: { id: string } }>('handoff_send', { to: 'ben', title: 'Private', body: 'B.', space: 'desk' })).message.id;
    const seen: Record<string, string> = {};
    for (const role of ROLES) seen[role] = await outcome(member(`o-${role}`, role).c.call('read', { id }));
    expect(seen).toEqual({ guest: 'not_found', read: 'not_found', propose: 'not_found', write: 'not_found', admin: 'ok' });
  });

  it('mail between two others that is moved into the folder of a Guest or external stays unreadable to it', async () => {
    const a = member('ann', 'write');
    member('ben', 'write');
    for (const r of [member('gus', 'guest'), member('xeno', 'write', { external: true }), member('eve', 'write')]) {
      const id = (await a.c.call<{ message: { id: string } }>('handoff_send', { to: 'ben', title: `For ben, not ${r.row.name}`, body: 'Private.', space: 'desk' })).message.id;
      await alice.call('move', { id, to_path: `${r.row.name}/moved.md` });
      const missing = await r.c.raw('read', { id: '01JZZZZZZZZZZZZZZZZZZZZZZZ' });
      const hidden = await r.c.raw('read', { id });
      expect([hidden.status, hidden.body], r.row.name).toEqual([missing.status, missing.body]);
    }
    // An ordinary document an editor moves there is meant for it.
    const note = await docIn('notes/for-gus.md');
    await alice.call('move', { id: note, to_path: 'gus/note.md' });
    const gus = makeClient('rest', h, issueToken(h.core, (h.core.db.prepare("SELECT id FROM principals WHERE name = 'gus'").get() as { id: string }).id, { label: 'g2' }).token);
    expect(await outcome(gus.call('read', { id: note }))).toBe('ok');
  });

  it('message paths tell nothing about mail of others with the same title', async () => {
    const a = member('ann', 'write');
    member('ben', 'write');
    const g = member('gus', 'guest');
    const path = async (c: Client) => (await c.call<{ message: { path: string } }>('handoff_send', { to: 'ben', title: 'Salary', body: 'x', space: 'desk' })).message.path;
    const shape = /^ben\/\d{4}-\d\d-\d\d-salary-[0-9a-f]{8}\.md$/;
    const alone = await path(g.c);
    await path(a.c);
    const after = await path(g.c);
    expect([alone, after]).toEqual([expect.stringMatching(shape), expect.stringMatching(shape)]);
  });
});

describe('only handoff_send puts something in a mailbox', () => {
  it('write, a binary file, a proposal and an upload into a member\'s folder are refused; the owner\'s folder too', async () => {
    member('ann', 'read');
    const e = member('editor', 'write');
    const p = member('prop', 'propose');
    const [docs, mail, proposals] = [count('documents'), count('handoff_messages'), count('proposals')];
    for (const c of [e.c, p.c, alice]) {
      expect(await write(c, 'ann/x.md')).toBe('invalid_input');
      expect(await write(c, 'ANN/sub/x.md')).toBe('invalid_input');
      expect(await write(c, 'alice/x.md')).toBe('invalid_input');
      if (c === alice) expect(await outcome(c.call('propose', { space: 'desk', path: 'ann/x.md', content: 'x', message: 'm' }))).toBe('invalid_input');
      expect(await outcome(c.call('write', { space: 'desk', path: 'ann/x.bin', content_base64: 'AAEC', message: 'm' }))).toBe('invalid_input');
    }
    const upload = (path: string) => fetch(`${h.url}/api/v1/files/desk/${path}?message=m`, { method: 'PUT', headers: { authorization: `Bearer ${w.tokens.alice}`, 'content-type': 'application/octet-stream' }, body: 'x' });
    const up = await upload('ann/up.bin');
    expect([up.status, ((await up.json()) as { error: { code: string } }).error.code]).toEqual([400, 'invalid_input']);
    expect([count('documents'), count('handoff_messages'), count('proposals')]).toEqual([docs, mail, proposals]);
    await expect(e.c.call('write', { space: 'desk', path: 'ann/x.md', content: 'x', message: 'm' })).rejects.toThrow(/handoff_send\(to="ann"/);
    // Whoever cannot send to ann is not told to: denied the folder itself, but allowed one below it.
    give(e.row, 'none', { path: 'ann/' });
    give(e.row, 'write', { path: 'ann/sub/' });
    await expect(e.c.call('write', { space: 'desk', path: 'ann/sub/x.md', content: 'x', message: 'm' })).rejects.toThrow(/desk\/ann\/ is reserved for messages; use another folder/);
    // Everyone else's folders are ordinary.
    expect([await write(e.c, 'nobody/x.md'), (await upload('nobody/up.bin')).status]).toEqual(['ok', 200]);
  });

  it('every role is pointed to handoff_send, not to a role it does not need; who cannot send learns nothing', async () => {
    const a = member('ann', 'write');
    member('ben', 'write');
    const hidden = (await a.c.call<{ message: { path: string } }>('handoff_send', { to: 'ben', title: 'Hidden', body: 'x', space: 'desk' })).message.path;
    const text = async (c: Client, path: string) => {
      const r = await c.raw('write', { space: 'desk', path, content: 'x', message: 'm' });
      return `${r.status} ${JSON.stringify(r.body)}`;
    };
    // `handoff` keeps the write tool listed for those who could not write anywhere else.
    const viewers = [member('gus', 'guest'), member('vic', 'read'), member('pip', 'propose'), member('xeno', 'read', { external: true })];
    for (const p of viewers) w.h.core.db.prepare("INSERT INTO grants (id, space_id, scope, subject_type, subject_id, role, granted_at) VALUES (?, ?, 'space', 'principal', ?, 'write', 1)").run(`w-${p.row.name}`, w.spaces.shared.id, p.row.id);
    h.core.acl.version++;
    for (const p of viewers) {
      for (const path of ['ann/x.md', 'ANN/x.md', 'ben/x.md', hidden]) expect(await text(p.c, path), `${p.row.name} ${path}`).toMatch(/^400 .*Send a message with handoff_send\(to=/);
      // An ordinary folder keeps the ordinary answer.
      expect(await text(p.c, 'nobody/x.md'), p.row.name).not.toContain('handoff_send');
    }
    const vic = viewers[1]!;
    expect(await text(vic.c, 'nobody/x.md')).toMatch(/this needs propose/);
    // A message the Viewer sent itself: a change of an existing document, so its role is what matters.
    const own = (await vic.c.call<{ message: { path: string } }>('handoff_send', { to: 'ann', title: 'Mine', body: 'x', space: 'desk' })).message.path;
    expect(await text(vic.c, own)).toMatch(/this needs propose/);
    // Denied ann's folder: as for a denied folder of anybody.
    give(vic.row, 'none', { path: 'ann/' });
    give(vic.row, 'none', { path: 'zed/' });
    expect((await text(vic.c, 'ann/x.md')).replaceAll('ann', 'N')).toBe((await text(vic.c, 'zed/x.md')).replaceAll('zed', 'N'));
    // Not a member at all, with write elsewhere.
    const out = w.client('alice-helper');
    expect((await text(out, 'ann/x.md')).replaceAll('ann', 'N')).toBe((await text(out, 'zed/x.md')).replaceAll('zed', 'N'));
  });

  it('the refusal is the same whether the path is free or taken by a message the writer cannot see', async () => {
    const a = member('ann', 'write');
    member('ben', 'write');
    const e = member('editor', 'write');
    const path = (await a.c.call<{ message: { path: string } }>('handoff_send', { to: 'ben', title: 'Hidden', body: 'x', space: 'desk' })).message.path;
    for (const extra of [{}, { expected_rev: 0 }, { expected_rev: 1 }]) {
      const taken = await e.c.raw('write', { space: 'desk', path, content: 'x', message: 'm', ...extra });
      const free = await e.c.raw('write', { space: 'desk', path: path.replace('.md', 'x.md'), content: 'x', message: 'm', ...extra });
      expect([taken.status, taken.body]).toEqual([free.status, free.body]);
    }
  });

  it('a proposal made before its folder became a mailbox cannot be accepted into it', async () => {
    const p = member('prop', 'propose');
    const r = await p.c.call<{ proposal: { id: string } }>('write', { space: 'desk', path: 'late/idea.md', content: '# Idea\n\nx\n', message: 'm' });
    member('late', 'read');
    expect(await outcome(alice.call('proposal_decide', { id: r.proposal.id, decision: 'accept' }))).toBe('invalid_input');
    expect([last('late'), await outcome(alice.call('proposal_decide', { id: r.proposal.id, decision: 'reject', note: 'n' }))]).toEqual([undefined, 'ok']);
  });

  it('existing documents there can still be edited, and a moved document is not mail', async () => {
    member('ann', 'write');
    const id = await docIn('notes/b.md');
    await alice.call('move', { id, to_path: 'ann/b.md' });
    expect(last('ann')).toBeUndefined();
    expect(await write(alice, 'ann/b.md', { expected_rev: 2 })).toBe('ok');
    expect(last('ann')).toBeUndefined();
  });
});
