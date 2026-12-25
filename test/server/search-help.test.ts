// Search results say how well they match: partial matches are marked, mail comes after documents of its class, an empty
// result names the spaces searched and one next step — all of it computed over what the caller can read.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contextFor } from '../../src/core/guard.js';
import { sealCursor } from '../../src/core/cursor.js';
import { toAuthenticated } from '../../src/core/tokens.js';
import type { SearchResult, WriteResult } from '../helpers/api.js';
import type { Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
let helper: Client;

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
  helper = w.client('alice-helper');
});
afterEach(async () => {
  await h.close();
});

const write = (path: string, content: string, space = 'shared', who: Client = helper) => who.call<WriteResult>('write', { space, path, content, message: 'seed' });
const search = (input: Record<string, unknown>, who: Client = helper) => who.call<SearchResult>('search', input);
const send = async (to: string, title: string, body: string, who: Client = helper) =>
  (await who.call<{ message: { id: string; path: string; thread_id: string } }>('handoff_send', { to, title, body })).message;
const text = async (input: Record<string, unknown>, name: 'alice-helper' | 'alphabot' = 'alice-helper') =>
  (JSON.parse((await w.client(name, 'mcp').raw('search', input)).text) as { rendered: string }).rendered;

describe('partial matches', () => {
  it('match and missing_words per result; the text marks them, with a header when nothing has all the words', async () => {
    await write('deploy.md', '# Deploy\n\nHow to deploy the ferry.\n');
    await write('curfew.md', '# Window\n\nThe deploy curfew starts at 22:00.\n');
    const r = await search({ query: 'deploy curfew' });
    expect(r.results.map((x) => [x.doc.path, x.match, x.missing_words])).toEqual([
      ['curfew.md', 'all', undefined],
      ['deploy.md', 'partial', ['curfew']],
    ]);
    const mixed = await text({ query: 'deploy curfew' });
    expect(mixed).not.toContain('None of these results');
    expect(mixed.split('Only some of the words matched (missing: curfew).')).toHaveLength(2);
    expect(mixed.indexOf('Only some of the words')).toBeGreaterThan(mixed.indexOf('2. shared/deploy.md'));

    const none = await search({ query: 'deploy "harbour pilot" zeppelin?' });
    expect(none.results.map((x) => x.match)).toEqual(['partial', 'partial']);
    expect(none.results[0]!.missing_words).toEqual(['harbour pilot', 'zeppelin']);
    expect(await text({ query: 'deploy zeppelin' })).toContain('None of these results has all the words.');
    // One word: nothing can be missing.
    expect((await search({ query: 'curfew' })).results.map((x) => x.match)).toEqual(['all']);
  });
});

describe('mail and documents', () => {
  it('mail ranks after documents of its class; mail with all words still beats a document with some', async () => {
    await write('some.md', '# Ferry ferry ferry\n\nferry\n');
    const strong = await send('alphabot', 'Ferry timetable', 'ferry timetable ferry timetable');
    const weak = await send('alphabot', 'Ferry', 'ferry ferry ferry ferry');
    await write('notes/all.md', `# Notes\n\n${'filler '.repeat(200)} ferry ${'filler '.repeat(50)} timetable\n`);
    const r = await search({ query: 'ferry timetable' });
    expect(r.results.map((x) => [x.doc.path, x.match])).toEqual([
      ['notes/all.md', 'all'],
      [strong.path, 'all'],
      ['some.md', 'partial'],
      [weak.path, 'partial'],
    ]);
    expect(r.results.map((x) => x.thread_id)).toEqual([undefined, strong.thread_id, undefined, weak.thread_id]);
  });

  it('pages follow that order without gaps or repeats; a cursor of the former order is refused', async () => {
    for (let i = 0; i < 6; i++) {
      await write(`d/${i}.md`, `tango ${'tango '.repeat(i)}\n`);
      await send('alphabot', `Tango ${i}`, `${'tango '.repeat(i + 1)}`);
    }
    const whole = (await search({ query: 'tango', limit: 50 })).results.map((x) => x.doc.id);
    expect(whole).toHaveLength(12);
    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await search({ query: 'tango', limit: 5, ...(cursor ? { cursor } : {}) });
      paged.push(...r.results.map((x) => x.doc.id));
      cursor = r.next_cursor;
    } while (cursor);
    expect(paged).toEqual(whole);
    const ctx = contextFor(h.core, toAuthenticated(w.principals['alice-helper']));
    const old = sealCursor(ctx, 'search', 5, { q: 'tango', s: null, p: null, t: null, l: 5 });
    await expect(search({ query: 'tango', limit: 5, cursor: old })).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('thread_id: a reply carries the thread of its root, as read gives it; a non-party never sees it', async () => {
    const root = await send('alphabot', 'Zeppelin', 'zeppelin question');
    const reply = (
      await w.client('alphabot').call<{ message: { id: string } }>('handoff_send', { to: 'alice-helper', title: 'Re: Zeppelin', body: 'zeppelin answer', reply_to: root.id })
    ).message;
    const hits = (await search({ query: 'zeppelin' })).results;
    expect(hits.map((x) => x.doc.id).sort()).toEqual([root.id, reply.id].sort());
    for (const x of hits) {
      const read = await helper.call<{ handoff: { thread_id: string } }>('read', { id: x.doc.id });
      expect(x.thread_id).toBe(root.id);
      expect(read.handoff.thread_id).toBe(x.thread_id);
    }
    const other = await w.client('betabot').raw('search', { query: 'zeppelin' });
    expect(other.text).not.toContain(root.id);
    expect((other.body as { result: SearchResult }).result.results).toEqual([]);
    // The root is gone for the reader: the reply still says what read says, nothing more.
    await helper.call('delete', { id: root.id });
    const [left] = (await search({ query: 'zeppelin' })).results;
    expect(left!.doc.id).toBe(reply.id);
    expect(left!.thread_id).toBe((await helper.call<{ handoff: { thread_id: string } }>('read', { id: reply.id })).handoff.thread_id);
    // The palette carries the same field on mail only.
    await write('zeppelin.md', '# Zeppelin\n');
    await send('alice', 'Zeppelin for Alice', 'zeppelin');
    const docs = (await w.client('alice').call<{ docs: { path: string; thread_id?: string }[] }>('jump', { query: 'zeppelin', limit: 10 })).docs;
    expect(docs.find((d) => d.path === 'zeppelin.md')).not.toHaveProperty('thread_id');
    expect(docs.filter((d) => d.path.startsWith('alice/')).every((d) => typeof d.thread_id === 'string')).toBe(true);
    expect(docs.some((d) => d.path.startsWith('alice/'))).toBe(true);
  });
});

describe('nothing found', () => {
  it('names the spaces searched and one step: other words, the filter to drop, the quotes to drop', async () => {
    await write('team/x.md', '---\ntags: [ops]\n---\nharbour and pilot\n');
    const none = await search({ query: 'zeppelin airship' });
    expect(none).toEqual({
      results: [],
      searched_spaces: ['handoff', 'recipes', 'shared'],
      suggestion: 'Try other words (a synonym, or the other language), or browse with list(space="handoff").',
    });
    expect(await text({ query: 'zeppelin' })).toContain('No results. Searched: handoff, recipes, shared. Try other words');
    const hint = async (input: Record<string, unknown>) => (await search(input)).suggestion;
    expect(await hint({ query: 'harbour', tags: ['night'] })).toBe('There are matches without tags: drop that filter.');
    expect(await hint({ query: 'harbour', path_prefix: 'other/' })).toBe('There are matches without path_prefix: drop that filter.');
    expect(await search({ query: 'harbour', spaces: ['recipes'] })).toEqual({
      results: [],
      searched_spaces: ['recipes'],
      suggestion: 'There are matches without spaces: drop that filter.',
    });
    expect(await hint({ query: 'harbour', spaces: ['recipes'], tags: ['night'] })).toBe('There are matches without tags and spaces: drop these filters.');
    expect(await hint({ query: '"harbour pilot"' })).toBe('The exact phrase does not occur, but words of it do: search them without quotes or punctuation.');
    expect(await hint({ query: '!!' })).toMatch(/^The query has no searchable word/);
    // A result has no such fields, and neither has the empty rest of a paged list.
    expect(Object.keys(await search({ query: 'harbour' }))).toEqual(['results']);
  });

  it('a hidden space, folder, document or message that matches changes nothing', async () => {
    await write('open.md', '# Open\n\nnothing here\n');
    await write('private/seed.md', '# Seed\n');
    w.grant('shared', { principal: 'alphabot' }, 'none', { path: 'private/' });
    const probes = [
      { query: 'zeppelin' },
      { query: 'zeppelin', spaces: ['proj-beta'] },
      { query: 'zeppelin', spaces: ['shared'] },
      { query: 'zeppelin', spaces: ['shared', 'proj-beta'], tags: ['ops'] },
      { query: 'zeppelin', spaces: ['shared'], path_prefix: 'public/' },
      { query: '"zeppelin harbour"' },
    ];
    const ask = () => Promise.all(probes.map(async (q) => [(await w.client('alphabot').raw('search', q)).text, await text(q, 'alphabot')]));
    await ask(); // The first MCP results carry the orientation.
    const before = await ask();
    await write('z.md', '---\ntags: [ops]\n---\nzeppelin over the harbour, zeppelin harbour\n', 'proj-beta', w.client('betabot'));
    await write('private/z.md', '---\ntags: [ops]\n---\nzeppelin over the harbour, zeppelin harbour\n');
    await send('alice-assistant', 'Zeppelin harbour', 'zeppelin');
    expect(await ask()).toEqual(before);
    expect(JSON.stringify(before)).not.toContain('proj-beta');
    // A hidden space answers exactly like an unknown one.
    const unknown = await w.client('alphabot').raw('search', { query: 'zeppelin', spaces: ['no-such-space'] });
    expect(before[1]![0]).toBe(unknown.text);
    expect((unknown.body as { result: SearchResult }).result).toEqual({
      results: [],
      searched_spaces: [],
      suggestion: 'None of the spaces you named is one you can read: drop spaces to search all of yours.',
    });
    expect((await search({ query: 'zeppelin' })).results.length).toBeGreaterThan(0);
  });
});
