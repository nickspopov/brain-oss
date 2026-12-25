// `not_found` for a document address (core/addresshelp.ts): the text names the next step, computed only from what the
// caller can read. The second half asks the same questions before and after something hidden exists: the whole answer,
// with the MCP text, must not change by a byte.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { createSpace } from '../../src/core/spaces.js';
import { issueToken } from '../../src/core/tokens.js';
import type { WriteResult } from '../helpers/api.js';
import { ADAPTERS, makeClient, type Client, type RawResponse } from '../helpers/clients/index.js';
import { buildWorld, RANDOM_ID, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

type Input = Record<string, unknown>;

/** Operations that take `{ id }` or `{ space, path }`, with the rest of a valid input. */
const ADDRESS_OPS: readonly (readonly [op: string, extra: Input])[] = [
  ['read', {}],
  ['history', {}],
  ['history', { summary: true }],
  ['diff', { from: 1 }],
  ['edit', { edits: [{ old_text: 'a', new_text: 'b' }], message: 'm' }],
  ['delete', {}],
  ['move', { to_path: 'elsewhere.md' }],
  ['revert', { to_rev: 1, message: 'm' }],
];

describe.each(ADAPTERS)('address help via %s', (adapter) => {
  let h: Harness;
  let w: World;
  let alice: Client;
  let bot: Client;

  beforeEach(async () => {
    h = await startHarness();
    w = buildWorld(h, adapter);
    w.fullSet('alphabot');
    alice = w.client('alice');
    bot = w.client('alphabot');
  });
  afterEach(() => h.close());

  const put = async (space: string, path: string, by: Client = alice): Promise<string> =>
    (await by.call<WriteResult>('write', { space, path, content: `# ${path}\n`, expected_rev: 0, message: 'seed' })).doc!.id;

  async function answer(c: Client, op: string, input: Input, code = 'not_found'): Promise<string> {
    const r = await c.raw(op, input);
    if (r.body.ok) throw new Error(`${op} succeeded`);
    expect(r.body.error.code, r.body.error.message).toBe(code);
    if (adapter === 'mcp') expect((JSON.parse(r.text) as { rendered: string }).rendered).toContain(r.body.error.message);
    return r.body.error.message;
  }

  describe('texts', () => {
    beforeEach(async () => {
      for (const p of ['notes/kitchen-sink.md', 'backlog.md', 'design/Plan.md', 'decisions/0007-storage.md']) await put('proj-alpha', p);
    });
    const read = (path: string, space = 'proj-alpha') => answer(bot, 'read', { space, path });

    it('a folder: use list', async () => {
      expect(await read('notes')).toBe('`notes` is a folder; use list(space="proj-alpha", path="notes").');
      expect(await read('Notes')).toContain('is a folder');
    });

    it.each([
      ['notes/kitchensink.md', 'notes/kitchen-sink.md'],
      ['Notes/Kitchen_Sink', 'notes/kitchen-sink.md'],
      ['notes/kitchne-sink.md', 'notes/kitchen-sink.md'],
      ['backlog', 'backlog.md'],
      ['docs/backlog.md', 'backlog.md'],
      ['plan.md', 'design/Plan.md'],
      ['proj-alpha/backlog.md', 'backlog.md'],
      ['decision/0007-storage.md', 'decisions/0007-storage.md'],
    ])('%s: did you mean %s', async (path, real) => {
      expect(await read(path)).toBe(`No document at this path in proj-alpha that you can read. Did you mean "${real}"?`);
    });

    it('at most three suggestions, the closest first', async () => {
      for (const f of ['a', 'b', 'c', 'd']) await put('proj-alpha', `${f}/backlog.md`);
      expect(await read('backlog.txt')).toBe('No document at this path in proj-alpha that you can read. Did you mean "backlog.md" or "a/backlog.md" or "b/backlog.md"?');
    });

    it('the same path in another space, only when this one has nothing close', async () => {
      expect(await read('backlog.md', 'shared')).toBe('No document at this path in shared that you can read. The same path exists in proj-alpha.');
      await put('shared', 'back-log.md');
      expect(await read('backlog.md', 'shared')).toBe('No document at this path in shared that you can read. Did you mean "back-log.md"?');
      expect(await read('quite/other.md')).toBe('No document at this path in proj-alpha that you can read. list(space="proj-alpha") or search shows what is there.');
    });

    it('an unknown space: your spaces, close ones first, a bounded list', async () => {
      expect(await read('x.md', 'recipe')).toBe('No space with this name that you can see (path without space starts with the space). Your spaces: recipes, handoff, proj-alpha, shared.');
      expect(await read('x.md', 'zzz')).toBe('No space with this name that you can see (path without space starts with the space). Your spaces: handoff, proj-alpha, recipes, shared.');
      for (let i = 0; i < 6; i++) await alice.call('admin_space_create', { slug: `team-${i}`, name: 'T' });
      expect(await answer(alice, 'list', { space: 'zzz' })).toMatch(/^No space with this name that you can see \(path without space starts with the space\)\. Your spaces: (\S+, ){7}\S+ and 3 more \(list without arguments shows all\)\.$/);
    });

    it('an id: only that it is not readable', async () => {
      for (const [op, extra] of ADDRESS_OPS) expect(await answer(bot, op, { id: RANDOM_ID, ...extra }), op).toBe('No document with this id that you can read.');
      expect(await answer(bot, 'restore', { id: RANDOM_ID })).toBe('No document with this id that you can read.');
    });

    it('a revision that does not exist: the revisions there are', async () => {
      const id = await put('proj-alpha', 'log.md');
      expect(await answer(bot, 'read', { id, rev: 99 })).toBe('This document has only revision 1; there is no revision 99.');
      await bot.call('edit', { id, old_text: 'log', new_text: 'journal', message: 'e' });
      const text = 'This document has revisions 1-2; there is no revision 99.';
      expect(await answer(bot, 'read', { id, rev: 99 })).toBe(text);
      expect(await answer(bot, 'revert', { id, to_rev: 99, message: 'r' })).toBe(text);
      expect(await answer(bot, 'diff', { id, from: 99 })).toBe(text);
    });

    it('list: close folders, a document, a deleted folder, only messages', async () => {
      const list = (input: Input) => answer(bot, 'list', { space: 'proj-alpha', ...input });
      expect(await list({ path: 'note' })).toBe('No folder at this path in proj-alpha that you can see. list(space="proj-alpha") shows the top level.');
      expect(await list({ path: 'desing' })).toBe('No folder at this path in proj-alpha that you can see. Did you mean "design"?');
      expect(await list({ path: 'backlog.md' })).toBe('`backlog.md` is a document; use read(space="proj-alpha", path="backlog.md").');
      await alice.call('delete', { space: 'proj-alpha', path: 'design/plan.md' });
      expect(await list({ path: 'design' })).toBe('Everything you can read in `design` was deleted; list(space="proj-alpha", path="design", include_deleted=true) shows it.');
      await alice.call('handoff_send', { to: 'alphabot', title: 'Hi', body: 'x' });
      expect(await answer(bot, 'list', { space: 'handoff', path: 'alphabot', include_messages: false })).toContain('holds only messages; use handoff_inbox');
    });

    it('write at a revision of a missing document keeps its code and reason and names the close path', async () => {
      const r = await bot.raw('write', { space: 'proj-alpha', path: 'notes/kitchensink.md', content: 'x', expected_rev: 4, message: 'm' });
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({
        error: {
          code: 'conflict',
          message: 'No document at this path in proj-alpha that you can read. Did you mean "notes/kitchen-sink.md"? To create a document, omit expected_rev.',
          details: { reason: 'not_found_at_rev' },
        },
      });
    });

    it('move and write to a place closed to the caller say so', async () => {
      w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { path: 'board/' });
      const closed = 'The target path is not available to you in proj-alpha; use another one.';
      expect(await answer(bot, 'move', { space: 'proj-alpha', path: 'backlog.md', to_path: 'board/x.md' })).toBe(closed);
      expect(await answer(bot, 'write', { space: 'proj-alpha', path: 'board/x.md', content: 'x', message: 'm' })).toBe(closed);
      expect(await answer(bot, 'move', { space: 'proj-alpha', path: 'backlg.md', to_path: 'board/x.md' })).toContain('Did you mean "backlog.md"?');
    });
  });

  describe('deleted documents', () => {
    const at = (space: string, path: string): Input => ({ space, path });

    it('say when, and the call that restores them works', async () => {
      const id = await put('proj-alpha', 'old/plan.md');
      const when = (await alice.call<{ doc: { updated_at: string } }>('delete', { id })).doc.updated_at;
      const text = `\`old/plan.md\` was deleted at ${when}; read(id="${id}") still shows it, restore(id="${id}") brings it back.`;
      for (const [op, extra] of ADDRESS_OPS) expect(await answer(bot, op, { ...at('proj-alpha', 'old/plan.md'), ...extra }), op).toBe(text);
      for (const op of ['edit', 'move', 'delete']) expect(await answer(bot, op, { id, ...Object.fromEntries(ADDRESS_OPS)[op] }), op).toBe(text);
      expect(await answer(bot, 'restore', { id: 'proj-alpha/old/plan.md' })).toBe(text);
      // A plain agent has no restore: its hint is the revert that does the same.
      h.core.db.prepare('UPDATE principals SET can_admin = 0 WHERE id = ?').run(w.principals.alphabot.id);
      const plain = await answer(bot, 'read', at('proj-alpha', 'old/plan.md'));
      expect(plain).toContain(`, revert(id="${id}", to_rev=1, message="…") brings it back.`);
      await bot.call('revert', { id, to_rev: 1, message: 'back' });
      expect((await bot.call<{ doc: { path: string } }>('read', at('proj-alpha', 'old/plan.md'))).doc.path).toBe('old/plan.md');
    });

    it('no restore call for a reader, or where the write needs review', async () => {
      const id = await put('shared', 'gone.md');
      await alice.call('delete', { id });
      expect(await answer(bot, 'read', at('shared', 'gone.md'))).toMatch(/still shows it\.$/);
      const other = await put('proj-alpha', 'gone.md');
      await alice.call('delete', { id: other });
      await alice.call('admin_space_update', { slug: 'proj-alpha', review_mode: 'all' });
      expect(await answer(bot, 'read', at('proj-alpha', 'gone.md'))).toMatch(/still shows it\.$/);
    });
  });

  describe('something hidden answers like nothing', () => {
    const HIDDEN = 'board/salary-plan.md';
    /** Addresses around the hidden path: exact, folder, typo, extension, case, name in another folder, and without `space`. */
    const PATHS = [HIDDEN, 'board', 'board/salaryplan.md', 'board/salary-plan', 'Board/Salary-Plan.md', 'salary-plan.md', 'boards/salary-plan.md'];

    function probes(space: string): [op: string, input: Input][] {
      const out: [string, Input][] = [];
      for (const path of PATHS) {
        for (const [op, extra] of ADDRESS_OPS) out.push([op, { space, path, ...extra }], [op, { path: `${space}/${path}`, ...extra }]);
        out.push(['write', { space, path, content: 'x', expected_rev: 1, message: 'm' }], ['propose', { space, path, content: 'x', base_rev: 1, message: 'm' }]);
        out.push(['restore', { id: `${space}/${path}` }]);
      }
      for (const path of [undefined, 'board', 'boards', HIDDEN]) out.push(['list', { space, path }], ['list', { space, path, include_messages: false }]);
      return out.filter(([op, i]) => op !== 'list' || i.path !== undefined || space !== 'proj-alpha');
    }

    /** Status, headers of the API and the whole text (with the MCP rendering). */
    const whole = (r: RawResponse) => ({ status: r.status, type: r.headers['content-type'], length: r.headers['content-length'], text: r.text });

    /** The same questions before and after `hide`, from the same caller. */
    async function sameAnswers(c: Client, questions: [string, Input][], hide: () => Promise<string | undefined>): Promise<void> {
      const ask = async () => {
        const out: unknown[] = [];
        for (const [op, input] of questions) {
          const r = await c.raw(op, input);
          expect(r.body.ok, `${op} ${JSON.stringify(input)}`).toBe(false);
          out.push({ op, input, ...whole(r) });
        }
        return out;
      };
      const before = await ask();
      const id = await hide();
      expect(await ask()).toEqual(before);
      if (id === undefined) return;
      for (const [op, extra] of [...ADDRESS_OPS, ['restore', {}] as const]) {
        expect(whole(await c.raw(op, { id, ...extra })), op).toEqual(whole(await c.raw(op, { id: RANDOM_ID, ...extra })));
      }
      // The hidden thing does exist.
      expect((await alice.raw('read', { id })).status).toBe(200);
    }

    it('a document hidden by itself, live and deleted', async () => {
      await put('proj-alpha', 'readme.md');
      await sameAnswers(bot, probes('proj-alpha'), async () => {
        const id = await put('proj-alpha', HIDDEN);
        w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { docId: id });
        return id;
      });
      await sameAnswers(bot, probes('proj-alpha'), async () => {
        const { doc } = await alice.call<{ doc: { id: string } }>('delete', { space: 'proj-alpha', path: HIDDEN });
        return doc.id;
      });
    });

    it('a write that is refused for another reason does not show that a hidden document is there', async () => {
      const at = { space: 'proj-alpha', path: HIDDEN, message: 'm' };
      await alice.call('admin_space_update', { slug: 'proj-alpha', max_doc_bytes: 10, review_mode: 'all' });
      const questions: [string, Input][] = [
        ['write', { ...at, content_base64: 'eA==' }],
        ['write', { ...at, content: 'eleven bytes' }],
        ['propose', { ...at, content: 'eleven bytes' }],
      ];
      expect(await answer(bot, ...questions[0]!, 'forbidden')).toContain('need review');
      expect(await answer(bot, ...questions[1]!, 'too_large')).toBeTruthy();
      await sameAnswers(bot, questions, async () => {
        const { doc } = await alice.call<WriteResult>('write', { ...at, content: 'x', expected_rev: 0 });
        w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { docId: doc!.id });
        return doc!.id;
      });
      // A write that would go through is refused, and the document stays as it was.
      expect(await answer(bot, 'write', { ...at, content: 'mine' })).toBe('The target path is not available to you in proj-alpha; use another one.');
      expect(await answer(bot, 'propose', { ...at, content: 'mine' })).toBe('The target path is not available to you in proj-alpha; use another one.');
      expect((await alice.call<{ doc: { rev: number } }>('read', { space: 'proj-alpha', path: HIDDEN })).doc.rev).toBe(1);
    });

    it('a document hidden by itself in a space the caller only reads', async () => {
      const at = { space: 'shared', path: HIDDEN, content: 'x', message: 'm' };
      const questions: [string, Input][] = [['write', at], ['write', { ...at, expected_rev: 0 }], ['propose', at], ['propose', { ...at, base_rev: 0 }]];
      expect(await answer(bot, 'write', at, 'forbidden')).toContain('Your role on shared/board/salary-plan.md is read');
      await sameAnswers(bot, questions, async () => {
        const id = await put('shared', HIDDEN);
        w.grant('shared', { principal: 'alphabot' }, 'none', { docId: id });
        return id;
      });
    });

    it('a closed folder', async () => {
      await put('proj-alpha', 'readme.md');
      w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { path: 'board/' });
      const questions = probes('proj-alpha');
      for (const to_path of [HIDDEN, 'board/other.md']) questions.push(['move', { space: 'proj-alpha', path: 'readme.md', to_path }]);
      questions.push(['write', { space: 'proj-alpha', path: HIDDEN, content: 'x', message: 'm' }]);
      await sameAnswers(bot, questions, () => put('proj-alpha', HIDDEN));
    });

    it('a document the caller could read before it moved to a closed folder', async () => {
      w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { path: 'board/' });
      await sameAnswers(bot, probes('proj-alpha'), async () => {
        const id = await put('proj-alpha', 'salary/plan.md');
        await alice.call('move', { id, to_path: HIDDEN });
        return id;
      });
    });

    it('the same path in a space, or a folder of it, that the caller cannot see', async () => {
      w.grant('shared', { principal: 'alphabot' }, 'none', { path: 'board/' });
      await sameAnswers(bot, probes('proj-alpha'), async () => {
        await put('proj-beta', HIDDEN);
        return put('shared', HIDDEN);
      });
    });

    it('a space: missing, created, archived', async () => {
      const questions = probes('proj-gamma');
      await sameAnswers(bot, questions, async () => {
        createSpace(h.core, { slug: 'proj-gamma', name: 'Gamma' }, w.principals.alice.id);
        return put('proj-gamma', HIDDEN);
      });
      await sameAnswers(bot, questions, async () => {
        const gamma = h.core.db.prepare("SELECT id FROM spaces WHERE slug = 'proj-gamma'").get() as { id: string };
        setGrant(h.core, { spaceId: gamma.id, scope: 'space', pathPrefix: null, docId: null, role: 'write', subjectType: 'principal', subjectId: w.principals.alphabot.id }, w.principals.alice.id);
        expect((await bot.raw('list', { space: 'proj-gamma' })).status).toBe(200);
        await alice.call('admin_space_archive', { slug: 'proj-gamma' });
        return undefined;
      });
    });

    it('mail of others in a space the caller can write to', async () => {
      const questions: [string, Input][] = [];
      for (const path of ['betabot', 'betabot/salary-plan.md', 'salary-plan.md', 'betabots/salary-plan.md']) {
        for (const [op, extra] of ADDRESS_OPS) questions.push([op, { space: 'handoff', path, ...extra }]);
        questions.push(['write', { space: 'handoff', path, content: 'x', expected_rev: 1, message: 'm' }], ['list', { space: 'handoff', path }]);
      }
      await sameAnswers(bot, questions, async () => {
        const { message } = await alice.call<{ message: { id: string } }>('handoff_send', { to: 'betabot', title: 'Salary plan', body: 'x' });
        // The path of a message carries a date and a suffix: put this one exactly where the caller asks.
        h.core.db.prepare("UPDATE documents SET path = 'betabot/salary-plan.md', path_key = 'betabot/salary-plan.md' WHERE id = ?").run(message.id);
        return message.id;
      });
    });

    it('unreadable paths neither take a suggestion slot nor change the order', async () => {
      for (const f of ['x', 'y', 'z']) await put('proj-alpha', `${f}/salary-plan.md`);
      await sameAnswers(bot, [['read', { space: 'proj-alpha', path: 'salary-plan.md' }]], async () => {
        const ids = [];
        for (const f of ['a', 'b', 'c']) ids.push(await put('proj-alpha', `${f}/salary-plan.md`));
        for (const docId of ids) w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { docId });
        return ids[0];
      });
      expect(await answer(bot, 'read', { space: 'proj-alpha', path: 'salary-plan.md' })).toContain('"x/salary-plan.md" or "y/salary-plan.md" or "z/salary-plan.md"');
    });
  });

  it('a Guest and an external principal get the bare text for everything that is not theirs', async () => {
    const grantAll = (id: string, role: 'guest' | 'write', space: 'handoff' | 'shared') =>
      setGrant(h.core, { spaceId: w.spaces[space].id, scope: 'space', pathPrefix: null, docId: null, role, subjectType: 'principal', subjectId: id }, w.principals.alice.id);
    const guest = createPrincipal(h.core, { name: 'visitor', kind: 'human', trust: 'limited' }, w.principals.alice.id);
    const outsider = createPrincipal(h.core, { name: 'friend-bot', kind: 'agent', trust: 'limited', external: true, ownerId: w.principals.alice.id }, w.principals.alice.id);
    grantAll(guest.id, 'guest', 'handoff');
    grantAll(outsider.id, 'guest', 'handoff');
    grantAll(outsider.id, 'write', 'shared');
    const hidden = await put('shared', 'plans/a.md');
    await alice.call('delete', { id: await put('shared', 'gone.md') });
    for (const p of [guest, outsider]) {
      const c = makeClient(adapter, h, issueToken(h.core, p.id, { label: 'x' }).token);
      const asked: Input[] = [{ id: RANDOM_ID }, { space: 'handoff', path: 'visitor' }, { space: 'nope', path: 'a.md' }, { path: 'shared/plans' }, { path: 'shared/gone.md' }];
      if (p === guest) asked.push({ id: hidden });
      for (const input of asked) expect(await answer(c, 'read', input), `${p.name} ${JSON.stringify(input)}`).toBe('Not found.');
      const { message } = await alice.call<{ message: { id: string } }>('handoff_send', { to: p.name, title: 'Hi', body: 'x' });
      expect(await answer(c, 'read', { id: message.id, rev: 5 })).toBe('This document has only revision 1; there is no revision 5.');
    }
  });
});
