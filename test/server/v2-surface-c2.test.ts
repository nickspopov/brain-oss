// Contract 1.14 (step c, part 2): list summary, read section and partial, the shrink warning on write,
// path-less write into the home space's unsorted/, whoami.home_space, audit route/contract/profile.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION } from '../../src/version.js';
import { requestHeaders } from '../../src/adapters/stdio/proxy.js';
import { summaryOf, sectionOf } from '../../src/core/frontmatter.js';
import { slugFromContent } from '../../src/core/homespace.js';
import type { ListResult, ReadResult, WriteResult } from '../helpers/api.js';
import { ApiError, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

type Partial1 = { section?: string; offset?: number; total_bytes: number };
type ReadP = ReadResult & { partial?: Partial1 };
type Entry = { type: string; path: string; summary?: string };

const rendered = (text: string): string => (JSON.parse(text) as { rendered: string }).rendered;

describe('summaryOf and sectionOf', () => {
  it('summary: frontmatter first, else the first non-heading line, capped at 120 with an ellipsis', () => {
    expect(summaryOf({ summary: ' Short  one ' }, () => 'ignored')).toBe('Short one');
    expect(summaryOf({}, () => '---\ntitle: X\n---\n# Title\n\n## Sub\nFirst real line.\nSecond.')).toBe('First real line.');
    const long = 'word '.repeat(60);
    const s = summaryOf({}, () => `# T\n${long}`)!;
    expect(s.length).toBeLessThanOrEqual(120);
    expect(s.endsWith('…')).toBe(true);
    expect(summaryOf({}, () => '# Only a heading\n')).toBeUndefined();
    // An unterminated frontmatter in a bounded prefix gives no line from inside the YAML.
    expect(summaryOf({}, () => '---\ntitle: X\nmore: y')).toBeUndefined();
  });

  it('section: heading to the next heading of the same or higher level; "Heading" matches any level', () => {
    const text = '# Doc\nintro\n## A\na1\n### A.1\ndeep\n## B\nb1\n';
    expect(sectionOf(text, 'x.md', '## A').section?.text).toBe('## A\na1\n### A.1\ndeep');
    expect(sectionOf(text, 'x.md', 'a.1').section?.text).toBe('### A.1\ndeep');
    expect(sectionOf(text, 'x.md', '## B').section?.text).toBe('## B\nb1');
    expect(sectionOf(text, 'x.md', '### B').section).toBeUndefined();
  });

  it('slug: kebab-case ASCII from the title or first line, at most 50 characters', () => {
    expect(slugFromContent('# Déjà vu: Frying Potatoes!\nbody')).toBe('deja-vu-frying-potatoes');
    expect(slugFromContent('---\ntitle: From Frontmatter\n---\ntext')).toBe('from-frontmatter');
    expect(slugFromContent('\n\nplain first line\n')).toBe('plain-first-line');
    expect(slugFromContent('Привет')).toBe('note');
    expect(slugFromContent('a'.repeat(80)).length).toBe(50);
  });
});

for (const adapter of ['rest', 'mcp'] as const) {
  describe(`v2 surface c2 over ${adapter}`, () => {
    let h: Harness;
    let w: World;
    let helper: Client;

    beforeEach(async () => {
      h = await startHarness();
      w = buildWorld(h, adapter);
      helper = w.client('alice-helper');
    });
    afterEach(async () => {
      await h.close();
    });

    const setHome = (name: 'alice-helper' | 'alphabot', slug: string | null) =>
      h.core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?').run(slug === null ? null : w.spaces[slug as 'shared'].id, w.principals[name].id);

    it('list carries summary for text documents', async () => {
      await helper.call('write', { space: 'shared', path: 'a.md', content: '---\nsummary: From frontmatter\n---\n# A\nbody\n', message: 'c' });
      await helper.call('write', { space: 'shared', path: 'b.md', content: '# B\n\nThe first line of B.\nmore\n', message: 'c' });
      await helper.call('write', { space: 'shared', path: 'c.md', content: '# C only\n', message: 'c' });
      const res = await helper.raw<ListResult>('list', { space: 'shared' });
      const entries = (res.body as { ok: true; result: { entries: Entry[] } }).result.entries;
      const by = Object.fromEntries(entries.map((e) => [e.path, e]));
      expect(by['a.md']!.summary).toBe('From frontmatter');
      expect(by['b.md']!.summary).toBe('The first line of B.');
      expect(by['c.md']!.summary).toBeUndefined();
      if (adapter === 'mcp') expect(rendered(res.text)).toContain('b.md rev 1 title "B" summary "The first line of B."');
    });

    it('read section returns that section with partial; unknown section lists the headings; full reads have no partial', async () => {
      const content = '# Doc\nintro\n## Setup\nstep one\n### Detail\nd\n## Usage\nuse it\n';
      await helper.call('write', { space: 'shared', path: 's.md', content, message: 'c' });
      const full = await helper.call<ReadP>('read', { space: 'shared', path: 's.md' });
      expect(full.partial).toBeUndefined();
      const sec = await helper.call<ReadP>('read', { space: 'shared', path: 's.md', section: '## Setup' });
      expect(sec.content).toBe('## Setup\nstep one\n### Detail\nd');
      expect(sec.partial).toEqual({ section: '## Setup', total_bytes: Buffer.byteLength(content) });
      const bare = await helper.call<ReadP>('read', { space: 'shared', path: 's.md', section: 'Usage' });
      expect(bare.content).toBe('## Usage\nuse it');
      const err = await helper.call('read', { space: 'shared', path: 's.md', section: '## Nope' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe('invalid_input');
      expect(JSON.stringify((err as ApiError).details)).toContain('## Setup | ### Detail | ## Usage');
      const sliced = await helper.call<ReadP>('read', { space: 'shared', path: 's.md', offset: 5 });
      expect(sliced.partial).toEqual({ offset: 5, total_bytes: Buffer.byteLength(content) });
      const cut = await helper.call<ReadP>('read', { space: 'shared', path: 's.md', max_bytes: 4 });
      expect(cut.partial).toEqual({ offset: 0, total_bytes: Buffer.byteLength(content) });
    });

    it('a write that halves a document after a partial read succeeds with a revert warning', async () => {
      const big = `# Big\n${'line of text\n'.repeat(50)}## Tail\nend\n`;
      const w1 = await helper.call<WriteResult>('write', { space: 'shared', path: 'big.md', content: big, message: 'c' });
      await helper.call('read', { space: 'shared', path: 'big.md', section: '## Tail' });
      const res = await helper.raw<WriteResult>('write', { space: 'shared', path: 'big.md', content: '## Tail\nend\n', expected_rev: w1.doc!.rev, message: 'shrink' });
      expect(res.body.ok).toBe(true);
      const out = (res.body as { ok: true; result: WriteResult & { warnings?: string[] } }).result;
      expect(out.doc!.rev).toBe(2);
      const expected = `this write shrank shared/big.md from ${Buffer.byteLength(big)} to 12 bytes after a partial read; if that was not intended: revert(space="shared", path="big.md", to_rev=1, message="undo shrink").`;
      expect(out.warnings).toEqual([expected]);
      if (adapter === 'mcp') expect(rendered(res.text)).toContain(`\nWarning: ${expected}`);
      // After a full read, the same kind of shrink gives no warning.
      await helper.call('read', { space: 'shared', path: 'big.md' });
      await helper.call('write', { space: 'shared', path: 'big.md', content: big, expected_rev: 2, message: 'grow' });
      await helper.call('read', { space: 'shared', path: 'big.md' });
      const quiet = await helper.call<WriteResult & { warnings?: string[] }>('write', { space: 'shared', path: 'big.md', content: 'x\n', expected_rev: 3, message: 'shrink' });
      expect(quiet.warnings).toBeUndefined();
      // The warned revert input is valid.
      await helper.call('revert', { space: 'shared', path: 'big.md', to_rev: 1, message: 'undo shrink' });
    });

    it('path-less write files into the home space unsorted/, dedupes, and never falls back', async () => {
      const now = new Date(h.core.now()).toISOString().slice(0, 10);
      // No home space and no space: invalid_input naming the writable spaces.
      const err = await helper.call('write', { content: '# Remember this\n', message: 'note' }).catch((e: unknown) => e);
      expect((err as ApiError).code).toBe('invalid_input');
      expect(JSON.stringify((err as ApiError).details)).toContain('no home space, so a write without path needs `space`. Use the space the note is about; you can write to: handoff, shared');
      let who = await helper.call<{ home_space?: string | null }>('whoami');
      expect(who.home_space).toBeNull();
      setHome('alice-helper', 'shared');
      who = await helper.call<{ home_space?: string | null }>('whoami');
      expect(who.home_space).toBe('shared');
      const a = await helper.call<WriteResult>('write', { content: '# Remember this!\nbody\n', message: 'note' });
      expect(a.doc!.space).toBe('shared');
      expect(a.doc!.path).toBe(`unsorted/${now}-remember-this.md`);
      const b = await helper.call<WriteResult>('write', { content: 'Remember this\n', message: 'note' });
      expect(b.doc!.path).toBe(`unsorted/${now}-remember-this-2.md`);
      // Explicit space wins over the home space.
      const c = await helper.call<WriteResult>('write', { space: 'handoff', content: 'Hand note\n', message: 'note' });
      expect(c.doc!.space).toBe('handoff');
      expect(c.doc!.path).toBe(`unsorted/${now}-hand-note.md`);
      // path without space is still an error.
      const e2 = await helper.call('write', { path: 'x.md', content: 'x\n', message: 'm' }).catch((e: unknown) => e);
      expect((e2 as ApiError).code).toBe('invalid_input');
    });

    it('every audit row records route, contract and profile in detail, keeping its own keys', async () => {
      h.core.db.prepare("UPDATE tokens SET tool_profile = 'lean' WHERE id = ?").run(w.tokenIds['alice-helper']);
      await helper.call('write', { space: 'shared', path: 'q.md', content: '# Q\nplanning\n', message: 'c' });
      await helper.call('search', { query: 'planning' });
      await helper.raw('read', { space: 'shared', path: 'nothing.md' });
      const rows = h.core.db
        .prepare('SELECT op, outcome, detail FROM audit WHERE principal_id = ? ORDER BY id')
        .all(w.principals['alice-helper'].id) as { op: string; outcome: string; detail: string | null }[];
      expect(rows.length).toBeGreaterThanOrEqual(3);
      const route = adapter === 'mcp' ? 'mcp-http' : 'rest';
      for (const r of rows) expect(JSON.parse(r.detail!)).toMatchObject({ route, contract: CONTRACT_VERSION, profile: 'lean' });
      const search = rows.find((r) => r.op === 'search')!;
      expect(JSON.parse(search.detail!)).toHaveProperty('query', 'planning');
    });
  });
}

describe('audit route of the stdio proxy and the UI', () => {
  let h: Harness;
  let w: World;
  beforeEach(async () => {
    h = await startHarness();
    w = buildWorld(h);
  });
  afterEach(async () => {
    await h.close();
  });

  it('the proxy marks its requests mcp-stdio; the server records it', async () => {
    expect(requestHeaders('brn_x', { 'x-brain-route': 'other' })['x-brain-route']).toBe('mcp-stdio');
    const res = await fetch(`${h.url}/mcp/v1`, {
      method: 'POST',
      headers: { ...requestHeaders(w.tokens.alphabot), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
    });
    expect(res.status).toBe(200);
    await res.text();
    const row = h.core.db.prepare("SELECT detail FROM audit WHERE op = 'whoami' ORDER BY id DESC LIMIT 1").get() as { detail: string };
    expect(JSON.parse(row.detail)).toEqual({ route: 'mcp-stdio', contract: CONTRACT_VERSION, profile: 'full' });
  });

  it('rows written outside the op pipeline (login) carry the route from via and the contract', async () => {
    const { login } = await import('../../src/core/sessions.js');
    login(h.core, 'alice', 'wrong-password', { ip: null, userAgent: null });
    const row = h.core.db.prepare("SELECT detail FROM audit WHERE op = 'auth_login' ORDER BY id DESC LIMIT 1").get() as { detail: string };
    expect(JSON.parse(row.detail)).toEqual({ route: 'ui', contract: CONTRACT_VERSION });
  });
});
