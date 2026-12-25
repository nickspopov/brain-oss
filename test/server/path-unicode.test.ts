// Paths are valid Unicode. SQLite stores a lone surrogate as U+FFFD, so to it `shut\\ud800/` is the folder `shut\\ufffd/`,
// while the rights were judged by the string as sent: a denied folder of that name could be written through the other
// spelling.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WriteResult } from '../helpers/api.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
});
afterEach(async () => {
  await h.close();
});

const LONE = ['\ud800', '\udc00'];

describe('a path with a lone surrogate', () => {
  it('is refused by every operation that takes one, whether or not something is there', async () => {
    const alice = w.client('alice');
    const { doc } = await alice.call<WriteResult>('write', { space: 'proj-alpha', path: 'shut\ufffd/pay.md', content: '# Pay\n', message: 'm' });
    w.grant('proj-alpha', { principal: 'alphabot' }, 'none', { path: 'shut\ufffd/' });
    w.fullSet('alphabot');
    const mine = (await w.client('alphabot').call<WriteResult>('write', { space: 'proj-alpha', path: 'a.md', content: 'a\n', message: 'm' })).doc!;
    for (const x of LONE) {
      const at = (name: string) => ({ space: 'proj-alpha', path: `shut${x}/${name}` });
      const body = { content: 'x\n', message: 'm' };
      const calls: [string, (name: string) => Record<string, unknown>][] = [
        ['write', (n) => ({ ...at(n), ...body })],
        ['write', (n) => ({ ...at(n), ...body, expected_rev: 1 })],
        ['propose', (n) => ({ ...at(n), ...body })],
        ['edit', (n) => ({ ...at(n), edits: [{ old_text: 'Pay', new_text: 'x' }], message: 'm' })],
        ['move', (n) => ({ id: mine.id, to_path: `shut${x}/${n}`, message: 'm' })],
        ['delete', (n) => ({ ...at(n), message: 'm' })],
        ['read', at],
        ['list', (n) => ({ space: 'proj-alpha', path: `shut${x}/${n}` })],
      ];
      for (const [op, input] of calls) {
        const there = await w.client('alphabot').raw(op, input('pay.md'));
        const absent = await w.client('alphabot').raw(op, input('new.md'));
        expect(there.body, op).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
        expect({ status: there.status, body: there.body }, op).toEqual({ status: absent.status, body: absent.body });
      }
      // Nor does a grant take such a prefix: it would be stored as another folder.
      expect((await alice.raw('admin_grant_set', { space: 'proj-alpha', scope: 'path', path_prefix: `shut${x}/`, subject: { type: 'principal', name: 'alphabot' }, role: 'write' })).body).toMatchObject({
        ok: false,
        error: { code: 'invalid_input' },
      });
    }
    expect(await alice.call('read', { id: doc!.id })).toMatchObject({ doc: { rev: 1 }, content: '# Pay\n' });
    expect((await alice.call<{ entries: unknown[] }>('list', { space: 'proj-alpha', path: 'shut\ufffd' })).entries).toHaveLength(1);
  });

  it('valid Unicode stays: pairs, U+FFFD itself, composed and decomposed letters', async () => {
    for (const path of ['notes/\u{1f6a2}.md', 'odd\ufffd/a.md', 'notes/cafe\u0301.md']) {
      const { doc } = await w.client('alphabot').call<WriteResult>('write', { space: 'proj-alpha', path, content: 'x\n', message: 'm' });
      expect(doc!.path).toBe(path.normalize('NFC'));
      expect(await w.client('alphabot').call('read', { space: 'proj-alpha', path })).toMatchObject({ doc: { id: doc!.id } });
    }
  });
});
