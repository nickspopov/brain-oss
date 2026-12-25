// Input aliases end to end: the alias call and the canonical call are one call, over REST and MCP.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReadResult, WriteResult } from '../helpers/api.js';
import { ADAPTERS, ApiError, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const ADDRESS = { space: 'proj-alpha', path: 'notes/a.md' };
const SPELLINGS = [{ path: 'proj-alpha/notes/a.md' }, { id: 'proj-alpha/notes/a.md' }, { space: 'proj-alpha', id: 'notes/a.md' }];

describe.each(ADAPTERS)('aliases via %s', (adapter) => {
  let h: Harness;
  let w: World;
  let bot: Client;

  beforeEach(async () => {
    h = await startHarness();
    w = buildWorld(h, adapter);
    w.fullSet('alphabot');
    bot = w.client('alphabot');
    await bot.call('start_here', {});
    await bot.call('write', { ...ADDRESS, content: 'one two\n', expected_rev: 0, message: 'seed' });
  });
  afterEach(() => h.close());

  async function problem(op: string, input: unknown): Promise<string> {
    const e = await bot.call(op, input).then(
      () => undefined,
      (x: unknown) => x,
    );
    if (!(e instanceof ApiError)) throw new Error(`${op}: expected an error`);
    return e.message;
  }

  it('read and history answer the same for every spelling of the address', async () => {
    for (const op of ['history', 'diff'] as const) {
      const extra = op === 'diff' ? { from: 1 } : {};
      const canonical = await bot.call(op, { ...ADDRESS, ...extra });
      for (const s of SPELLINGS) expect(await bot.call(op, { ...s, ...extra }), `${op} ${JSON.stringify(s)}`).toEqual(canonical);
    }
    for (const s of SPELLINGS) expect((await bot.call<ReadResult>('read', s)).doc).toMatchObject(ADDRESS);
  });

  it('write, edit, move, delete and revert take the address without space', async () => {
    const path = 'proj-alpha/notes/a.md';
    expect((await bot.call<WriteResult>('write', { path, content: 'one two three\n', expected_rev: 1, message: 'm' })).doc).toMatchObject({ ...ADDRESS, rev: 2 });
    expect((await bot.call<WriteResult>('edit', { path, old_text: 'three', new_text: '3', message: 'm' })).doc?.rev).toBe(3);
    expect((await bot.call<ReadResult>('read', ADDRESS)).content).toBe('one two 3\n');
    expect((await bot.call<WriteResult>('revert', { path, to_rev: 1, message: 'm' })).doc?.rev).toBe(4);
    expect((await bot.call<WriteResult>('move', { path, to_path: 'notes/b.md' })).doc?.path).toBe('notes/b.md');
    expect((await bot.call<WriteResult>('delete', { path: 'proj-alpha/notes/b.md' })).doc?.path).toBe('notes/b.md');
  });

  it('list: prefix, and the space in front of path', async () => {
    const root = await bot.call('list', { space: 'proj-alpha' });
    const notes = await bot.call('list', { space: 'proj-alpha', path: 'notes' });
    for (const i of [{ path: 'proj-alpha' }, { prefix: 'proj-alpha/' }]) expect(await bot.call('list', i)).toEqual(root);
    for (const i of [{ space: 'proj-alpha', prefix: 'notes' }, { path: 'proj-alpha/notes' }, { prefix: 'proj-alpha/notes/' }]) expect(await bot.call('list', i)).toEqual(notes);
  });

  it('an explicit space wins; a first segment that is no visible space answers like that space', async () => {
    await bot.call('write', { space: 'proj-alpha', path: 'shared/a.md', content: 'x', message: 'm' });
    expect((await bot.call<ReadResult>('read', { space: 'proj-alpha', path: 'shared/a.md' })).doc.space).toBe('proj-alpha');
    for (const slug of ['proj-beta', 'nope']) {
      expect((await bot.raw('read', { path: `${slug}/a.md` })).text).toBe((await bot.raw('read', { space: slug, path: 'a.md' })).text);
    }
  });

  it('a request_id sent with an alias and again with the canonical fields is one write', async () => {
    const meta = { message: 'm', request_id: 'req-alias-1' };
    const first = await bot.call<WriteResult>('edit', { path: 'proj-alpha/notes/a.md', old_text: 'one', new_text: '1', ...meta });
    const again = await bot.call<WriteResult>('edit', { ...ADDRESS, edits: [{ old_text: 'one', new_text: '1' }], ...meta });
    expect(again).toEqual(first);
    expect((await bot.call<ReadResult>('read', ADDRESS)).doc.rev).toBe(2);
    expect(await problem('edit', { ...ADDRESS, old_text: 'one', new_text: 'other', ...meta })).toContain('idempotency_mismatch');
  });

  it('contradictions and unknown fields are refused by name, and audited by name', async () => {
    expect(await problem('list', { space: 'proj-alpha', path: 'notes', prefix: 'other' })).toContain('prefix: contradicts path');
    expect((await bot.raw('list', { space: 'proj-alpha', path: 'notes', prefix: 'notes' })).status).toBe(200);
    expect(await problem('edit', { ...ADDRESS, edits: [{ old_text: 'one', new_text: '1' }], old_text: 'one', new_text: '1', message: 'm' })).toContain(
      'pass either edits, or old_text and new_text for one edit, not both',
    );
    const row = h.core.db.prepare("SELECT outcome, detail FROM audit WHERE op = 'edit' ORDER BY rowid DESC LIMIT 1").get() as { outcome: string; detail: string };
    expect(row.outcome).toBe('invalid_input');
    expect(JSON.parse(row.detail)).toMatchObject({ fields: ['edits'] });
    expect(await problem('read', { ...ADDRESS, prefix: 'notes' })).toContain('prefix: unknown field');
    expect(await problem('write', { id: '01JZZZZZZZZZZZZZZZZZZZZZZZ', content: 'x', message: 'm' })).toContain('id: unknown field');
    expect(await problem('read', { ...ADDRESS, id: '01JZZZZZZZZZZZZZZZZZZZZZZZ' })).toContain('Pass either id, or space and path, not both');
  });
});
