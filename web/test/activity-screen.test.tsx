// All activity (/activity): days of event sentences with the actor first, routine folded, filters in the address,
// `/feed?attention=1` landing on the flagged events, and `digest` when the server has it.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';

type Handler = (input: Record<string, unknown>) => unknown;
type Session = { name: string; kind: string; trust: string; role: string; admin: boolean };
const ALICE: Session = { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true };
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function fakeServer(session: Session, ops: Record<string, Handler>) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  setFetch((async (url: string, init?: RequestInit) => {
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === '/api/v1/auth/session') return ok({ principal: session });
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    const h = ops[op];
    if (!h) return fail(404, 'not_found');
    try {
      return ok(h(input));
    } catch (e) {
      const code = (e as Error).message;
      return fail(code === 'conflict' ? 409 : 404, code);
    }
  }) as unknown as typeof fetch);
  return { calls, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input) };
}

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

const whoami = (v = '1.20') => () => ({ contract_version: v, server_version: 'x', principal: { id: 'P', name: 'alice', kind: 'human', trust: 'admin' }, spaces: [] });
const SPACES = [
  { slug: 'hive', name: 'Hive', description: '', role: 'write', review_mode: 'off', executable: false, inbox: true, protected_paths: [] },
  { slug: 'atlas', name: 'Atlas', description: '', role: 'write', review_mode: 'off', executable: false, inbox: true, protected_paths: [] },
  { slug: 'guestbox', name: 'Guest box', description: '', role: 'guest', review_mode: 'off', executable: false, inbox: true, protected_paths: [] },
];
const rev = (n: number, doc: { id: string; space: string; path: string; title: string }, over: Record<string, unknown> = {}) => ({
  rev: n,
  kind: 'update',
  author: { name: 'coder', kind: 'agent', trust: 'trusted' },
  via: 'mcp',
  message: '',
  created_at: ago(n * HOUR),
  size: 10,
  content_hash: 'h',
  purged: false,
  attention: false,
  doc,
  ...over,
});

afterEach(() => cleanup());

const BACKLOG = { id: 'D1', space: 'hive', path: 'notes/backlog.md', title: 'Backlog' };
const PLAN = { id: 'D2', space: 'hive', path: 'notes/plan.md', title: 'Plan' };
function ops(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    whoami: whoami(),
    spaces: () => ({ spaces: SPACES }),
    handoff_recipients: () => ({ recipients: [] }),
    handoff_inbox: () => ({ box: 'all', principal: 'alice', counts: {}, more: false, messages: [] }),
    proposal_list: () => ({ proposals: [] }),
    activity: (i) => ({
      items: [
        // Today coder edited Backlog again (an agent edited it 2 days before: routine, R1) and bob wrote Plan (flagged);
        // two days ago coder's edit of Backlog was the first one (notable).
        rev(2, BACKLOG, { created_at: ago(1 * MIN) }),
        rev(1, PLAN, { kind: 'create', author: { name: 'bob', kind: 'human', trust: 'trusted' }, attention: true, created_at: ago(2 * MIN) }),
        rev(1, BACKLOG, { created_at: ago(50 * HOUR) }),
      ].filter((it) => !i.author || it.author.name === i.author),
    }),
    ...extra,
  };
}

describe('All activity (/activity)', () => {
  it('days of sentences with the actor first; routine edits folded into one line that expands in place', async () => {
    fakeServer(ALICE, ops());
    renderAt('/activity');
    expect(await screen.findByRole('heading', { level: 1, name: 'All activity' })).toBeTruthy();
    const days = within(await screen.findByRole('region', { name: 'Days' }));
    await waitFor(() => expect(days.getByText('bob')).toBeTruthy());
    const plan = days.getByRole('link', { name: 'Plan' });
    expect(plan.getAttribute('href')).toBe('/s/hive/d/notes/plan.md');
    expect(plan.closest('p')!.textContent).toBe('bob wrote Plan in Hive.');
    expect(days.getByText(/Flagged for review/)).toBeTruthy();
    expect(days.getByRole('link', { name: 'history' }).getAttribute('href')).toBe('/s/hive/history/notes/plan.md');
    // Today's edit of Backlog follows an agent edit: routine, folded at the end of the day (the day has a notable event).
    const folded = days.getByRole('button', { name: /1 routine event · coder edited Backlog/ });
    expect(folded.getAttribute('aria-expanded')).toBe('false');
    const older = days.getAllByRole('link', { name: 'Backlog' });
    expect(older).toHaveLength(1);
    expect(older[0]!.closest('p')!.textContent).toBe('coder edited Backlog in Hive.');
    fireEvent.click(folded);
    expect(folded.getAttribute('aria-expanded')).toBe('true');
    expect(days.getAllByRole('link', { name: 'Backlog' })).toHaveLength(2);
    // Days newest first: Today, then the day two days ago.
    expect(days.getAllByRole('heading', { level: 3 })[0]!.textContent).toBe('Today');
  });

  it('the who filter takes and shows a display name; the address keeps the handle', async () => {
    fakeServer(ALICE, {
      ...ops(),
      admin_principal_list: () => ({ principals: [{ id: '2', name: 'coder', display_name: 'Hive coder', kind: 'agent', role: 'member', trust: 'trusted', admin: false, owner: 'alice', harness: null, disabled: false, disabled_at: null, created_at: ago(DAY), external: null }] }),
    });
    renderAt('/activity');
    await waitFor(() => expect(screen.getAllByText('Hive coder').length).toBeGreaterThan(0));
    const who = () => screen.getByRole('textbox', { name: 'Person or agent' }) as HTMLInputElement;
    fireEvent.change(who(), { target: { value: 'hive coder' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(where()).toBe('/activity?author=coder');
    await waitFor(() => expect(who().value).toBe('Hive coder'));
    expect(who().title).toBe('coder');
  });

  it('/feed?attention=1 lands on kind=flagged: only flagged events, with the hint', async () => {
    fakeServer(ALICE, ops());
    renderAt('/feed?attention=1');
    await waitFor(() => expect(where()).toBe('/activity?kind=flagged'));
    expect(await screen.findByText(/Events looked at: 3\./)).toBeTruthy();
    const days = within(screen.getByRole('region', { name: 'Days' }));
    expect(days.getByRole('link', { name: 'Plan' })).toBeTruthy();
    expect(days.queryByRole('link', { name: 'Backlog' })).toBeNull();
    expect(within(screen.getByRole('group', { name: 'Activity filters' })).getByRole('button', { name: 'Flagged' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('filters live in the address: kind, space and who; Reset clears them', async () => {
    const s = fakeServer(ALICE, ops());
    renderAt('/activity');
    await screen.findByRole('region', { name: 'Days' });
    fireEvent.click(within(screen.getByRole('group', { name: 'Activity filters' })).getByRole('button', { name: 'Mail' }));
    expect(where()).toBe('/activity?kind=mail');
    fireEvent.change(screen.getByRole('combobox', { name: 'Space' }), { target: { value: 'hive' } });
    expect(where()).toBe('/activity?space=hive&kind=mail');
    fireEvent.change(screen.getByRole('textbox', { name: 'Person or agent' }), { target: { value: ' coder ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(where()).toBe('/activity?space=hive&author=coder&kind=mail');
    expect(await screen.findByText('Nothing happened in this period.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(where()).toBe('/activity');
    // Mail kind reads the listed mail, never the documents' activity.
    expect(s.calls.filter((c) => c.op === 'handoff_inbox').length).toBeGreaterThan(0);
  });

  it('kind=proposals without a status is All activity’s Proposals filter; with a status (the old /proposals?status=…) the proposals by status (W7)', async () => {
    const s = fakeServer(ALICE, ops());
    renderAt('/activity');
    await screen.findByRole('region', { name: 'Days' });
    const pills = within(screen.getByRole('group', { name: 'Activity filters' }));
    fireEvent.click(pills.getByRole('button', { name: 'Proposals' }));
    expect(where()).toBe('/activity?kind=proposals');
    expect(await screen.findByRole('region', { name: 'Days' })).toBeTruthy();
    expect(within(screen.getByRole('group', { name: 'Activity filters' })).getByRole('button', { name: 'Proposals' }).getAttribute('aria-pressed')).toBe('true');
    cleanup();
    fakeServer(ALICE, ops());
    renderAt('/activity?kind=proposals&status=accepted');
    // W7's list by status: its status tabs, no activity filters; its tabs keep `status` in the address (also Open).
    fireEvent.click(await screen.findByRole('button', { name: 'Awaiting decision' }));
    await waitFor(() => expect(where()).toBe('/activity?kind=proposals&status=open'));
    expect(screen.queryByRole('group', { name: 'Activity filters' })).toBeNull();
    expect(s.of('proposal_list').length).toBeGreaterThan(0);
  });

  it('with contract 1.22 the events come from digest (tz, window, author, kinds); nothing from activity', async () => {
    const s = fakeServer(
      ALICE,
      ops({
        whoami: whoami('1.22'),
        digest: () => ({
          days: [
            {
              date: '2026-12-01',
              events: [
                { id: 'e1', actor: { name: 'ops', kind: 'agent' }, verb: 'doc.edited', objects: [{ kind: 'doc', ...BACKLOG }], objects_more: 0, space: 'hive', count: 3, first_at: NOW - 3 * HOUR, last_at: NOW - HOUR, routine: false, flagged: false },
                { id: 'e2', actor: { name: 'ext-bot', external: true }, verb: 'mail.thread', objects: [{ kind: 'message', id: 'M9', title: 'Shared calendar', space: 'hive' }], objects_more: 0, space: 'hive', count: 1, first_at: NOW - 2 * HOUR, last_at: NOW - 2 * HOUR, routine: false, flagged: false },
              ],
            },
          ],
        }),
      }),
    );
    renderAt('/activity?author=ops&kind=docs');
    const days = within(await screen.findByRole('region', { name: 'Days' }));
    await waitFor(() => expect(days.getByRole('link', { name: 'Backlog' }).closest('p')!.textContent).toBe('ops edited Backlog in Hive 3 times.'));
    expect(days.getByRole('link', { name: 'Shared calendar' }).getAttribute('href')).toBe('/c/M9');
    // A mail event names its conversation once; its actor has no kind, only the outside marker (outline avatar).
    expect(days.getByRole('link', { name: 'Shared calendar' }).closest('p')!.textContent).toBe('ext-bot wrote in Shared calendar.');
    const d = s.of('digest')[0]!;
    expect(d).toMatchObject({ author: 'ops', kinds: ['docs'] });
    expect(typeof d.tz).toBe('string');
    expect((d.until as number) - (d.since as number)).toBeLessThanOrEqual(31 * DAY);
    expect(s.of('activity')).toEqual([]);
  });
});

// ---------------------------------------------------------------- ported from review-screens.test.tsx · change feed
// The v0.4.1 feed's screen tests, moved with All activity (W9). Each old assertion is kept against the new screen (W9-NOTES
// lists them one by one): the feed's `activity` paging by `before` is the fallback's paging, now 100 per page.

const author = (name: string, trust: 'admin' | 'trusted' | 'limited' = 'trusted') => ({ name, kind: 'agent' as const, trust });
function change(n: number, over: Record<string, unknown> = {}) {
  return {
    rev: 1,
    kind: 'update',
    author: author('alice-helper'),
    via: 'mcp',
    message: `edit ${n}`,
    // Newest first, as `activity` returns them: item n is n minutes old.
    created_at: ago((n + 1) * MIN),
    size: 10,
    content_hash: 'h',
    purged: false,
    attention: false,
    doc: { id: `D${n}`, space: 'shared', path: `notes/n${n}.md`, title: `Note ${n}` },
    ...over,
  };
}
const FEED_SPACES = [
  { slug: 'shared', name: 'Shared', description: '', role: 'admin', review_mode: 'off', executable: false, protected_paths: [] },
  { slug: 'recipes', name: 'Recipes', description: '', role: 'read', review_mode: 'off', executable: true, protected_paths: [] },
];
function feedServer(feed: ReturnType<typeof change>[]) {
  /** The fake server's cursor is just an index; the real one is opaque. */
  const page = <X,>(xs: X[], cursor: unknown, limit: number) => {
    const at = typeof cursor === 'string' && cursor ? Number(cursor) : 0;
    return { items: xs.slice(at, at + limit), next: at + limit < xs.length ? String(at + limit) : undefined };
  };
  return fakeServer(ALICE, {
    whoami: whoami(),
    spaces: () => ({ spaces: FEED_SPACES }),
    list: () => ({ entries: [] }),
    admin_principal_list: () => ({ principals: [] }),
    handoff_recipients: () => ({ recipients: [] }),
    handoff_inbox: () => ({ box: 'all', principal: 'alice', counts: {}, more: false, messages: [] }),
    proposal_list: () => ({ proposals: [] }),
    activity: (i) => {
      let xs = feed;
      if (i.space) xs = xs.filter((x) => x.doc.space === i.space);
      if (i.author) xs = xs.filter((x) => x.author.name === i.author);
      const r = page(xs, i.before, Number(i.limit ?? 50));
      return { items: r.items, ...(r.next ? { next_cursor: r.next } : {}) };
    },
  });
}
const feedList = () => screen.findByRole('region', { name: 'Days' });
/** Event rows (not the folded routine lines). */
const rows = (list: HTMLElement) => [...list.querySelectorAll('li.ev')] as HTMLElement[];

describe('All activity: the change feed’s tests (ported)', () => {
  it('shows who, what, where with links; Today links to All activity', async () => {
    feedServer([change(1, { attention: true, doc: { id: 'D1', space: 'recipes', path: 'r/soup.md', title: 'Soup' } }), change(2, { kind: 'delete' })]);
    renderAt('/feed');
    const list = await feedList();
    await waitFor(() => expect(rows(list)).toHaveLength(2));
    const [first, second] = rows(list);
    expect(within(first!).getByText('alice-helper')).toBeTruthy();
    expect(within(first!).getByText(/Flagged for review/)).toBeTruthy();
    expect(within(first!).getByRole('link', { name: 'Soup' }).getAttribute('href')).toBe('/s/recipes/d/r/soup.md');
    expect(within(first!).getByRole('link', { name: 'history' }).getAttribute('href')).toBe('/s/recipes/history/r/soup.md');
    // A deleted document links to the trash, not to a page that doesn't exist.
    expect(within(second!).getByRole('link', { name: 'Note 2' }).getAttribute('href')).toBe('/s/shared/trash');
    // /feed redirects to All activity; Today links to it (“All activity →”), and the link leads back here.
    expect(where()).toBe('/activity');
    const nav = screen.getByRole('complementary', { name: 'Navigation' });
    fireEvent.click(within(nav).getByRole('link', { name: 'Today' }));
    // W7: Today links to All activity from “Since …” and from Agent activity; every such link goes there.
    const links = await screen.findAllByRole('link', { name: /All activity/ });
    for (const a of links) expect(a.getAttribute('href')).toBe('/activity');
    const toActivity = links[0]!;
    fireEvent.click(toActivity);
    await waitFor(() => expect(rows(screen.getByRole('region', { name: 'Days' }))).toHaveLength(2));
    expect(where()).toBe('/activity');
  });

  it('space and author filters go to the server and into the address', async () => {
    const s = feedServer([change(1), change(2, { author: author('alphabot', 'limited'), doc: { id: 'D2', space: 'recipes', path: 'x.md', title: 'X' } })]);
    renderAt('/feed');
    await feedList();
    fireEvent.change(screen.getByRole('combobox', { name: 'Space' }), { target: { value: 'recipes' } });
    await waitFor(() => expect(s.of('activity').at(-1)).toMatchObject({ space: 'recipes' }));
    fireEvent.change(screen.getByLabelText('Person or agent'), { target: { value: ' alphabot ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() => expect(s.of('activity').at(-1)).toEqual({ space: 'recipes', author: 'alphabot', limit: 100 }));
    expect(where()).toBe('/activity?space=recipes&author=alphabot');
    await waitFor(() => expect(rows(screen.getByRole('region', { name: 'Days' }))).toHaveLength(1));
  });

  it('opens with filters from the address; “Reset” clears them', async () => {
    const s = feedServer([change(1)]);
    renderAt('/feed?space=shared&author=alice-helper');
    await waitFor(() => expect(s.of('activity')[0]).toEqual({ space: 'shared', author: 'alice-helper', limit: 100 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(s.of('activity').at(-1)).toEqual({ limit: 100 }));
  });

  it('“flagged” keeps reading pages until it finds flagged items; pagination by before', async () => {
    // 120 ordinary edits, then 2 flagged: the first page (100) has none.
    const feed = [...Array.from({ length: 120 }, (_, n) => change(n)), change(500, { attention: true }), change(501, { attention: true })];
    const s = feedServer(feed);
    renderAt('/feed?attention=1');
    const list = await feedList();
    await waitFor(() => expect(rows(list)).toHaveLength(2));
    expect(within(list).getByText('Events looked at: 122.', { exact: false })).toBeTruthy();
    const befores = s.of('activity').map((i) => i.before);
    expect(befores).toEqual([undefined, '100']);
    // End of the feed: no "more" button.
    expect(screen.queryByRole('button', { name: /Show earlier/ })).toBeNull();
  });

  it('without the flagged filter: “Show earlier” loads the next page', async () => {
    const s = feedServer(Array.from({ length: 160 }, (_, n) => change(n)));
    renderAt('/feed');
    const list = await feedList();
    await waitFor(() => expect(rows(list)).toHaveLength(100));
    fireEvent.click(screen.getByRole('button', { name: /Show earlier/ }));
    await waitFor(() => expect(rows(screen.getByRole('region', { name: 'Days' }))).toHaveLength(160));
    expect(s.of('activity').at(-1)).toMatchObject({ before: '100' });
  });
});
