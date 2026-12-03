// Screens on a fake server: login, spaces, tree, document, search, download.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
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
  expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
  tags: ['handoff'],
  ...over,
});
const revision = { rev: 2, kind: 'update', author: AUTHOR, via: 'mcp', message: 'ready', created_at: '2026-11-14T00:00:00.000Z', size: 120, content_hash: 'h', purged: false, attention: false };
const SPACES = [
  { slug: 'handoff', name: 'Handoff', description: 'Task handover', role: 'write', review_mode: 'off', executable: false, ttl_days: 14, protected_paths: [] },
  { slug: 'recipes', name: 'Recipes', description: '', role: 'read', review_mode: 'all', executable: true, protected_paths: ['bin/'] },
];

type Handler = (input: Record<string, unknown>) => unknown;

function fakeServer(opts: { loggedIn: boolean; ops?: Record<string, Handler> }) {
  let loggedIn = opts.loggedIn;
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  const ops: Record<string, Handler> = {
    spaces: () => ({ spaces: SPACES }),
    list: (i) =>
      i.path === 'notes'
        ? { entries: [{ type: 'doc', ...doc() }] }
        : { entries: [{ type: 'folder', path: 'notes', children: 1 }, { type: 'doc', ...doc({ id: '01F', path: 'scan.pdf', kind: 'file', mime: 'application/pdf', title: 'scan.pdf' }) }] },
    ...opts.ops,
  };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === '/api/v1/auth/session') return loggedIn ? ok({ principal: { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true } }) : fail(401, 'unauthenticated');
    if (url === '/api/v1/auth/login') {
      if (input.password !== 'pw') return fail(401, 'unauthenticated');
      loggedIn = true;
      return ok({ principal: { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true } });
    }
    if (url === '/api/v1/auth/password') {
      calls.push({ op: 'auth/password', input });
      if (input.current_password !== 'pw') {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'invalid_input', message: 'x', retryable: false, details: { issues: [{ path: 'current_password', message: 'x' }] } } }),
          { status: 400 },
        );
      }
      return ok({ changed: true, revoked_sessions: 2 });
    }
    if (url === '/api/v1/auth/logout') {
      loggedIn = false;
      return ok({ logged_out: true });
    }
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    if (!loggedIn) return fail(401, 'unauthenticated');
    const h = ops[op];
    if (!h) return fail(404, 'not_found');
    try {
      return ok(h(input));
    } catch (e) {
      return fail(404, (e as Error).message);
    }
  });
  setFetch(f as unknown as typeof fetch);
  return { calls };
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => cleanup());

describe('login', () => {
  it('unauthenticated → login form; wrong password → message; right → back to the requested page', async () => {
    fakeServer({ loggedIn: false });
    renderAt('/s/handoff');
    const name = await screen.findByLabelText('Name');
    fireEvent.change(name, { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Wrong name or password.');
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Handoff' })).toBeTruthy();
  });

  it('logout returns to the login form', async () => {
    fakeServer({ loggedIn: true });
    renderAt('/');
    fireEvent.click(await screen.findByRole('button', { name: /^Account menu/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Log out' }));
    expect(await screen.findByLabelText('Password')).toBeTruthy();
  });

  it('sidebar is brand · Find · Today · Library · People & agents · spaces · Manage · account menu (name, Account, Theme, Log out); no role badge', async () => {
    fakeServer({ loggedIn: true });
    renderAt('/');
    const side = within(await screen.findByRole('complementary', { name: 'Navigation' }));
    expect(side.getByRole('link', { name: 'Brain' }).getAttribute('href')).toBe('/');
    expect(side.getByRole('button', { name: /^Search or jump to/ })).toBeTruthy();
    expect(side.getByRole('link', { name: 'Today' }).getAttribute('href')).toBe('/');
    expect(side.getByRole('link', { name: 'Library' }).getAttribute('href')).toBe('/library');
    expect(side.getByRole('link', { name: 'People & agents' }).getAttribute('href')).toBe('/people');
    expect(side.getByRole('link', { name: 'Manage' }).getAttribute('href')).toBe('/manage');
    // Footer: Inbox (all mail, the 0.4.1 list; spec §2.3) before Manage.
    expect(side.getByRole('link', { name: 'Inbox' }).getAttribute('href')).toBe('/inbox');
    // The top bar (banner) carries the breadcrumb; neither it nor the sidebar shows a role or a Theme button.
    const header = within((await screen.findAllByRole('banner'))[0]!);
    expect(header.getByRole('navigation', { name: 'Breadcrumb' })).toBeTruthy();
    for (const area of [header, side]) {
      expect(area.queryByText(/role/)).toBeNull();
      expect(area.queryByRole('button', { name: /Theme/ })).toBeNull();
    }
    fireEvent.click(side.getByRole('button', { name: /^Account menu/ }));
    const menu = within(screen.getByRole('menu', { name: 'Account menu' }));
    expect(menu.getByText('alice')).toBeTruthy();
    expect(menu.getByRole('menuitem', { name: 'Account' }).getAttribute('href')).toBe('/account');
    const theme = menu.getByRole('menuitem', { name: 'Theme: system' });
    fireEvent.click(theme);
    expect(menu.getByRole('menuitem', { name: 'Theme: light' })).toBeTruthy();
    expect(menu.getByRole('menuitem', { name: 'Log out' })).toBeTruthy();
    // One account menu in the page.
    expect(screen.getAllByRole('button', { name: /^Account menu/ })).toHaveLength(1);
  });

  it('“/” is Today (the waiting list), with the way to All activity; Spaces moved to /library', async () => {
    fakeServer({ loggedIn: true, ops: { handoff_inbox: () => ({ messages: [], counts: { new: 0, updated: 0 } }) } });
    renderAt('/');
    // W7: Today's greeting and its waiting list (was: the Inbox's h1 until W7).
    expect(await screen.findByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), Alice$/ })).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 2, name: 'Waiting for you' })).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'Spaces' })).toBeNull();
    const side = within(screen.getByRole('complementary', { name: 'Navigation' }));
    expect(side.getByRole('link', { name: 'Today' }).getAttribute('aria-current')).toBe('page');
    // Today links to All activity from "Since …" and from Agent activity: every such link goes there.
    const toActivity = await screen.findAllByRole('link', { name: /All activity/ });
    expect(toActivity.length).toBeGreaterThan(0);
    for (const a of toActivity) expect(a.getAttribute('href')).toBe('/activity');
    fireEvent.click(side.getByRole('link', { name: 'Library' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Spaces' })).toBeTruthy();
  });
});

describe('account', () => {
  it('header → Account shows the principal and changes the password with clear messages', async () => {
    const { calls } = fakeServer({ loggedIn: true });
    renderAt('/');
    fireEvent.click(await screen.findByRole('button', { name: /^Account menu/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Account' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Account' })).toBeTruthy();
    // One administrator line, no Kind/Role rows.
    expect(screen.getByText('Superadmin: full access to everything in this Brain.')).toBeTruthy();
    expect(screen.queryByText('Kind')).toBeNull();
    const fill = (cur: string, next: string, rep: string) => {
      fireEvent.change(screen.getByLabelText('Current password'), { target: { value: cur } });
      fireEvent.change(screen.getByLabelText('New password'), { target: { value: next } });
      fireEvent.change(screen.getByLabelText('Repeat new password'), { target: { value: rep } });
      fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    };
    fill('pw', 'short', 'short');
    expect((await screen.findByRole('alert')).textContent).toBe('The new password must be at least 12 characters.');
    fill('pw', 'long-enough-password', 'long-enough-passwordX');
    expect((await screen.findByRole('alert')).textContent).toBe('The new passwords do not match.');
    expect(calls.some((c) => c.op === 'auth/password')).toBe(false);
    fill('bad', 'long-enough-password', 'long-enough-password');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The current password is incorrect.'));
    fill('pw', 'long-enough-password', 'long-enough-password');
    expect((await screen.findByRole('status')).textContent).toBe('Password changed. 2 other sessions were signed out.');
    expect(calls.at(-1)?.input).toEqual({ current_password: 'pw', new_password: 'long-enough-password' });
  });
});

describe('spaces and tree', () => {
  it('spaces show only exceptional rules, never defaults or the viewer’s role', async () => {
    fakeServer({ loggedIn: true });
    renderAt('/library');
    const main = within(await screen.findByRole('main'));
    await main.findByText('Task handover');
    for (const dflt of [/review: off/i, 'protected paths: none', 'TTL: none', /executable/, /^role:/]) expect(main.queryByText(dflt)).toBeNull();
    expect(main.getByText('TTL: 14 days')).toBeTruthy();
    // Approval for everyone together with flagged edits is no preset: "Review: custom".
    expect(main.getByText('Review: custom')).toBeTruthy();
    expect(main.getByText('protected paths: bin/')).toBeTruthy();
  });

  it('archived spaces (seen by a superadmin) are hidden in Library and in the sidebar behind “Show archived”', async () => {
    fakeServer({ loggedIn: true, ops: { spaces: () => ({ spaces: [...SPACES, { ...SPACES[1], slug: 'old-wiki', name: 'Old wiki', archived: true }] }) } });
    renderAt('/library');
    const main = within(await screen.findByRole('main'));
    await main.findByText('Task handover');
    const nav = within(screen.getByRole('complementary', { name: 'Navigation' }));
    expect(nav.getByRole('link', { name: 'Recipes' })).toBeTruthy();
    expect(nav.queryByRole('link', { name: 'Old wiki' })).toBeNull();
    expect(main.queryByText('Old wiki')).toBeNull();
    fireEvent.click(main.getByRole('checkbox', { name: 'Show archived (1)' }));
    expect(await main.findByText('Old wiki')).toBeTruthy();
    expect(main.getByText('archived')).toBeTruthy();
  });

  it('the tree loads a folder on demand and links documents', async () => {
    const { calls } = fakeServer({ loggedIn: true });
    renderAt('/s/handoff');
    const content = within(await screen.findByRole('region', { name: 'Contents' }));
    const folder = await content.findByRole('button', { name: /notes/ });
    expect(content.getByRole('treeitem', { name: /notes/ }).getAttribute('aria-expanded')).toBe('false');
    expect(calls.some((c) => c.op === 'list' && c.input.path === 'notes')).toBe(false);
    fireEvent.click(folder);
    const link = await content.findByRole('link', { name: 'ready.md' });
    expect(link.getAttribute('href')).toBe('/s/handoff/d/notes/ready.md');
    expect(calls.some((c) => c.op === 'list' && c.input.path === 'notes')).toBe(true);
  });

  it('on a phone the tab bar replaces the sidebar: Today · Library · People & agents · Search; the account menu is the avatar in the top bar', async () => {
    const original = window.matchMedia;
    // ≤ 720 px: every query of the shell answers as a phone would (the phone query and the medium one both match).
    window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      fakeServer({ loggedIn: true });
      renderAt('/library');
      const tabs = within(await screen.findByRole('navigation', { name: 'Sections' }));
      expect(tabs.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
        ['Today', '/'],
        ['Library', '/library'],
        ['People & agents', '/people'],
        ['Search', '/search'],
      ]);
      expect(tabs.getByRole('link', { name: 'Library' }).getAttribute('aria-current')).toBe('page');
      expect(screen.queryByRole('complementary', { name: 'Navigation' })).toBeNull();
      const header = within(screen.getAllByRole('banner')[0]!);
      fireEvent.click(header.getByRole('button', { name: /^Account menu/ }));
      const menu = within(screen.getByRole('menu', { name: 'Account menu' }));
      expect(menu.getByRole('menuitem', { name: 'Manage' }).getAttribute('href')).toBe('/manage');
      expect(menu.getByRole('menuitem', { name: 'Inbox' }).getAttribute('href')).toBe('/inbox');
      expect(menu.getByRole('menuitem', { name: 'Account' }).getAttribute('href')).toBe('/account');
      // A tab opens its place; the spaces list reaches a space.
      fireEvent.click(tabs.getByRole('link', { name: 'Today' }));
      expect(await screen.findByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening), Alice$/ })).toBeTruthy();
      fireEvent.click(tabs.getByRole('link', { name: 'Library' }));
      fireEvent.click(await within(screen.getByRole('main')).findByRole('link', { name: /^Handoff/ }));
      expect(await screen.findByRole('heading', { level: 1, name: 'Handoff' })).toBeTruthy();
      // Not a tab root: the top bar has a back button to Library.
      expect(within(screen.getAllByRole('banner')[0]!).getByRole('link', { name: 'Back' }).getAttribute('href')).toBe('/library');
    } finally {
      window.matchMedia = original;
    }
  });
});

describe('document view', () => {
  it('shows markdown, author with trust, trust_floor, TTL, tags, message and a download link', async () => {
    const content = '---\ntags: [handoff]\n---\n# Ready for handover\n\nText <script>window.__x=1</script> and [neighbour](other.md).\n';
    const { calls } = fakeServer({
      loggedIn: true,
      ops: {
        read: (i) => {
          expect(i).toMatchObject({ space: 'handoff', path: 'notes/ready.md' });
          return { doc: doc(), revision, encoding: 'utf8', truncated: false, ...(i.format === 'full' ? { content } : {}) };
        },
      },
    });
    renderAt('/s/handoff/d/notes/ready.md');
    const article = within(await screen.findByRole('article'));
    await article.findByRole('heading', { level: 1, name: 'Ready for handover' });
    await waitFor(() => expect(article.getAllByRole('heading', { name: 'Ready for handover' })).toHaveLength(2));
    expect(article.getByText('alice-helper')).toBeTruthy();
    // Trust is hidden in the header; the trust floor is under Details.
    expect(article.queryByTitle('trust level: trusted')).toBeNull();
    expect(article.getByText('Details')).toBeTruthy();
    expect(article.getByTitle('trust level: limited').textContent).toBe('limited');
    expect(article.getByText(/expires: in 3 days/)).toBeTruthy();
    expect(article.getByText('#handoff')).toBeTruthy();
    expect(article.getByText('ready')).toBeTruthy();
    expect(article.getByText('Frontmatter')).toBeTruthy();
    expect(article.getByText(/<script>window.__x=1<\/script>/)).toBeTruthy();
    expect((window as unknown as { __x?: number }).__x).toBeUndefined();
    expect(article.getByRole('link', { name: 'neighbour' }).getAttribute('href')).toBe('/s/handoff/d/notes/other.md');
    expect(article.getByRole('link', { name: /Download/ }).getAttribute('href')).toBe('/api/v1/docs/01DOC/raw');
    expect(calls.filter((c) => c.op === 'read').map((c) => c.input.format)).toEqual(['meta', 'full']);
  });

  it('a file is offered only as a download; its body is not requested', async () => {
    const { calls } = fakeServer({
      loggedIn: true,
      ops: { read: () => ({ doc: doc({ id: '01F', path: 'scan.pdf', kind: 'file', mime: 'application/pdf', title: 'scan.pdf', expires_at: undefined }), revision, encoding: 'base64', truncated: false }) },
    });
    renderAt('/s/handoff/d/scan.pdf');
    const link = await screen.findByRole('link', { name: /Download/ });
    expect(link.getAttribute('href')).toBe('/api/v1/docs/01F/raw');
    expect(screen.getByText(/It can only be downloaded/)).toBeTruthy();
    expect(calls.filter((c) => c.op === 'read').map((c) => c.input.format)).toEqual(['meta']);
  });

  it('an old revision is labelled and links back to the head', async () => {
    fakeServer({ loggedIn: true, ops: { read: (i) => ({ doc: doc({ rev: 5 }), revision: { ...revision, rev: i.rev }, encoding: 'utf8', truncated: false, content: 'old' }) } });
    renderAt('/s/handoff/d/notes/ready.md?rev=2');
    expect(await screen.findByText(/This is revision 2 of 5/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the current one' }).getAttribute('href')).toBe('/s/handoff/d/notes/ready.md');
  });

  it('not found looks the same whether missing or hidden', async () => {
    fakeServer({ loggedIn: true, ops: { read: () => { throw new Error('not_found'); } } });
    renderAt('/s/proj-beta/d/secret.md');
    expect((await screen.findByRole('alert')).textContent).toBe('Not found.');
  });
});

describe('search', () => {
  it('highlights matches from snippet offsets and links to the document', async () => {
    const { calls } = fakeServer({
      loggedIn: true,
      ops: {
        search: () => ({ results: [{ doc: doc(), snippet: { text: 'for <b>handover</b> tasks', highlights: [[7, 15]] }, matched_in: ['body'] }] }),
      },
    });
    renderAt('/search?q=handover&space=handoff');
    const results = within(await screen.findByRole('list', { name: 'Search results' }));
    const mark = results.getByText('handover');
    expect(mark.tagName).toBe('MARK');
    expect(results.getByText('<b>', { exact: false })).toBeTruthy();
    expect(results.getByRole('link', { name: 'Ready for handover' }).getAttribute('href')).toBe('/s/handoff/d/notes/ready.md');
    expect(calls.find((c) => c.op === 'search')?.input).toMatchObject({ query: 'handover', spaces: ['handoff'] });
  });

  it('empty result says so', async () => {
    fakeServer({ loggedIn: true, ops: { search: () => ({ results: [] }) } });
    renderAt('/search?q=nothing');
    expect(await screen.findByText('Nothing found.')).toBeTruthy();
  });
});
