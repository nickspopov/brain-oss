// Proposals (ported from review-screens.test.tsx, W7): Today's proposals (`/?only=proposals`, the old /proposals),
// All activity's proposals by status, and the proposal page with its diff and decision (including a stale one:
// only on top of the head seen). The fake server is the one of review-screens.test.tsx.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import type { AuditEntry, ChangeItem, Proposal } from '../src/api/types';
import { App } from '../src/App';

class Fail {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {}
}

const T = '2026-11-14T10:00:00.000Z';
type Session = { name: string; kind: string; trust: string; role: string; admin: boolean };
const ALICE: Session = { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true };
const CAROL: Session = { name: 'carol', kind: 'human', trust: 'trusted', role: 'member', admin: false };

const author = (name: string, trust: 'admin' | 'trusted' | 'limited' = 'trusted') => ({ name, kind: 'agent' as const, trust });

function proposal(id: string, over: Partial<Proposal> = {}): Proposal {
  return {
    id,
    space: 'shared',
    path: 'plan.md',
    doc_id: 'DOCPLAN',
    base_rev: 3,
    content_hash: 'h',
    size: 20,
    message: 'refine the plan',
    author: author('alphabot', 'limited'),
    status: 'open',
    created_at: T,
    human_required: false,
    ...over,
  };
}

const SPACES = [
  { slug: 'shared', name: 'Shared', description: '', role: 'admin', review_mode: 'off', executable: false, protected_paths: [] },
  { slug: 'recipes', name: 'Recipes', description: '', role: 'read', review_mode: 'off', executable: true, protected_paths: [] },
];

function server(opts: { session?: Session; feed?: ChangeItem[]; proposals?: Proposal[]; audit?: AuditEntry[]; head?: number; extra?: Record<string, (i: Record<string, unknown>) => unknown> } = {}) {
  const state = { feed: opts.feed ?? [], proposals: opts.proposals ?? [], audit: opts.audit ?? [], head: opts.head ?? 3 };
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  /** The fake server's cursor is just an index; the real one is opaque. */
  const page = <X,>(xs: X[], cursor: unknown, limit: number) => {
    const at = typeof cursor === 'string' && cursor ? Number(cursor) : 0;
    const items = xs.slice(at, at + limit);
    return { items, next: at + limit < xs.length ? String(at + limit) : undefined };
  };
  const findP = (id: unknown) => {
    const p = state.proposals.find((x) => x.id === id);
    if (!p) throw new Fail(404, 'not_found');
    return p;
  };
  const ops: Record<string, (i: Record<string, unknown>) => unknown> = {
    spaces: () => ({ spaces: SPACES }),
    list: () => ({ entries: [] }),
    admin_principal_list: () => ({ principals: [] }),
    activity: (i) => {
      let xs = state.feed;
      if (i.space) xs = xs.filter((x) => x.doc.space === i.space);
      if (i.author) xs = xs.filter((x) => x.author.name === i.author);
      const r = page(xs, i.before, Number(i.limit ?? 50));
      return { items: r.items, ...(r.next ? { next_cursor: r.next } : {}) };
    },
    proposal_list: (i) => {
      let xs = state.proposals;
      if (i.status) xs = xs.filter((x) => x.status === i.status);
      if (i.space) xs = xs.filter((x) => x.space === i.space);
      if (i.mine) xs = xs.filter((x) => x.author.name === (opts.session ?? ALICE).name);
      const r = page(xs, i.cursor, Number(i.limit ?? 50));
      return { proposals: r.items, ...(r.next ? { next_cursor: r.next } : {}) };
    },
    proposal_get: (i) => {
      const p = findP(i.id);
      return { proposal: p, content: 'new text\n', diff: '--- a\n+++ b\n@@ -1 +1 @@\n-old text\n+new text\n', stale: p.base_rev !== state.head && p.doc_id !== undefined };
    },
    proposal_decide: (i) => {
      const p = findP(i.id);
      if (i.decision === 'reject') {
        Object.assign(p, { status: 'rejected', decided_by: { name: 'alice', kind: 'human', trust: 'admin' }, decided_at: T, ...(i.note ? { decision_note: i.note } : {}) });
        return { proposal: p };
      }
      const expected = i.expected_rev ?? p.base_rev;
      if (expected !== state.head) {
        throw new Fail(409, 'conflict', { reason: 'stale_proposal', current: { rev: state.head, content_hash: 'x', author: author('alice-helper'), updated_at: T, content: 'their edit\n' } });
      }
      state.head += 1;
      Object.assign(p, { status: 'accepted', decided_by: { name: 'alice', kind: 'human', trust: 'admin' }, decided_at: T, result_rev: state.head });
      return { proposal: p, doc: { id: p.doc_id, space: p.space, path: p.path, rev: state.head } };
    },
    proposal_withdraw: (i) => {
      const p = findP(i.id);
      p.status = 'withdrawn';
      return { proposal: p };
    },
    read: (i) => ({ doc: { id: i.id, space: 'shared', path: 'plan.md', rev: state.head, kind: 'text' }, revision: {}, encoding: 'utf8', truncated: false }),
    export: (i) => {
      if (i.mode === 'full' && i.space !== 'shared') throw new Fail(403, 'forbidden', { required_role: 'admin' });
      return { export_id: 'EXP1', download_path: '/api/v1/exports/EXP1', size: 2048, sha256: 'ab'.repeat(32), expires_at: '2026-11-14T11:00:00.000Z' };
    },
    admin_audit_query: (i) => {
      let xs = state.audit;
      if (i.principal) xs = xs.filter((x) => x.principal === i.principal);
      if (i.op) xs = xs.filter((x) => x.op === i.op);
      const r = page(xs, i.cursor, Number(i.limit ?? 100));
      return { entries: r.items, ...(r.next ? { next_cursor: r.next } : {}) };
    },
    ...opts.extra,
  };
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (f: Fail) => new Response(JSON.stringify({ ok: false, error: { code: f.code, message: f.code, retryable: false, details: f.details } }), { status: f.status });
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: opts.session ?? ALICE });
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    const h = ops[op];
    if (!h) return fail(new Fail(404, 'not_found'));
    try {
      return ok(h(input));
    } catch (e) {
      if (e instanceof Fail) return fail(e);
      throw e;
    }
  });
  setFetch(f as unknown as typeof fetch);
  return { state, calls, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input) };
}

/** The address the router is at (for the redirects of the UI v2 shell). */
function Where() {
  const l = useLocation();
  return <span hidden data-testid="location">{l.pathname + l.search}</span>;
}
const where = () => screen.getByTestId('location').textContent;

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

afterEach(() => cleanup());

describe('proposal queue', () => {
  // Ported from review-screens.test.tsx (W7): the v0.4.1 queue at /proposals became Today's proposals (open ones
  // waiting for you, `/?only=proposals`) and All activity's proposals by status (`/activity?kind=proposals&status=…`).
  it('lists open proposals by default with a count in the sidebar; status tabs filter', async () => {
    // Made an hour ago: open proposals younger than 14 days are full rows on Today (older ones fold to one line).
    const fresh = new Date(Date.now() - 3_600_000).toISOString();
    const s = server({ proposals: [proposal('P1', { created_at: fresh }), proposal('P2', { status: 'accepted', path: 'done.md' }), proposal('P3', { human_required: true, space: 'recipes', path: 'r.md', doc_id: 'DOCR', created_at: fresh })] });
    renderAt('/proposals');
    const list = await screen.findByRole('list', { name: 'Waiting for you' });
    await waitFor(() => expect(where()).toBe('/?only=proposals'));
    // plan.md and r.md are listed (named by their file, linked to the proposal), the decided done.md is not.
    expect((await within(list).findAllByRole('link', { name: 'Open document' })).map((a) => a.getAttribute('href'))).toEqual(['/proposals/P1', '/proposals/P3']);
    expect(within(list).getByText('plan')).toBeTruthy();
    expect(within(list).getByText('r')).toBeTruthy();
    // "human only" → the row says why it needs a person.
    expect(within(list).getByText('Needs you: only a person can accept this change.')).toBeTruthy();
    expect(within(list).queryByText('done')).toBeNull();
    expect(s.of('proposal_list')).toContainEqual({ status: 'open', limit: 50 });
    // UI v2 shell (W6): the open proposals count on the Today item (waiting for you), until `today` exists.
    const nav = screen.getByRole('complementary', { name: 'Navigation' });
    const count = await within(within(nav).getByRole('link', { name: /^Today/ })).findByLabelText('waiting for you: 2');
    expect(count.textContent).toBe('2');
    expect(count.getAttribute('title')).toBe('messages: 0 · open proposals: 2');
    // Other statuses: All activity's proposals with the status tabs (the old “Accepted” and “All” tabs).
    cleanup();
    const s2 = server({ proposals: [proposal('P1'), proposal('P2', { status: 'accepted', path: 'done.md' })] });
    renderAt('/proposals?status=accepted');
    expect(await screen.findByText('done.md')).toBeTruthy();
    expect(where()).toBe('/activity?kind=proposals&status=accepted');
    expect(screen.queryByText('plan.md')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(s2.of('proposal_list').at(-1)).toEqual({ limit: 50 }));
    expect(await screen.findByText('plan.md')).toBeTruthy();
  });

  it('a proposal for a space’s rules: the whole text is on the page, and the decision says so', async () => {
    const s = server({ proposals: [proposal('P1', { path: 'AGENTS.md' })] });
    renderAt('/proposals/P1');
    expect(await screen.findByText(/^These are the rules agents follow in this space\./)).toBeTruthy();
    expect(screen.getByLabelText('Proposed text').textContent).toContain('new text');
    expect(screen.queryByText('The full proposed text')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(s.of('proposal_decide')[0]).toMatchObject({ id: 'P1', decision: 'accept', rules_reviewed: true }));
  });

  it('a fresh proposal: diff, accept with a note → accepted, revision shown, request_id sent', async () => {
    const s = server({ proposals: [proposal('P1')] });
    renderAt('/proposals/P1');
    const diff = await screen.findByLabelText('Difference between the current and the proposed version');
    expect(within(diff).getByText('new text').className).toBe('add');
    expect(within(diff).getByText('old text').className).toBe('del');
    expect(diff.textContent).not.toMatch(/@@|---|\+\+\+/);
    fireEvent.change(screen.getByLabelText('Comment to the author'), { target: { value: 'thanks' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByText('Accepted: revision 4.')).toBeTruthy();
    const [input] = s.of('proposal_decide');
    expect(input).toMatchObject({ id: 'P1', decision: 'accept', note: 'thanks' });
    expect(input).not.toHaveProperty('expected_rev');
    expect(String(input!.request_id)).toMatch(/^ui-/);
    expect(await screen.findByText('accepted')).toBeTruthy();
  });

  it('a proposal over 1000 differing lines: no diff, a note instead (diff_truncated)', async () => {
    server({
      proposals: [proposal('P1')],
      extra: { proposal_get: () => ({ proposal: proposal('P1'), content: 'new text\n', diff: '', diff_truncated: true, stale: false }) },
    });
    renderAt('/proposals/P1');
    expect(await screen.findByText(/More than 1000 lines differ/)).toBeTruthy();
    expect(screen.queryByLabelText('Difference between the current and the proposed version')).toBeNull();
    expect(screen.getByLabelText('Proposed text').textContent).toBe('new text\n');
  });

  it('reject → rejected', async () => {
    const s = server({ proposals: [proposal('P1')] });
    renderAt('/proposals/P1');
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    expect(await screen.findByText('Rejected.')).toBeTruthy();
    expect(s.of('proposal_decide')[0]).toMatchObject({ id: 'P1', decision: 'reject' });
  });

  it('stale: warns, shows the current head and accepts only over it (expected_rev)', async () => {
    const s = server({ proposals: [proposal('P1', { base_rev: 2 })], head: 5 });
    renderAt('/proposals/P1');
    expect(await screen.findByText(/The document changed after the proposal \(now at revision 5\)/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Accept on top of rev 5' }));
    expect(await screen.findByText('Accepted: revision 6.')).toBeTruthy();
    expect(s.of('proposal_decide')[0]).toMatchObject({ decision: 'accept', expected_rev: 5 });
  });

  it('the head moves while deciding: conflict → refreshed, then accept over the new head', async () => {
    const s = server({ proposals: [proposal('P1')], head: 3 });
    renderAt('/proposals/P1');
    await screen.findByRole('button', { name: 'Accept' });
    s.state.head = 4; // someone wrote while the human was reading the diff
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    const over = await screen.findByRole('button', { name: 'Accept on top of rev 4' });
    expect(s.state.proposals[0]!.status).toBe('open');
    fireEvent.click(over);
    expect(await screen.findByText('Accepted: revision 5.')).toBeTruthy();
    expect(s.of('proposal_decide').map((i) => i.expected_rev)).toEqual([undefined, 4]);
    // proposal_get is reread after the conflict: the diff is shown against the new head.
    expect(s.of('proposal_get').length).toBeGreaterThanOrEqual(2);
  });

  it('own proposal: no accept, only withdraw', async () => {
    const s = server({ session: CAROL, proposals: [proposal('P1', { author: { name: 'carol', kind: 'human', trust: 'trusted' } })] });
    renderAt('/proposals/P1');
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw' }));
    await waitFor(() => expect(s.of('proposal_withdraw')).toHaveLength(1));
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(await screen.findByText('withdrawn')).toBeTruthy();
  });

  it('a decided proposal has no decision bar; server errors are shown', async () => {
    server({ proposals: [proposal('P1', { status: 'rejected', decided_by: { name: 'alice', kind: 'human', trust: 'admin' }, decision_note: 'not quite' })] });
    renderAt('/proposals/P1');
    expect(await screen.findByText(/Comment: not quite/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Decision' })).toBeNull();
    cleanup();
    server({ proposals: [proposal('P2')], extra: { proposal_decide: () => { throw new Fail(403, 'forbidden'); } } });
    renderAt('/proposals/P2');
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(await screen.findByText('Not enough permissions.')).toBeTruthy();
  });

  it('the document’s title leads, the space by name and the path come second; a new document is titled by its heading', async () => {
    const read = () => ({ doc: { id: 'D', space: 'shared', path: 'notes/plan.md', title: 'The big plan', rev: 3, kind: 'text' } });
    server({ proposals: [proposal('P1', { path: 'notes/plan.md' })], extra: { read } });
    renderAt('/proposals/P1');
    const title = await screen.findByRole('heading', { level: 1, name: 'The big plan' });
    expect(within(title).getByRole('link').getAttribute('href')).toBe('/s/shared/d/notes/plan.md');
    const head = within(title.parentElement!);
    expect((await head.findByRole('link', { name: 'Shared' })).getAttribute('href')).toBe('/s/shared');
    expect(head.getByTitle('notes/plan.md')).toBeTruthy();
    cleanup();
    const p = proposal('P2', { path: 'notes/fresh.md', base_rev: 0 });
    delete p.doc_id;
    server({ proposals: [p], extra: { proposal_get: () => ({ proposal: p, content: '---\ntags: [a]\n---\n\n# Fresh start\n\nText.\n', diff: '--- a\n+++ b\n@@ -0,0 +1,1 @@\n+# Fresh start\n', stale: false }) } });
    renderAt('/proposals/P2');
    const fresh = await screen.findByRole('heading', { level: 1, name: 'Fresh start' });
    expect(within(fresh).queryByRole('link')).toBeNull();
    expect(screen.getByText('There was no text before: everything below is new.')).toBeTruthy();
  });

  it('unknown proposal → “Not found.”', async () => {
    server();
    renderAt('/proposals/NOPE');
    expect(await screen.findByText('Not found.')).toBeTruthy();
  });
});

