// Today's "Secret requests" card (design §6): open requests where I am the sender, from secret_list; Send is a hard
// link to the sender page /secrets/:id (not a route of the app), Decline is secret_cancel; nothing shows when nothing is
// asked of me or the server has no secret ops.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { setFetch } from '../src/api/client';
import type { SecretChannel } from '../src/api/today';
import { App } from '../src/App';

const ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const party = (name: string, over: Partial<SecretChannel['receiver']> = {}) => ({ name, display_name: name, kind: 'agent' as const, external: false, manager: null, owner_label: null, ...over });
const channel = (over: Partial<SecretChannel> = {}): SecretChannel => ({
  channel_id: ID,
  state: 'open',
  role: 'sender',
  receiver: party('test-agent'),
  sender: party('carol', { kind: 'human' }),
  names: ['DUMMY_KEY', 'DUMMY_TOKEN'],
  expires_at: new Date(Date.now() + 9.5 * 60_000).toISOString(),
  ...over,
});

function server(channels: SecretChannel[] | null) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const now = Date.now();
  const ops: Record<string, (i: Record<string, unknown>) => unknown> = {
    whoami: () => ({ contract_version: '1.25', server_version: 'x', principal: { id: 'P', name: 'carol', kind: 'human', trust: 'trusted' }, spaces: [] }),
    spaces: () => ({ spaces: [] }),
    today: () => ({ now, visit: { visit_at: now, prev_visit_at: null }, counts: { messages: 0, proposals: 0, unsorted: 0, total: 0, new_since_visit: 0 }, items: [], handled_week: { messages: 0, proposals: 0 } }),
    digest: () => ({ days: [] }),
    recents: () => ({ items: [] }),
    conversations: () => ({ threads: [] }),
    activity: () => ({ items: [] }),
    ...(channels
      ? {
          secret_list: () => ({ channels }),
          secret_cancel: (i: Record<string, unknown>) => {
            channels.splice(channels.findIndex((c) => c.channel_id === i.channel_id), 1);
            return { state: 'closed', outcome: 'declined' };
          },
        }
      : {}),
  };
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  setFetch((async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: { name: 'carol', kind: 'human', trust: 'trusted', role: 'member', admin: false } });
    const op = url.replace('/api/v1/ops/', '');
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ op, input });
    const h = ops[op];
    if (!h) return new Response(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'not_found', retryable: false } }), { status: 404 });
    return ok(h(input));
  }) as unknown as typeof fetch);
  return calls;
}

function renderToday() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => cleanup());

describe('Today: Secret requests', () => {
  it('lists open requests where I am the sender: receiver, names, time left, a hard Send link and Decline', async () => {
    const calls = server([
      channel(),
      channel({ channel_id: 'BBBBBBBBBBBBBBBBBBBBBB', receiver: party('friend-bot', { external: true, owner_label: 'Erin' }), names: ['DUMMY_EXT'] }),
      channel({ channel_id: 'CCCCCCCCCCCCCCCCCCCCCC', role: 'receiver', names: ['DUMMY_MINE'] }),
      channel({ channel_id: 'DDDDDDDDDDDDDDDDDDDDDD', state: 'accepted', names: ['DUMMY_SENT'] }),
    ]);
    renderToday();
    const section = (await screen.findByRole('heading', { name: /Secret requests/ })).closest('section')!;
    const rows = within(section).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('For test-agent');
    expect(rows[0]!.textContent).toContain('DUMMY_KEY, DUMMY_TOKEN · 9 min left');
    expect(rows[1]!.textContent).toContain('For friend-bot · external');
    expect(section.textContent).not.toContain('DUMMY_MINE');
    expect(section.textContent).not.toContain('DUMMY_SENT');
    const send = within(rows[0]!).getByRole('link', { name: 'Send' });
    expect(send.getAttribute('href')).toBe(`/secrets/${ID}`);
    // A plain anchor, not a router link: the browser loads the separate page.
    expect(send.getAttribute('data-discover')).toBeNull();
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(calls.some((c) => c.op === 'secret_cancel' && c.input.channel_id === ID)).toBe(true));
    await waitFor(() => expect(within(section).getAllByRole('listitem')).toHaveLength(1));
  });

  it('shows nothing when nothing is asked of me, or when the server has no secret_list', async () => {
    for (const channels of [[channel({ role: 'receiver' })], null]) {
      const calls = server(channels);
      renderToday();
      await screen.findByRole('heading', { name: /Waiting for you/ });
      await waitFor(() => expect(calls.some((c) => c.op === 'secret_list')).toBe(true));
      expect(screen.queryByRole('heading', { name: /Secret requests/ })).toBeNull();
      cleanup();
    }
  });
});
