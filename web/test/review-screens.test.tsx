// Screens on a stateful fake server: the proposal queue with diff and decision (including a stale one: only on top of the head seen),
// space export, the audit view.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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

const author = (name: string, trust: 'admin' | 'trusted' | 'limited' = 'trusted') => ({ name, kind: 'agent' as const, trust });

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

// The change feed's tests moved with All activity to activity-screen.test.tsx (W9; W9-NOTES lists each assertion).

// The proposal queue's tests moved to today-proposals.test.tsx (W7: Today's proposals and the proposal page).

describe('export', () => {
  it('builds a head archive and offers the download link; full needs the admin role', async () => {
    const s = server();
    renderAt('/export?space=recipes');
    const full = await screen.findByRole('radio', { name: /Full, with history/ });
    expect((full as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Build archive' }));
    const ready = await screen.findByRole('region', { name: 'Archive ready' });
    expect(within(ready).getByRole('link', { name: 'Download archive' }).getAttribute('href')).toBe('/api/v1/exports/EXP1');
    expect(within(ready).getByText('ab'.repeat(32))).toBeTruthy();
    expect(s.of('export')[0]).toEqual({ space: 'recipes', mode: 'head' });
  });

  it('full mode for an admin space; space chosen from the list', async () => {
    const s = server();
    renderAt('/export');
    fireEvent.change(await screen.findByLabelText('Space'), { target: { value: 'shared' } });
    fireEvent.click(await screen.findByRole('radio', { name: /Full, with history/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Build archive' }));
    await screen.findByRole('region', { name: 'Archive ready' });
    expect(s.of('export')[0]).toEqual({ space: 'shared', mode: 'full' });
  });

  it('the space ⋯ menu links to its export and activity (Export left the main navigation)', async () => {
    server();
    renderAt('/s/shared');
    const main = await screen.findByRole('main');
    fireEvent.click(await within(main).findByRole('button', { name: 'More actions' }));
    const menu = within(within(main).getByRole('menu'));
    expect(menu.getByRole('menuitem', { name: 'Export' }).getAttribute('href')).toBe('/export?space=shared');
    expect(menu.getByRole('menuitem', { name: 'Activity' }).getAttribute('href')).toBe('/feed?space=shared');
    expect(within(screen.getByRole('complementary', { name: 'Navigation' })).queryByRole('link', { name: 'Export' })).toBeNull();
  });
});


// The audit tests (describe 'audit (Advanced)') moved to admin-screens.test.tsx, 'What did … do? (Audit)' (W10).

