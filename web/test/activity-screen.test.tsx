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
    expect(days.getByText('Flagged for review')).toBeTruthy();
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
    const d = s.of('digest')[0]!;
    expect(d).toMatchObject({ author: 'ops', kinds: ['docs'] });
    expect(typeof d.tz).toBe('string');
    expect((d.until as number) - (d.since as number)).toBeLessThanOrEqual(31 * DAY);
    expect(s.of('activity')).toEqual([]);
  });
});
