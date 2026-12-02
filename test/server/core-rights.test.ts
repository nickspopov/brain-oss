// Rights of the four core tools beyond write/edit (contract 1.18 lists them to every agent): move needs write on
// the source and the destination path (same space only), delete and revert need write, history needs read.
// Callers without them get the same answers as before: not_found where they cannot read, forbidden where they
// can only read. Where writes need review, revert becomes a proposal, move and delete are refused.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HistoryResult, ReadResult, WriteResult } from '../helpers/api.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

async function expectCode(p: Promise<unknown>, code: string, details?: Record<string, unknown>): Promise<void> {
  await expect(p).rejects.toMatchObject({ code, ...(details ? { details } : {}) });
}

let h: Harness;
let w: World;
let alice: Client;

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
  alice = w.client('alice');
});
afterEach(async () => {
  expect(h.doctor().problems).toEqual([]);
  await h.close();
});

/** A document with two revisions, written by `who` in `space`. */
async function twoRevs(who: Client, space: string, path: string): Promise<string> {
  const a = await who.call<WriteResult>('write', { space, path, content: '# Doc\n\none\n', message: 'first' });
  await who.call<WriteResult>('write', { space, path, content: '# Doc\n\ntwo\n', message: 'second', expected_rev: 1 });
  return a.doc!.id;
}

/** move, delete, revert and history on `id` by `c`: the error code of each (or "ok"). */
async function outcomes(c: Client, id: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const calls: [string, Record<string, unknown>][] = [
    ['history', { id }],
    ['revert', { id, to_rev: 1, message: 'back' }],
    ['move', { id, to_path: 'moved-elsewhere.md' }],
    ['delete', { id }],
  ];
  for (const [op, input] of calls) {
    const r = await c.raw(op, input);
    out[op] = r.body.ok ? 'ok' : `${r.body.error.code}${r.body.error.details?.reason ? `:${String(r.body.error.details.reason)}` : ''}`;
  }
  return out;
}

const head = async (id: string) => (await alice.call<ReadResult>('read', { id })).doc;

describe('who may move, delete, revert and see history', () => {
  it('write on the space: all four work, each is a revision in history', async () => {
    const alphabot = w.client('alphabot');
    const id = await twoRevs(alphabot, 'proj-alpha', 'a.md');
    expect(await outcomes(alphabot, id)).toEqual({ history: 'ok', revert: 'ok', move: 'ok', delete: 'ok' });
    const kinds = (await alice.call<HistoryResult>('history', { id })).revisions.map((r) => r.kind);
    expect(kinds).toEqual(['delete', 'move', 'revert', 'update', 'create']);
  });

  it('read only: history works, the three writes are forbidden and change nothing', async () => {
    const id = await twoRevs(w.client('alice-helper'), 'shared', 'r.md');
    expect(await outcomes(w.client('alphabot'), id)).toEqual({ history: 'ok', revert: 'forbidden', move: 'forbidden', delete: 'forbidden' });
    expect(await head(id)).toMatchObject({ rev: 2, path: 'r.md' });
  });

  it('no access: all four answer not_found, as for a document that does not exist', async () => {
    const id = await twoRevs(w.client('alphabot'), 'proj-alpha', 'hidden.md');
    expect(await outcomes(w.client('betabot'), id)).toEqual({ history: 'not_found', revert: 'not_found', move: 'not_found', delete: 'not_found' });
    expect(await head(id)).toMatchObject({ rev: 2 });
  });

  it('a Guest of the inbox space gets no write op, by name either', async () => {
    await alice.call('admin_principal_create', { name: 'guesty', kind: 'agent', trust: 'trusted' });
    await alice.call('admin_grant_set', { space: 'handoff', scope: 'space', subject: { type: 'principal', name: 'guesty' }, role: 'guest' });
    const { token } = await alice.call<{ token: string }>('admin_token_issue', { principal: 'guesty' });
    const gc = makeClient('rest', h, token);
    const inHandoff = await twoRevs(w.client('alice-helper'), 'handoff', 'notes/plain.md');
    expect(await outcomes(gc, inHandoff)).toEqual({ history: 'not_found', revert: 'not_found', move: 'not_found', delete: 'not_found' });
    // recipes: read for all agents. With read only anywhere, the write tools are not in its set at all (1.20).
    const recipe = await twoRevs(w.client('alice-assistant'), 'recipes', 'r.md');
    expect(await outcomes(gc, recipe)).toEqual({ history: 'ok', revert: 'not_found', move: 'not_found', delete: 'not_found' });
  });

  it('an external agent (messages only) gets no write op, by name either', async () => {
    const out = await alice.call<{ token: string }>('admin_agent_connect', { name: 'ext-bot', outside: 'Carol', harness: 'generic', spaces: [{ space: 'handoff', role: 'guest' }] });
    const ext = makeClient('rest', h, out.token);
    for (const [space, who] of [['handoff', 'alice-helper'], ['shared', 'alice-helper'], ['recipes', 'alice-assistant']] as const) {
      const id = await twoRevs(w.client(who), space, `ext-${space}.md`);
      expect(await outcomes(ext, id)).toEqual({ history: 'not_found', revert: 'not_found', move: 'not_found', delete: 'not_found' });
    }
  });
});

describe('move: write on the source and the destination, same space only', () => {
  it('destination where the caller only reads: forbidden, nothing moves', async () => {
    w.grant('proj-alpha', { principal: 'alphabot' }, 'read', { path: 'locked/' });
    const alphabot = w.client('alphabot');
    const id = (await alphabot.call<WriteResult>('write', { space: 'proj-alpha', path: 'free.md', content: '# F\n', message: 'm' })).doc!.id;
    await expectCode(alphabot.call('move', { id, to_path: 'locked/free.md' }), 'forbidden');
    expect(await head(id)).toMatchObject({ path: 'free.md', rev: 1 });
  });

  it('source where the caller only reads: forbidden even to a writable destination', async () => {
    const id = (await alice.call<WriteResult>('write', { space: 'proj-alpha', path: 'locked/doc.md', content: '# L\n', message: 'm' })).doc!.id;
    w.grant('proj-alpha', { principal: 'alphabot' }, 'read', { path: 'locked/' });
    await expectCode(w.client('alphabot').call('move', { id, to_path: 'open.md' }), 'forbidden');
    expect(await head(id)).toMatchObject({ path: 'locked/doc.md' });
  });

  it('destination the caller cannot see: not_found', async () => {
    w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { path: 'secret/' });
    const alphabot = w.client('alphabot');
    const id = (await alphabot.call<WriteResult>('write', { space: 'proj-alpha', path: 'x.md', content: '# X\n', message: 'm' })).doc!.id;
    await expectCode(alphabot.call('move', { id, to_path: 'secret/x.md' }), 'not_found');
  });

  it('a write grant on the document alone moves it nowhere the caller cannot write', async () => {
    const id = (await alice.call<WriteResult>('write', { space: 'shared', path: 'one.md', content: '# One\n', message: 'm' })).doc!.id;
    w.grant('shared', { principal: 'alphabot' }, 'write', { docId: id });
    await expectCode(w.client('alphabot').call('move', { id, to_path: 'two.md' }), 'forbidden');
    // The same grant is enough to delete that document.
    await w.client('alphabot').call('delete', { id });
  });

  it('to another space is refused, even with write in both', async () => {
    const helper = w.client('alice-helper');
    const id = (await helper.call<WriteResult>('write', { space: 'shared', path: 's.md', content: '# S\n', message: 'm' })).doc!.id;
    await expectCode(helper.call('move', { id, to_space: 'handoff', to_path: 's.md' }), 'invalid_input');
    expect(await head(id)).toMatchObject({ space: 'shared', path: 's.md' });
  });
});

describe('reversible: every change is a revision and can be undone', () => {
  it('delete is undone by revert (or restore), move by moving back, revert by another revert', async () => {
    const alphabot = w.client('alphabot');
    const id = await twoRevs(alphabot, 'proj-alpha', 'u.md');
    await alphabot.call('delete', { id });
    const back = await alphabot.call<WriteResult>('revert', { id, to_rev: 2, message: 'undo delete' });
    expect(back.status).toBe('committed');
    expect((await alphabot.call<ReadResult>('read', { id })).content).toBe('# Doc\n\ntwo\n');
    await alphabot.call('move', { id, to_path: 'v.md' });
    await alphabot.call('move', { id, to_path: 'u.md' });
    await alphabot.call('revert', { id, to_rev: 1, message: 'to one' });
    await alphabot.call('revert', { id, to_rev: 2, message: 'undo revert' });
    const r = await alphabot.call<ReadResult>('read', { id });
    expect(r.doc.path).toBe('u.md');
    expect(r.content).toBe('# Doc\n\ntwo\n');
    const kinds = (await alphabot.call<HistoryResult>('history', { id })).revisions.map((x) => x.kind);
    // Reverting a deleted document to the body it already has is just the restore.
    expect(kinds).toEqual(['revert', 'revert', 'move', 'move', 'restore', 'delete', 'update', 'create']);
  });
});

describe('home spaces: the agent and the curators', () => {
  it('the agent and a curator manage unsorted/; other agents see nothing', async () => {
    await alice.call('admin_home_space_create', { principal: 'betabot', dry_run: false });
    const betabot = w.client('betabot');
    const note = await betabot.call<WriteResult>('write', { content: '# Idea\n\nfirst\n', message: 'note' });
    expect(note.doc!.space).toBe('agent-betabot');
    const id = note.doc!.id;
    await betabot.call('write', { space: 'agent-betabot', path: note.doc!.path, content: '# Idea\n\nsecond\n', message: 'more', expected_rev: 1 });
    expect(await outcomes(betabot, id)).toEqual({ history: 'ok', revert: 'ok', move: 'ok', delete: 'ok' });

    const second = await betabot.call<WriteResult>('write', { content: '# Other\n\nfirst\n', message: 'note' });
    await betabot.call('write', { space: 'agent-betabot', path: second.doc!.path, content: '# Other\n\nsecond\n', message: 'more', expected_rev: 1 });
    // alice-assistant is in the group curators: admin in every home space.
    expect(await outcomes(w.client('alice-assistant'), second.doc!.id)).toEqual({ history: 'ok', revert: 'ok', move: 'ok', delete: 'ok' });

    const third = await betabot.call<WriteResult>('write', { content: '# Third\n\nfirst\n', message: 'note' });
    for (const who of ['alphabot', 'alice-helper'] as const) {
      expect(await outcomes(w.client(who), third.doc!.id)).toEqual({ history: 'not_found', revert: 'not_found', move: 'not_found', delete: 'not_found' });
    }
  });
});

describe('review still applies', () => {
  const cases = [
    { name: 'review_mode all', setup: { review_mode: 'all' }, path: 'n.md' },
    { name: 'review_mode limited, trust limited', setup: { review_mode: 'limited' }, path: 'n.md' },
    { name: 'protected path', setup: { protected_paths: ['AGENTS.md'] }, path: 'AGENTS.md' },
  ];
  it.each(cases)('$name: revert is proposed, move and delete are refused, nothing changes', async (c) => {
    // alphabot: trust limited, role write in proj-alpha (not admin).
    const alphabot = w.client('alphabot');
    const id = await twoRevs(alice, 'proj-alpha', c.path);
    await alice.call('admin_space_update', { slug: 'proj-alpha', ...c.setup });
    const rv = await alphabot.call<WriteResult>('revert', { id, to_rev: 1, message: 'back' });
    expect(rv.status).toBe('proposed');
    await expectCode(alphabot.call('move', { id, to_path: 'elsewhere.md' }), 'forbidden', { reason: 'review_required' });
    await expectCode(alphabot.call('delete', { id }), 'forbidden', { reason: 'review_required' });
    expect(await head(id)).toMatchObject({ rev: 2, path: c.path });
    expect((await alphabot.call<HistoryResult>('history', { id })).revisions).toHaveLength(2);
  });

  it('moving a document onto a protected path is refused too', async () => {
    await alice.call('admin_space_update', { slug: 'proj-alpha', protected_paths: ['AGENTS.md'] });
    const alphabot = w.client('alphabot');
    const id = (await alphabot.call<WriteResult>('write', { space: 'proj-alpha', path: 'draft.md', content: '# D\n', message: 'm' })).doc!.id;
    await expectCode(alphabot.call('move', { id, to_path: 'AGENTS.md' }), 'forbidden', { reason: 'review_required' });
  });
});
