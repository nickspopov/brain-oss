// Library (W8, spec §2.1, §4, §7): the space list with its groups (Pinned, Agent homes, Archived), the open space
// (head, stats, Changed lately, Unsorted, tree). Two tests moved here from app.test.tsx (W8-NOTES.md, Test moves).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';

const AUTHOR = { name: 'alice-helper', kind: 'agent', trust: 'trusted' } as const;
const doc = (over: Record<string, unknown> = {}) => ({
  id: '01DOC',
  space: 'handoff',
  path: 'notes/ready.md',
  kind: 'text',
  mime: 'text/markdown',
  title: 'Ready for handover',
  rev: 2,
  content_hash: 'h',
  size: 120,
  updated_at: '2026-11-14T00:00:00.000Z',
  author: AUTHOR,
  trust_floor: 'limited',
  deleted: false,
  ...over,
});
const SPACES = [
  { slug: 'handoff', name: 'Handoff', description: 'Task handover', role: 'write', review_mode: 'off', executable: false, ttl_days: 14, protected_paths: [] },
  { slug: 'recipes', name: 'Recipes', description: '', role: 'read', review_mode: 'all', executable: true, protected_paths: ['bin/'] },
];

type Handler = (input: Record<string, unknown>) => unknown;

function fakeServer(opts: { ops?: Record<string, Handler>; admin?: boolean } = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  const admin = opts.admin ?? true;
  const ops: Record<string, Handler> = {
    spaces: () => ({ spaces: SPACES }),
    list: (i) =>
      i.path === 'notes'
        ? { entries: [{ type: 'doc', ...doc() }] }
        : i.depth === 5
          ? { entries: [{ type: 'doc', ...doc() }, { type: 'doc', ...doc({ id: '01F', path: 'scan.pdf', kind: 'file', mime: 'application/pdf', title: 'Another scan', updated_at: '2026-11-20T00:00:00.000Z' }) }] }
          : { entries: [{ type: 'folder', path: 'notes', children: 1 }, { type: 'doc', ...doc({ id: '01F', path: 'scan.pdf', kind: 'file', mime: 'application/pdf', title: 'scan.pdf' }) }] },
    ...opts.ops,
  };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === '/api/v1/auth/session')
      return ok({ principal: admin ? { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true } : { name: 'carol', kind: 'human', trust: 'trusted', role: 'member', admin: false } });
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    const h = ops[op];
    if (!h) return fail(404, 'not_found');
    try {
      return ok(h(input));
    } catch (e) {
      return fail(e instanceof Error && e.message === 'invalid_input' ? 400 : 404, (e as Error).message);
    }
  });
  setFetch(f as unknown as typeof fetch);
  return { calls, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input) };
}

function Where() {
  const l = useLocation();
  return <span data-testid="location">{l.pathname + l.search}</span>;
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <App />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => cleanup());

describe('library: space list', () => {
  // Moved from app.test.tsx “archived spaces (seen by a superadmin) are hidden in Library and in the sidebar behind
  // “Show archived””: the checkbox became the Archived group (spec §2.1 /library/archived, §4 GroupRow).
  it('archived spaces (seen by a superadmin) are hidden in Library and in the sidebar, behind the collapsed Archived group', async () => {
    fakeServer({ ops: { spaces: () => ({ spaces: [...SPACES, { ...SPACES[1], slug: 'old-wiki', name: 'Old wiki', archived: true }] }) } });
    renderAt('/library');
    const main = within(await screen.findByRole('main'));
    await main.findByText('Task handover');
    const nav = within(screen.getByRole('complementary', { name: 'Navigation' }));
    expect(nav.getByRole('link', { name: 'Recipes' })).toBeTruthy();
    expect(nav.queryByRole('link', { name: 'Old wiki' })).toBeNull();
    expect(main.queryByText('Old wiki')).toBeNull();
    const group = main.getByRole('button', { name: /^Archived\s*1/ });
    expect(group.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(group);
    expect(await main.findByText('Old wiki')).toBeTruthy();
    expect(main.getByText('archived')).toBeTruthy();
    expect(group.getAttribute('aria-expanded')).toBe('true');
    // The group's state is the address: /library/archived.
    expect(screen.getByTestId('location').textContent).toBe('/library/archived');
    cleanup();
    fakeServer({ ops: { spaces: () => ({ spaces: [...SPACES, { ...SPACES[1], slug: 'old-wiki', name: 'Old wiki', archived: true }] }) } });
    renderAt('/library/archived');
    expect(await within(await screen.findByRole('main')).findByText('Old wiki')).toBeTruthy();
  });

  // The fleet's Shared row showed “Review: custom …” and no description: on one ellipsized line the second tag (an
  // atomic inline box) took the ellipsis and the description after it was cut off. The meta line is now a flex row:
  // the tags shrink and ellipsize one by one, the description is its own one-line box with at least 40% of the line.
  it('a row with several rule tags still shows its description in its own box beside the tags', async () => {
    const shared = { slug: 'shared', name: 'Shared', description: 'Conventions, recipes and the glossary every agent reads.', role: 'admin', review_mode: 'limited', executable: true, protected_paths: ['AGENTS.md'] };
    fakeServer({ ops: { spaces: () => ({ spaces: [...SPACES, shared] }) } });
    renderAt('/library');
    const list = within(await screen.findByRole('list', { name: 'Spaces' }));
    const row = within(await list.findByRole('link', { name: /^Shared/ }));
    const desc = row.getByText('Conventions, recipes and the glossary every agent reads.');
    const custom = row.getByText('Review: custom');
    const paths = row.getByText('protected paths: AGENTS.md');
    // Tags and description are siblings in one meta line, tags first; the description is not inside a tag.
    const line = desc.parentElement!;
    expect(line.className).toBe('lib-ds');
    expect([...line.children]).toEqual([custom, paths, desc]);
    expect(desc.className).toBe('t1');
    // A row without a description has no empty description box.
    const recipes = (await list.findByRole('link', { name: /^Recipes/ })).querySelector('.lib-ds')!;
    expect([...recipes.children].map((c) => c.className)).toEqual(['tag warn', 'tag']);
    // The CSS that keeps the description in sight: shrinking, ellipsizing tags and a description with a minimum share.
    const css = readFileSync(path.resolve(import.meta.dirname, '../src/pages/library/library.css'), 'utf8');
    expect(css).toMatch(/\.lib-ds\{display:flex;/);
    expect(css).toMatch(/\.lib-ds>\.tag\{[^}]*flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis/);
    expect(css).toMatch(/\.lib-ds>\.t1\{flex:1 0 40%\}/);
    // Later tags shrink first, so the first one (Review: custom) stays readable.
    expect(css).toMatch(/\.lib-ds>\.tag\+\.tag\{flex-shrink:50;/);
  });

  it('“Spaces” is the page heading at /library; nothing is open until a space is pinned', async () => {
    const s = fakeServer();
    renderAt('/library');
    expect(await screen.findByRole('heading', { level: 1, name: 'Spaces' })).toBeTruthy();
    expect(screen.getByText('Pick a space on the left to see what is in it.')).toBeTruthy();
    // No pins without `space_pin` (contract 1.21, learnt from whoami): no Pinned section, the list is “Spaces · 2”.
    // The check never calls `space_pin` itself (a write op; the 0.5.0 probe fired it on every load).
    await waitFor(() => expect(s.of('whoami')).toHaveLength(1));
    expect(s.of('space_pin')).toEqual([]);
    expect(screen.queryByText('Pinned')).toBeNull();
    expect(within(screen.getByRole('list', { name: 'Spaces' })).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/s/handoff', '/s/recipes']);
  });

  it('with `space_pin`: Pinned first in pin order, the first pinned space open at /library; Pin/Unpin in the head', async () => {
    const pinned = [
      { ...SPACES[0], pinned: true, pin_order: 2 },
      { ...SPACES[1], pinned: true, pin_order: 1 },
      { slug: 'misc', name: 'Misc', description: 'Odds and ends', role: 'write', review_mode: 'off', executable: false, protected_paths: [] },
    ];
    const s = fakeServer({
      ops: {
        spaces: () => ({ spaces: pinned }),
        whoami: () => ({ contract_version: '1.21', server_version: 'x', principal: { id: 'A', name: 'alice', kind: 'human', trust: 'admin' }, spaces: [] }),
        space_pin: (i) => {
          if (!('space' in i)) throw new Error('invalid_input');
          return { space: i.space, pinned: i.pinned };
        },
      },
    });
    renderAt('/library');
    const list = within(await screen.findByRole('list', { name: 'Pinned' }));
    expect(list.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/s/recipes', '/s/handoff']);
    expect(within(screen.getByRole('list', { name: 'Other spaces' })).getByRole('link', { name: /Misc/ })).toBeTruthy();
    // The first pinned space is open.
    expect(await screen.findByRole('heading', { level: 1, name: 'Recipes' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }));
    await waitFor(() => expect(s.of('space_pin').at(-1)).toEqual({ space: 'recipes', pinned: false }));
  });

  it('agent homes (admins: admin_principal_list home_space) form one collapsed group with notes to sort; /library/homes opens it', async () => {
    const spaces = [...SPACES, { slug: 'agent-coder', name: 'agent-coder', description: 'Coder drafts', role: 'admin', review_mode: 'off', executable: false, protected_paths: [] }];
    const principals = [
      { id: 'P1', name: 'coder', display_name: 'Coder', kind: 'agent', home_space: 'agent-coder' },
      { id: 'P2', name: 'alice', display_name: 'Alice', kind: 'human', home_space: null },
    ];
    const unsorted = {
      items: [
        { space: 'agent-coder', path: 'unsorted/old-idea.md', id: 'U1', title: 'Old idea', summary: null, author: 'coder', last_author: 'coder', created_at: '2026-11-01T00:00:00.000Z', age_days: 21 },
        { space: 'agent-coder', path: 'unsorted/new-idea.md', id: 'U2', title: 'New idea', summary: null, author: 'coder', last_author: 'coder', created_at: '2026-12-01T00:00:00.000Z', age_days: 2 },
      ],
      spaces: [{ space: 'agent-coder', count: 2, oldest: { path: 'unsorted/old-idea.md', id: 'U1', created_at: '2026-11-01T00:00:00.000Z', age_days: 21 } }],
      totals: { items: 2, older_than_14d: 1 },
    };
    const s = fakeServer({ ops: { spaces: () => ({ spaces }), admin_principal_list: () => ({ principals }), curation_unsorted_list: () => unsorted, move: (i) => ({ doc: doc({ path: i.to_path }) }) } });
    renderAt('/library');
    const main = within(await screen.findByRole('main'));
    const group = await main.findByRole('button', { name: /^Agent homes\s*1/ });
    expect(group.getAttribute('aria-expanded')).toBe('false');
    // The home is not an ordinary space in the list.
    expect(within(main.getByRole('list', { name: 'Spaces' })).queryByRole('link', { name: /agent-coder|Coder/ })).toBeNull();
    expect(await within(group).findByText('2 notes to sort')).toBeTruthy();
    fireEvent.click(group);
    expect(screen.getByTestId('location').textContent).toBe('/library/homes');
    const homes = within(main.getByRole('list', { name: 'Agent homes' }));
    const row = homes.getByRole('link', { name: /^Coder/ });
    expect(row.getAttribute('href')).toBe('/s/agent-coder');
    expect(within(row).getByText('2 notes to sort · oldest 21 d')).toBeTruthy();
    // The home opens as “Coder’s home”, belonging to Coder, with its unsorted notes and Move….
    fireEvent.click(row);
    expect(await screen.findByRole('heading', { level: 1, name: 'Coder’s home' })).toBeTruthy();
    expect(within(screen.getByRole('main')).getByRole('link', { name: 'Coder' }).getAttribute('href')).toBe('/people/coder');
    const unsortedSection = within(screen.getByRole('region', { name: /^Unsorted/ }));
    fireEvent.click(unsortedSection.getByRole('button', { name: 'Move… Old idea' }));
    const form = within(screen.getByRole('form', { name: 'Move “Old idea” to' }));
    fireEvent.change(form.getByLabelText('New path'), { target: { value: 'ideas/old-idea.md' } });
    fireEvent.click(form.getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(s.of('move')[0]).toMatchObject({ space: 'agent-coder', path: 'unsorted/old-idea.md', to_path: 'ideas/old-idea.md' }));
    expect(await screen.findByText('Moved to ideas/old-idea.md.')).toBeTruthy();
  });

  it('without the admin capability no home is named: no principal list call, no group', async () => {
    const spaces = [...SPACES, { slug: 'agent-coder', name: 'agent-coder', description: 'Coder drafts', role: 'read', review_mode: 'off', executable: false, protected_paths: [] }];
    const s = fakeServer({ admin: false, ops: { spaces: () => ({ spaces }) } });
    renderAt('/library');
    const main = within(await screen.findByRole('main'));
    expect(await main.findByRole('link', { name: /^agent-coder/ })).toBeTruthy();
    expect(main.queryByRole('button', { name: /^Agent homes/ })).toBeNull();
    expect(s.of('admin_principal_list')).toEqual([]);
  });

  it('the filter narrows the list; no match says so', async () => {
    fakeServer();
    renderAt('/library');
    const box = await screen.findByRole('searchbox', { name: 'Filter spaces' });
    fireEvent.change(box, { target: { value: 'handover' } });
    expect(within(screen.getByRole('list', { name: 'Spaces' })).getAllByRole('link')).toHaveLength(1);
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(screen.getByText('No space matches “zzz”.')).toBeTruthy();
  });
});

describe('sidebar: agent homes', () => {
  const spaces = [
    ...SPACES,
    { slug: 'agent-coder', name: 'agent-coder', description: 'Coder drafts', role: 'admin', review_mode: 'off', executable: false, protected_paths: [] },
    // An agent-* slug that is nobody's home stays an ordinary space (never matched by slug).
    { slug: 'agent-lookalike', name: 'agent-lookalike', description: '', role: 'read', review_mode: 'off', executable: false, protected_paths: [] },
  ];

  it('admins: homes (admin_principal_list home_space) leave the spaces list for one collapsed “Agent homes” group at its end', async () => {
    fakeServer({ ops: { spaces: () => ({ spaces }), admin_principal_list: () => ({ principals: [{ id: 'P1', name: 'coder', display_name: 'Coder', kind: 'agent', home_space: 'agent-coder' }] }) } });
    renderAt('/library');
    const side = within(await screen.findByRole('complementary', { name: 'Navigation' }));
    const group = await side.findByRole('button', { name: /^Agent homes\s*1$/ });
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(side.queryByRole('link', { name: 'agent-coder' })).toBeNull();
    expect(side.queryByRole('link', { name: 'Coder' })).toBeNull();
    expect(side.getByRole('link', { name: 'agent-lookalike' })).toBeTruthy();
    // The group comes after the last ordinary space.
    const items = side.getAllByRole('listitem').map((li) => li.textContent);
    expect(items.indexOf(items.find((t) => t?.startsWith('Agent homes'))!)).toBeGreaterThan(items.indexOf('Recipes'));
    fireEvent.click(group);
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(within(side.getByRole('list', { name: 'Agent homes' })).getByRole('link', { name: 'Coder' }).getAttribute('href')).toBe('/s/agent-coder');
  });

  it('the group is open on a home’s own page', async () => {
    fakeServer({ ops: { spaces: () => ({ spaces }), admin_principal_list: () => ({ principals: [{ id: 'P1', name: 'coder', display_name: 'Coder', kind: 'agent', home_space: 'agent-coder' }] }) } });
    renderAt('/s/agent-coder');
    const side = within(await screen.findByRole('complementary', { name: 'Navigation' }));
    const link = await side.findByRole('link', { name: 'Coder' });
    expect(link.getAttribute('aria-current')).toBe('page');
  });

  it('non-admins: only their own home (whoami home_space), no principal list call', async () => {
    const s = fakeServer({
      admin: false,
      ops: { spaces: () => ({ spaces }), whoami: () => ({ contract_version: '1.20', server_version: 'x', principal: { id: 'C', name: 'carol', kind: 'human', trust: 'trusted' }, spaces: [], home_space: 'agent-lookalike' }) },
    });
    renderAt('/library');
    const side = within(await screen.findByRole('complementary', { name: 'Navigation' }));
    expect(await side.findByRole('button', { name: /^Agent homes\s*1$/ })).toBeTruthy();
    // agent-coder is not theirs: an ordinary space.
    expect(side.getByRole('link', { name: 'agent-coder' })).toBeTruthy();
    expect(s.of('admin_principal_list')).toEqual([]);
  });
});

describe('library: the open space', () => {
  // Moved from app.test.tsx “the tree loads a folder on demand and links documents”: a document row's name is its
  // title, path and meta (TreeRow) instead of the file name alone.
  it('the tree loads a folder on demand and links documents', async () => {
    const { calls } = fakeServer();
    renderAt('/s/handoff');
    const content = within(await screen.findByRole('region', { name: 'Contents' }));
    const folder = await content.findByRole('button', { name: /notes/ });
    expect(content.getByRole('treeitem', { name: /notes/ }).getAttribute('aria-expanded')).toBe('false');
    expect(calls.some((c) => c.op === 'list' && c.input.path === 'notes')).toBe(false);
    fireEvent.click(folder);
    const link = await content.findByRole('link', { name: /^Ready for handover\s*ready\.md/ });
    expect(link.getAttribute('href')).toBe('/s/handoff/d/notes/ready.md');
    expect(calls.some((c) => c.op === 'list' && c.input.path === 'notes')).toBe(true);
  });

  it('A–Z and Newest list every document flat; the count is in the section head', async () => {
    fakeServer();
    renderAt('/s/handoff');
    const section = within(await screen.findByRole('region', { name: /^Everything in Handoff/ }));
    expect(await section.findByText('2')).toBeTruthy();
    fireEvent.click(section.getByRole('button', { name: 'Newest' }));
    const tree = within(section.getByRole('list', { name: 'Tree of Handoff' }));
    expect(tree.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/s/handoff/d/scan.pdf', '/s/handoff/d/notes/ready.md']);
    fireEvent.click(section.getByRole('button', { name: 'A–Z' }));
    expect(within(section.getByRole('list', { name: 'Tree of Handoff' })).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/s/handoff/d/scan.pdf', '/s/handoff/d/notes/ready.md']);
  });

  it('stats: waiting for you, changed this week, last change; Changed lately lists recent documents', async () => {
    const now = new Date().toISOString();
    fakeServer({
      ops: {
        proposal_list: () => ({ proposals: [{ id: 'P1', space: 'handoff', path: 'notes/plan.md', base_rev: 1, content_hash: 'x', size: 1, message: 'Tighten the plan', author: AUTHOR, status: 'open', created_at: now, human_required: false }] }),
        activity: () => ({ items: [{ rev: 3, kind: 'update', author: AUTHOR, via: 'mcp', message: 'm', created_at: now, size: 1, content_hash: 'h', purged: false, attention: false, doc: { id: '01DOC', space: 'handoff', path: 'notes/ready.md', title: 'Ready for handover' } }] }),
      },
    });
    renderAt('/s/handoff');
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText('Tighten the plan')).toBeTruthy();
    expect(await main.findByText('1 document, by alice-helper')).toBeTruthy();
    const changed = within(main.getByRole('region', { name: 'Changed lately' }));
    expect(changed.getByRole('link', { name: /^Ready for handover/ }).getAttribute('href')).toBe('/s/handoff/d/notes/ready.md');
  });

  it('a read-only space offers no New document; an unknown space is the not-found view', async () => {
    fakeServer();
    renderAt('/s/recipes');
    expect(await screen.findByRole('heading', { level: 1, name: 'Recipes' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'New document' })).toBeNull();
    cleanup();
    fakeServer();
    renderAt('/s/nope');
    expect((await screen.findByRole('alert')).textContent).toBe('Not found.');
  });

  it('on a phone /library is the list only and a space is its own screen with Back → Library', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      fakeServer();
      renderAt('/library');
      const main = within(await screen.findByRole('main'));
      await main.findByText('Task handover');
      expect(main.queryByText('Pick a space on the left to see what is in it.')).toBeNull();
      cleanup();
      fakeServer();
      renderAt('/s/handoff');
      expect(await screen.findByRole('heading', { level: 1, name: 'Handoff' })).toBeTruthy();
      expect(screen.queryByRole('searchbox', { name: 'Filter spaces' })).toBeNull();
      expect(within(screen.getAllByRole('banner')[0]!).getByRole('link', { name: 'Back' }).getAttribute('href')).toBe('/library');
    } finally {
      window.matchMedia = original;
    }
  });
});
