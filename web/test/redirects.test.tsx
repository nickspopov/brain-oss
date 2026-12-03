// The v0.4.1 → UI v2 redirect table (spec §2.2), row by row: the pure table, then the app following it as an admin,
// the not-found answer without the admin capability, and /proposals/:id resolved with proposal_get.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import { App, ProposalRedirect } from '../src/App';
import { proposalTarget, REDIRECTS, redirectTarget } from '../src/lib/redirects';

/** Every row of spec §2.2: old address (with a query where the row speaks about it) → new address. */
const ROWS: [string, string][] = [
  ['/handoff', '/inbox'],
  ['/handoff?x=1', '/inbox?x=1'],
  ['/feed', '/activity'],
  ['/feed?space=hive&author=ops&attention=1', '/activity?space=hive&author=ops&kind=flagged'],
  ['/feed?space=hive', '/activity?space=hive'],
  ['/proposals', '/?only=proposals'],
  ['/proposals?status=open&space=hive', '/?only=proposals&space=hive'],
  ['/proposals?status=accepted', '/activity?kind=proposals&status=accepted'],
  ['/proposals?status=rejected&space=hive', '/activity?kind=proposals&status=rejected&space=hive'],
  ['/s/proj-hive/messages', '/s/proj-hive/conversations'],
  ['/s/a%20b/messages', '/s/a%20b/conversations'],
  ['/admin', '/manage'],
  ['/admin/agents', '/people'],
  ['/admin/agents/coder', '/people/coder'],
  ['/admin/agents/coder/access', '/manage/agents/coder/access'],
  ['/admin/agents/coder/connection', '/manage/agents/coder/connection'],
  ['/admin/agents/coder/advanced', '/manage/agents/coder/advanced'],
  ['/admin/connect-agent', '/manage/connect'],
  ['/admin/audit', '/manage/audit'],
  ['/admin/audit?principal=coder&op=write&since=2026-11-01T00%3A00%3A00.000Z', '/manage/audit?principal=coder&op=write&since=2026-11-01T00%3A00%3A00.000Z'],
  ['/admin/groups', '/manage/groups'],
  ['/admin/settings', '/manage/settings'],
  ['/admin/access', '/manage/access'],
  ['/admin/explain?principal=coder&space=hive', '/manage/access?principal=coder&space=hive'],
  ['/admin/spaces', '/library'],
  ['/admin/spaces/proj-hive', '/s/proj-hive/settings'],
  ['/new-space', '/manage/spaces/new'],
];

describe('redirect table (lib/redirects.ts)', () => {
  it.each(ROWS)('%s → %s', (old, next) => {
    const u = new URL(old, 'http://x');
    expect(redirectTarget(u.pathname, u.search)).toBe(next);
  });

  it('covers every row of the documented table', () => {
    const paths = ROWS.map(([old]) => new URL(old, 'http://x').pathname);
    for (const row of REDIRECTS) {
      if (row.from === '/proposals/:id') continue; // resolved with proposal_get, below
      const re = new RegExp(`^${row.from.replace(/:[a-z]+/g, '[^/]+')}$`);
      expect(paths.some((p) => re.test(p)), row.from).toBe(true);
    }
  });

  it('new addresses and the old spaces list are not redirected', () => {
    for (const p of ['/', '/inbox', '/library', '/activity', '/people', '/people/coder', '/manage', '/manage/audit', '/s/x', '/s/x/d/a.md', '/search', '/account']) expect(redirectTarget(p, ''), p).toBeNull();
  });

  it('/proposals/:id → the document with the proposal over it', () => {
    expect(proposalTarget('P1', { space: 'proj-hive', path: 'notes/a b.md' })).toBe('/s/proj-hive/d/notes/a%20b.md?proposal=P1');
  });
});

type Session = { name: string; kind: string; trust: string; role: string; admin: boolean };
const ADMIN: Session = { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true };
const CAROL: Session = { name: 'carol', kind: 'human', trust: 'trusted', role: 'member', admin: false };

function server(session: Session, ops: Record<string, (i: Record<string, unknown>) => unknown> = {}) {
  const calls: string[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  setFetch((async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: session });
    const op = url.replace('/api/v1/ops/', '');
    calls.push(op);
    const h = ops[op];
    if (!h) return fail(404, 'not_found');
    try {
      return ok(h(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}));
    } catch (e) {
      return fail(404, (e as Error).message);
    }
  }) as unknown as typeof fetch);
  return { calls };
}

function Where() {
  const l = useLocation();
  return <span hidden data-testid="location">{l.pathname + l.search}</span>;
}
const where = () => screen.getByTestId('location').textContent;

function renderAt(path: string, ui = <App />) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        {ui}
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => cleanup());

describe('the app follows the table', () => {
  // Every other row of the table is live (W7 switched /proposals on); /proposals/:id (pending W8) has no ROWS entry.
  // /admin/agents and /admin/agents/:name (pending W10: the administrators' list and overview, until Manage has them)
  // keep rendering the old pages; see the test below.
  const PENDING_W10 = ['/admin/agents', '/admin/agents/coder'];
  const live = ROWS.filter(([old]) => !PENDING_W10.includes(old));
  it.each(live)('as an admin: %s lands on %s', async (old, next) => {
    server(ADMIN);
    renderAt(old);
    await waitFor(() => expect(where()).toBe(next));
  });

  it('without the admin capability every /admin and /manage address is not found, and nothing admin is called', async () => {
    for (const p of ['/admin', '/admin/agents', '/admin/agents/coder', '/admin/agents/coder/access', '/admin/audit', '/admin/spaces', '/admin/spaces/x', '/manage', '/manage/audit', '/manage/connect', '/new-space']) {
      const s = server(CAROL, { spaces: () => ({ spaces: [] }) });
      renderAt(p);
      expect((await screen.findByRole('alert')).textContent, p).toBe('Not found.');
      expect(screen.getByRole('link', { name: 'Back to Today' }).getAttribute('href')).toBe('/');
      expect(s.calls.filter((c) => c.startsWith('admin_')), p).toEqual([]);
      cleanup();
    }
  });

  it('/admin/agents and /admin/agents/:name keep the administrators\' list and overview (pending W10); /people is People & agents (W9)', async () => {
    server(ADMIN, {
      admin_principal_list: () => ({ principals: [] }),
      handoff_recipients: () => ({ recipients: [] }),
      spaces: () => ({ spaces: [] }),
      whoami: () => ({ contract_version: '1.20', server_version: 'x', principal: { id: 'p', name: 'alice', kind: 'human', trust: 'admin' }, spaces: [] }),
    });
    renderAt('/admin/agents');
    await screen.findByRole('navigation', { name: 'People & agents sections' });
    expect(where()).toBe('/admin/agents');
    cleanup();
    renderAt('/people');
    await screen.findByRole('heading', { level: 1, name: 'People & agents' });
    expect(screen.queryByRole('navigation', { name: 'People & agents sections' })).toBeNull();
    expect(where()).toBe('/people');
  });

  it('/proposals lands on Today filtered to proposals (W7); /proposals/:id still shows the proposal (until Read shows ?proposal=, W8)', async () => {
    server(ADMIN, { proposal_list: () => ({ proposals: [] }) });
    renderAt('/proposals');
    await screen.findByRole('heading', { level: 2, name: 'Proposals waiting for you' });
    expect(where()).toBe('/?only=proposals');
    cleanup();
    const proposal = { id: 'P1', space: 'proj-hive', path: 'notes/plan.md', doc_id: 'D1', status: 'open', base_rev: 1, author: { name: 'ops', kind: 'agent', trust: 'trusted' }, created_at: '2026-11-14T10:00:00.000Z', size: 1, message: '', human_required: false, content_hash: 'h' };
    server(ADMIN, { proposal_get: () => ({ proposal, content: 'x\n', diff: '', stale: false }) });
    renderAt('/proposals/P1');
    expect(await screen.findByRole('link', { name: 'notes/plan.md' })).toBeTruthy();
    expect(where()).toBe('/proposals/P1');
  });
});

describe('ProposalRedirect (/proposals/:id, switched on by W7)', () => {
  const proposal = { id: 'P1', space: 'proj-hive', path: 'notes/plan.md', status: 'open' };
  const at = () => (
    <Routes>
      <Route path="/proposals/:id" element={<ProposalRedirect />} />
      <Route path="*" element={<span>landed</span>} />
    </Routes>
  );

  it('resolves the proposal and opens it over its document', async () => {
    const get = vi.fn(() => ({ proposal, content: '', diff: '' }));
    server(ADMIN, { proposal_get: get });
    renderAt('/proposals/P1', at());
    await waitFor(() => expect(where()).toBe('/s/proj-hive/d/notes/plan.md?proposal=P1'));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('not_found → the normal not-found view', async () => {
    server(ADMIN, { proposal_get: () => { throw new Error('not_found'); } });
    renderAt('/proposals/NOPE', at());
    expect((await screen.findByRole('alert')).textContent).toBe('Not found.');
    expect(where()).toBe('/proposals/NOPE');
  });
});
