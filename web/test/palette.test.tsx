// The ⌘K palette and the Search tab (W10, spec §2.1, §4 Palette, §7, §9.3.8): keys, empty query = recents, jump
// results with the compact document preview, no links into Guest spaces, actions filtered by catalog, no-results state.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';
import { ageOf } from '../src/palette/results';

const NOW = Date.now();
const SPACES = [
  { slug: 'proj-hive', name: 'Hive', description: '', role: 'write', review_mode: 'off', executable: false, protected_paths: [] },
  { slug: 'studio', name: 'Studio', description: '', role: 'guest', review_mode: 'off', executable: false, protected_paths: [], inbox: true },
];
const JUMP = {
  docs: [
    { id: 'D1', space: 'proj-hive', path: 'notes/payout/plan.md', title: 'Payout plan', updated_at: new Date(NOW - 3 * 3_600_000).toISOString(), snippet: 'the payout runs weekly' },
    { id: 'D2', space: 'studio', path: 'handoff/me/payout.md', title: 'Payout in a Guest space', updated_at: new Date(NOW).toISOString() },
  ],
  conversations: [
    { thread_id: 'T1', title: 'Payout questions', participants: ['coder', 'ops'], space: 'proj-hive' },
    { thread_id: 'T2', title: 'Payout mail in studio', participants: ['alice', 'ops'], space: 'studio' },
  ],
  people: [{ name: 'payout-bot', display_name: 'Payout bot', kind: 'agent', external: true }],
  spaces: [{ slug: 'proj-hive', name: 'Hive' }],
};

type Handler = (input: Record<string, unknown>) => unknown;
function server(ops: Record<string, Handler> = {}, admin = true) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  const all: Record<string, Handler> = {
    spaces: () => ({ spaces: SPACES }),
    jump: (i) => (String(i.query).toLowerCase().startsWith('pay') ? JUMP : { docs: [], conversations: [], people: [], spaces: [] }),
    catalog: () => ({ ops: [{ name: 'handoff_inbox', family: 'mail', effect: 'read' }, { name: 'admin_audit_query', family: 'admin', effect: 'admin' }], families: [], harnesses: [], transports: [], roles: [], review_modes: [], trust: [] }),
    activity: () => ({
      items: [
        { rev: 2, kind: 'update', created_at: new Date(NOW - 60_000).toISOString(), doc: { id: 'D1', space: 'proj-hive', path: 'notes/payout/plan.md', title: 'Payout plan' } },
        { rev: 1, kind: 'create', created_at: new Date(NOW - 120_000).toISOString(), doc: { id: 'D2', space: 'studio', path: 'handoff/me/payout.md', title: 'Guest doc' } },
      ],
    }),
    conversations: () => ({ threads: [{ thread_id: 'T1', title: 'Payout questions', space: 'proj-hive', participants: ['coder', 'ops'], count: 2, last_at: NOW - 86_400_000, last_from: 'ops', snippet: '', state: 'open', related: [], related_more: 0 }] }),
    search: () => ({ results: [] }),
    ...ops,
  };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (url === '/api/v1/auth/session') return ok({ principal: { name: 'alice', kind: 'human', trust: 'admin', role: admin ? 'superadmin' : 'member', admin } });
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    const h = all[op];
    if (!h) return fail(404, 'not_found');
    return ok(h(input));
  });
  setFetch(f as unknown as typeof fetch);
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

afterEach(() => cleanup());

const press = (key: string, opts: KeyboardEventInit = {}, target: EventTarget = document.body) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }));
  });

describe('⌘K palette', () => {
  it('⌘K opens it over the screen; the empty query lists recents (no Guest space), Esc closes and the screen stays', async () => {
    server();
    renderAt('/account');
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    await press('k', { metaKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Search or jump to' });
    expect(within(dialog).getByRole('combobox', { name: 'Search or jump to' })).toBe(document.activeElement);
    // Without `recents` (contract 1.21) the documents are what changed lately; conversations from `conversations`.
    const list = within(await within(dialog).findByRole('listbox', { name: 'Results' }));
    expect(await list.findByRole('group', { name: 'Changed lately' })).toBeTruthy();
    expect(list.getByRole('option', { name: /Payout plan/ }).getAttribute('href')).toBe('/s/proj-hive/d/notes/payout/plan.md');
    expect(list.queryByText('Guest doc')).toBeNull();
    expect(list.getByRole('option', { name: /Payout questions/ }).getAttribute('href')).toBe('/c/T1');
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(where()).toBe('/account');
  });

  it('a query: jump per kind — documents show title, place, age and snippet only; nothing in a Guest space; Enter opens', async () => {
    const s = server();
    renderAt('/account');
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    await press('k', { ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Search or jump to' });
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'payout' } });
    // The jump answer (debounced) replaces the recents.
    await within(dialog).findByRole('group', { name: 'Documents' });
    const list = within(within(dialog).getByRole('listbox', { name: 'Results' }));
    const docRow = list.getByRole('option', { name: /Payout plan/ });
    expect(docRow.textContent).toBe(`Payout planHive · notes / payoutthe payout runs weekly${ageOf(JUMP.docs[0]!.updated_at)}`);
    expect(within(docRow).getByText('Payout').tagName).toBe('MARK');
    expect(list.queryByText(/Guest space/)).toBeNull();
    expect(list.queryByText('Payout mail in studio')).toBeNull();
    expect(list.getByRole('option', { name: /Payout questions/ }).getAttribute('href')).toBe('/c/T1');
    expect(list.getByRole('option', { name: /Payout bot/ }).getAttribute('href')).toBe('/people/payout-bot');
    expect(list.getByRole('group', { name: 'People, agents and spaces' })).toBeTruthy();
    expect(s.of('jump').at(-1)).toEqual({ query: 'payout' });
    // Enter opens the selected (first) row and closes the palette.
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'ArrowDown' });
    const chosen = list.getByRole('option', { name: /Payout questions/ });
    expect(chosen.getAttribute('aria-selected')).toBe('true');
    expect(within(dialog).getByRole('combobox').getAttribute('aria-activedescendant')).toBe(chosen.id);
    fireEvent.keyDown(within(dialog).getByRole('combobox'), { key: 'Enter' });
    await waitFor(() => expect(where()).toBe('/c/T1'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a document snippet with markdown shows as plain text', async () => {
    server({
      jump: () => ({ docs: [{ ...JUMP.docs[0]!, snippet: 'the **payout** runs [weekly](cal.md)' }], conversations: [], people: [], spaces: [] }),
    });
    renderAt('/account');
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    await press('k', { ctrlKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Search or jump to' });
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'payout' } });
    await within(dialog).findByRole('group', { name: 'Documents' });
    const docRow = within(dialog).getByRole('option', { name: /Payout plan/ });
    expect(docRow.textContent).toContain('the payout runs weekly');
    expect(docRow.textContent).not.toMatch(/\*\*|\]\(/);
  });

  it('actions come from catalog: only the ops this caller has; no results says so and offers the document text', async () => {
    server();
    renderAt('/account');
    await screen.findByRole('heading', { level: 1, name: 'Account' });
    await press('k', { metaKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Search or jump to' });
    const list = within(await within(dialog).findByRole('listbox', { name: 'Results' }));
    const actions = within(await list.findByRole('group', { name: 'Actions' }));
    await waitFor(() => expect(actions.queryByRole('option', { name: 'Connect an agent' })).toBeNull()); // not in catalog.ops
    expect(actions.getByRole('option', { name: 'What did … do?' }).getAttribute('href')).toBe('/manage/audit');
    expect(actions.getByRole('option', { name: 'Open the Inbox' })).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'zzz' } });
    expect(await within(dialog).findByText(/Nothing matches ‘zzz’ in what you can read\./)).toBeTruthy();
    fireEvent.click(within(dialog).getAllByRole('link', { name: /^Search document text/ })[0]!);
    await waitFor(() => expect(where()).toBe('/search?q=zzz'));
  });

  it('`/` opens it, but not while typing in a field; the sidebar’s Find opens it too', async () => {
    server();
    renderAt('/account');
    const field = await screen.findByLabelText('Current password');
    await press('/', {}, field);
    expect(screen.queryByRole('dialog')).toBeNull();
    await press('/');
    expect(await screen.findByRole('dialog', { name: 'Search or jump to' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search or jump to' }), { key: 'Escape' });
    const nav = within(screen.getByRole('complementary', { name: 'Navigation' }));
    fireEvent.click(nav.getByRole('button', { name: /^Search or jump to/ }));
    expect(await screen.findByRole('dialog', { name: 'Search or jump to' })).toBeTruthy();
    expect(where()).toBe('/account');
  });
});

describe('Search tab', () => {
  it('names and titles as you type (jump), the document text for the submitted query (search); no Guest space', async () => {
    const s = server({
      search: () => ({
        results: [
          { doc: { id: 'D1', space: 'proj-hive', path: 'notes/payout/plan.md', title: 'Payout plan', updated_at: new Date(NOW).toISOString(), author: { name: 'coder', kind: 'agent', trust: 'trusted' } }, snippet: { text: 'weekly payout', highlights: [[7, 13]] }, matched_in: ['body'] },
          { doc: { id: 'D2', space: 'studio', path: 'handoff/me/payout.md', title: 'Guest hit', updated_at: new Date(NOW).toISOString(), author: { name: 'coder', kind: 'agent', trust: 'trusted' } }, snippet: { text: 'payout', highlights: [] }, matched_in: ['body'] },
        ],
      }),
    });
    renderAt('/search');
    const box = await screen.findByRole('searchbox', { name: 'Query' });
    fireEvent.change(box, { target: { value: 'payout' } });
    await screen.findByRole('group', { name: 'Documents' });
    const list = within(screen.getByRole('listbox', { name: 'Results' }));
    expect(list.getByRole('option', { name: /Payout plan/ })).toBeTruthy();
    expect(list.queryByText(/Guest space/)).toBeNull();
    fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(where()).toBe('/search?q=payout'));
    const results = within(await screen.findByRole('list', { name: 'Search results' }));
    expect(results.getByText('payout').tagName).toBe('MARK');
    expect(results.queryByText('Guest hit')).toBeNull();
    expect(s.of('search').at(-1)).toMatchObject({ query: 'payout' });
    expect(within(screen.getByRole('option', { name: /Payout plan/ })).getByText('Payout').tagName).toBe('MARK');
  });
});
