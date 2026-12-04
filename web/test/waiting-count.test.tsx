// The Today count of the shell (sidebar, tab bar) and Today's header are one number: with `today` (contract ≥ 1.21)
// both read `today.counts.total` of the same query (ui/useWaiting); older servers keep the 1.20-ops count.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';

const NOW = Date.now();
const ALEX = { name: 'alex', kind: 'human', trust: 'admin', role: 'superadmin', admin: true };
const SPACES = [{ slug: 'proj-hive', name: 'Hive', description: '', role: 'admin', review_mode: 'off', executable: false, protected_paths: [] }];

type Ops = Record<string, (i: Record<string, unknown>) => unknown>;

function server(contract: string, ops: Ops = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const all: Ops = {
    whoami: () => ({ contract_version: contract, server_version: 'x', principal: { id: 'P', name: 'alex', kind: 'human', trust: 'admin' }, spaces: [] }),
    spaces: () => ({ spaces: SPACES }),
    list: () => ({ entries: [] }),
    activity: () => ({ items: [] }),
    digest: () => ({ days: [] }),
    handoff_ack: (i) => ({ message: { id: i.id, status: i.status }, already: false }),
    ...ops,
  };
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  setFetch((async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: ALEX });
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    const h = all[op];
    if (!h) return new Response(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'not_found', retryable: false } }), { status: 404 });
    return ok(h(input));
  }) as unknown as typeof fetch);
  return { of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input) };
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => cleanup());

const item = (id: string, kind: 'message' | 'proposal') => ({
  kind,
  id,
  bucket: kind === 'message' ? 'messages' : 'proposals',
  t: NOW - 3_600_000,
  age_ms: 3_600_000,
  old: false,
  title: `Title ${id}`,
  space: 'proj-hive',
  from: 'ops',
  ...(kind === 'message' ? { status: 'new', rev: 1 } : { proposal: { path: `notes/${id}.md`, human_required: false, stale: false } }),
});

/** A `today` answer whose counts (10: 6 messages, 3 proposals, the unsorted row) differ from what the 1.20 ops give. */
function todayOut(total = 10) {
  const messages = total - 4;
  return {
    now: NOW,
    visit: { visit_at: NOW - 86_400_000, prev_visit_at: NOW - 2 * 86_400_000 },
    counts: { messages, proposals: 3, unsorted: 1, total, new_since_visit: 2 },
    items: [item('M1', 'message'), item('P1', 'proposal')],
    next_cursor: 'more',
    handled_week: { messages: 0, proposals: 0 },
  };
}

/** The 1.20 ops say 9 (5 new/updated messages, 4 open proposals): the old sidebar number. */
const OLD_OPS: Ops = {
  handoff_inbox: () => ({ box: 'in', principal: 'alex', counts: { new: 4, updated: 1, received: 2, done: 0, declined: 0 }, messages: [], more: false }),
  proposal_list: () => ({ proposals: Array.from({ length: 4 }, (_, i) => ({ id: `X${i}`, status: 'open' })) }),
};

const sidebarCount = async () => {
  const today = await within(await screen.findByRole('navigation', { name: 'Places' })).findByRole('link', { name: /^Today/ });
  await waitFor(() => expect(today.querySelector('.count')).not.toBeNull());
  return today.querySelector('.count')!;
};
const headerCount = async () => {
  const h = await screen.findByRole('heading', { level: 2, name: 'Waiting for you' });
  await waitFor(() => expect(h.parentElement!.querySelector('.n')).not.toBeNull());
  return h.parentElement!.querySelector('.n')!.textContent;
};

describe('the Today count of the sidebar', () => {
  it('with `today` (1.21): the sidebar and Today’s header show the same number, from today.counts, in one call', async () => {
    const s = server('1.21', { ...OLD_OPS, today: () => todayOut(10) });
    renderAt('/');
    expect(await headerCount()).toBe('10');
    const c = await sidebarCount();
    expect(c.textContent).toBe('10');
    expect(c.getAttribute('aria-label')).toBe('waiting for you: 10');
    expect(c.getAttribute('title')).toBe('messages: 6 · open proposals: 3 · 1 to sort');
    // One source: one `today` load (with the visit mark), no count from the 1.20 ops.
    expect(s.of('today')).toEqual([{ mark_visit: true, tz: expect.any(String), limit: 50 }]);
    expect(s.of('handoff_inbox')).toEqual([]);
    expect(s.of('proposal_list')).toEqual([]);
  });

  it('stays equal when the list changes: the next load moves both numbers together', async () => {
    let total = 10;
    const s = server('1.22', { ...OLD_OPS, today: () => todayOut(total) });
    renderAt('/');
    expect(await headerCount()).toBe('10');
    expect((await sidebarCount()).textContent).toBe('10');
    total = 7;
    // Done on a row: Today loads the list again; the sidebar follows the same answer.
    fireEvent.click(within(await screen.findByRole('list', { name: 'Waiting for you' })).getAllByRole('button', { name: 'Done' })[0]!);
    await waitFor(() => expect(s.of('today').length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Waiting for you' }).parentElement!.querySelector('.n')!.textContent).toBe('7'));
    expect((await sidebarCount()).textContent).toBe('7');
  });

  it('away from Today the sidebar shows today’s count without marking a visit; opening Today then marks it once', async () => {
    const s = server('1.21', { ...OLD_OPS, today: () => todayOut(10) });
    renderAt('/library');
    expect((await sidebarCount()).textContent).toBe('10');
    expect(s.of('today')).toEqual([{ tz: expect.any(String), limit: 50 }]);
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Places' })).getByRole('link', { name: /^Today/ }));
    expect(await headerCount()).toBe('10');
    expect((await sidebarCount()).textContent).toBe('10');
    await waitFor(() => expect(s.of('today').filter((i) => i.mark_visit === true)).toHaveLength(1));
  });

  it('an act on the Inbox (old query keys) refreshes the count from `today`', async () => {
    let total = 10;
    const s = server('1.21', {
      ...OLD_OPS,
      today: () => todayOut(total),
      handoff_inbox: () => ({ box: 'in', principal: 'alex', counts: { new: 0, updated: 0, received: 0, done: 0, declined: 0 }, messages: [], more: false }),
    });
    const qc = renderAt('/inbox');
    expect((await sidebarCount()).textContent).toBe('10');
    await waitFor(() => expect(s.of('handoff_inbox').length).toBeGreaterThan(0));
    const before = s.of('today').length;
    total = 8;
    // What the Inbox does after an act (InboxPage `refresh`).
    await act(() => qc.invalidateQueries({ queryKey: ['handoff'] }));
    await waitFor(() => expect(s.of('today').length).toBeGreaterThan(before));
    await waitFor(async () => expect((await sidebarCount()).textContent).toBe('8'));
  });

  it('an older server (1.20, no `today`): the count still comes from the 1.20 ops, as before', async () => {
    const s = server('1.20', OLD_OPS);
    renderAt('/library');
    const c = await sidebarCount();
    expect(c.textContent).toBe('9');
    expect(c.getAttribute('title')).toBe('messages: 5 · open proposals: 4');
    expect(s.of('today')).toEqual([]);
    expect(s.of('handoff_inbox')).toContainEqual({ box: 'in' });
    expect(s.of('proposal_list')).toContainEqual({ status: 'open', limit: 50 });
  });
});
