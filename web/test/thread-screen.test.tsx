// The thread (/c/:id): a flat transcript with plain times, the end line without a closer, the observer note for a
// non-party, Reply / Send and mark done (send, then ack; a failed ack is retried alone), the side conversation inline
// only from `related`, documents mentioned, and not-found.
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
const HOUR = 3_600_000;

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
const msg = (id: string, over: Record<string, unknown>) => ({
  id,
  space: 'hive',
  path: `handoff/x/${id}.md`,
  title: 'Subject',
  from: 'coder',
  to: 'alice',
  status: 'new',
  rev: 1,
  content_rev: 1,
  thread_id: id,
  reply_to: null,
  created_at: ago(2 * HOUR),
  changed_at: ago(2 * HOUR),
  age: '2h',
  received_rev: null,
  received_at: null,
  resolution: null,
  resolved_at: null,
  resolved_by: null,
  note: null,
  ...over,
});

afterEach(() => cleanup());

/** The 1.20 fallback: the thread from handoff_inbox(box all), bodies through read. */
function fallbackOps(me: string, messages: ReturnType<typeof msg>[]): Record<string, Handler> {
  return {
    whoami: whoami(),
    spaces: () => ({ spaces: SPACES }),
    handoff_recipients: () => ({ recipients: [] }),
    profile_get: () => {
      throw new Error('not_found');
    },
    handoff_inbox: () => ({ box: 'all', principal: me, counts: {}, more: false, messages }),
    read: (i) => ({ doc: { id: i.id }, revision: {}, content: `# ${String(i.id)}\n\nBody of ${String(i.id)}.`, encoding: 'utf8', truncated: false }),
  };
}
const T = [
  msg('T1', { from: 'coder', to: 'atlas-lead', space: 'atlas', title: 'How did you run design round 2?', status: 'done', created_at: ago(26 * HOUR), changed_at: ago(26 * HOUR) }),
  msg('T2', { from: 'atlas-lead', to: 'coder', space: 'atlas', title: 'Re: How did you run design round 2?', thread_id: 'T1', reply_to: 'T1', status: 'done', created_at: ago(25 * HOUR), changed_at: ago(25 * HOUR) }),
  msg('T3', { from: 'coder', to: 'atlas-lead', space: 'atlas', title: 'Re: How did you run design round 2?', thread_id: 'T1', reply_to: 'T2', status: 'done', created_at: ago(HOUR), changed_at: ago(HOUR) }),
  msg('G1', { from: 'coder', to: 'alice', space: 'guestbox', title: 'In a Guest space', thread_id: 'G1' }),
];

describe('the thread (/c/:id)', () => {
  it('an observer reads a flat transcript: oldest first, plain times, “Done” without a closer, the observer note', async () => {
    const s = fakeServer(ALICE, fallbackOps('alice', T));
    renderAt('/c/T1');
    expect(await screen.findByRole('heading', { level: 1, name: 'How did you run design round 2?' })).toBeTruthy();
    expect(screen.getByText('Conversation in Atlas')).toBeTruthy();
    expect(screen.getByText('3 messages')).toBeTruthy();
    const transcript = within(screen.getByRole('article', { name: 'Messages: How did you run design round 2?' }));
    const msgs = transcript.getAllByRole('article');
    expect(msgs.map((m) => m.textContent?.replace(/\d\d:\d\d/, 'HH:MM'))).toEqual([
      'COcoderHH:MMBody of T1.',
      'ALatlas-leadHH:MMBody of T2.',
      'COcoderHH:MMBody of T3.',
    ]);
    // A time is a plain time with the ISO time in the tooltip; never “sent at” / “received at”.
    const time = msgs[0]!.querySelector('time')!;
    expect(time.getAttribute('title')).toBe(T[0]!.created_at);
    expect(screen.queryByText(/sent at|received at|closed by|closed the conversation/i)).toBeNull();
    // Every message is done: the end line says only Done, and the head says Closed.
    expect(transcript.getByText('Done')).toBeTruthy();
    expect(transcript.getByText('Closed')).toBeTruthy();
    // Not a party: the observer note with a way to message either side, no composer.
    const note = within(screen.getByRole('note'));
    expect(note.getByRole('button', { name: 'Message coder' })).toBeTruthy();
    expect(note.getByRole('button', { name: 'Message atlas-lead' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
    // Bodies were read one by one (the 1.20 fallback); nothing was acknowledged by opening.
    expect(s.of('read').map((i) => i.id)).toEqual(['T1', 'T2', 'T3']);
    expect(s.of('handoff_ack')).toEqual([]);
    // Between: both parties with their counts.
    const rail = within(screen.getByRole('complementary', { name: 'About this conversation' }));
    expect(rail.getByRole('link', { name: /coder\s*2 messages/ }).getAttribute('href')).toBe('/people/coder');
  });

  it('a message in a space where the viewer is only a Guest has no thread view', async () => {
    fakeServer(ALICE, fallbackOps('alice', T));
    renderAt('/c/G1');
    expect(await screen.findByText('Not found.')).toBeTruthy();
  });

  it('a party replies: Send and mark done = handoff_send (reply_to, request_id), then handoff_ack with the displayed rev', async () => {
    const open = [
      msg('Q1', { from: 'coder', to: 'alice', title: 'Fix the screenshot tour?', status: 'received', rev: 3, created_at: ago(2 * HOUR), changed_at: ago(2 * HOUR) }),
    ];
    const ops = fallbackOps('alice', open);
    let ackFails = 1;
    ops.handoff_send = (i) => ({ message: msg('R1', { from: 'alice', to: i.to, thread_id: 'Q1', reply_to: i.reply_to }), doc: {} });
    ops.handoff_ack = () => {
      if (ackFails-- > 0) throw new Error('conflict');
      return { message: open[0], already: false };
    };
    const s = fakeServer(ALICE, ops);
    renderAt('/c/Q1');
    fireEvent.click(await screen.findByRole('button', { name: 'Reply' }));
    const box = screen.getByRole('textbox', { name: 'Reply to coder' });
    fireEvent.change(box, { target: { value: 'Done on main.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send and mark done' }));
    // The ack failed: the reply stays sent, only the ack is retried.
    expect(await screen.findByText('Reply sent; marking done failed')).toBeTruthy();
    expect(s.of('handoff_send')).toHaveLength(1);
    expect(s.of('handoff_send')[0]).toMatchObject({ to: 'coder', title: 'Re: Fix the screenshot tour?', body: 'Done on main.', reply_to: 'Q1' });
    expect(typeof s.of('handoff_send')[0]!.request_id).toBe('string');
    expect(s.of('handoff_ack')[0]).toMatchObject({ id: 'Q1', expected_rev: 3, status: 'done' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(s.of('handoff_ack')).toHaveLength(2));
    expect(s.of('handoff_send')).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Reply to coder' })).toBeNull());
  });

  it('with contract 1.22: conversation_get; a linked side conversation inline (folded), documents mentioned, a declined end line', async () => {
    const ops: Record<string, Handler> = {
      whoami: whoami('1.22'),
      spaces: () => ({ spaces: SPACES }),
      handoff_recipients: () => ({ recipients: [] }),
      profile_get: () => {
        throw new Error('not_found');
      },
      conversation_get: (i) => {
        if (i.thread_id === 'O1')
          return { thread_id: 'O1', title: 'Copy of the Atlas round-2 mocks', space: 'atlas', participants: ['coder', 'ops'], participants_more: 0, you: 'observer', messages: [{ id: 'O1', from: 'coder', to: 'ops', id_at: NOW - 3 * HOUR, updated_at: NOW - 3 * HOUR, rev: 1, title: 'Copy', body: 'Can you copy them?', truncated: false, status: 'done' }], related: [], related_more: 0, related_docs: [], related_docs_more: 0 };
        if (i.thread_id === 'X') throw new Error('not_found');
        return {
          thread_id: 'T1',
          title: 'How did you run design round 2?',
          space: 'atlas',
          participants: ['coder', 'atlas-lead'],
          participants_more: 0,
          you: 'observer',
          messages: [
            { id: 'T1', from: 'coder', to: 'atlas-lead', id_at: NOW - 5 * HOUR, updated_at: NOW - 5 * HOUR, rev: 1, title: 'How did you run design round 2?', body: 'Where are the mocks?', truncated: false, status: 'done' },
            { id: 'T2', from: 'atlas-lead', to: 'coder', id_at: NOW - 4 * HOUR, updated_at: NOW - 4 * HOUR, rev: 1, title: 'Re', body: 'Ask ops.', truncated: false, status: 'done' },
            { id: 'T3', from: 'coder', to: 'atlas-lead', id_at: NOW - HOUR, updated_at: NOW - HOUR, rev: 2, title: 'Re', body: 'Not needed after all.', truncated: false, status: 'declined', note: 'Out of scope' },
          ],
          related: [{ thread_id: 'O1', title: 'Copy of the Atlas round-2 mocks', participants: ['coder', 'ops'], participants_more: 0, count: 2, last_at: NOW - 2 * HOUR }],
          related_more: 0,
          related_docs: [{ id: 'D9', title: 'Design round 2 — how we ran it', space: 'atlas', path: 'round-2/process.md' }],
          related_docs_more: 1,
        };
      },
    };
    const s = fakeServer(ALICE, ops);
    renderAt('/c/T1');
    expect(await screen.findByRole('heading', { level: 1, name: 'How did you run design round 2?' })).toBeTruthy();
    expect(screen.getByText('Declined: Out of scope')).toBeTruthy();
    const side = screen.getByRole('button', { name: /Same subject: coder ↔ ops · 2 messages/ });
    expect(side.getAttribute('aria-expanded')).toBe('false');
    // It sits between the second message (4 h ago) and the third (1 h ago): its last message was 2 h ago.
    const order = [...document.querySelectorAll('.thread .msg, .thread .aside-conv')].map((n) => (n.classList.contains('aside-conv') ? 'side' : 'msg'));
    expect(order).toEqual(['msg', 'msg', 'side', 'msg']);
    fireEvent.click(side);
    expect(await screen.findByText('Can you copy them?')).toBeTruthy();
    expect(s.of('conversation_get').map((i) => i.thread_id)).toEqual(['T1', 'O1']);
    const rail = within(screen.getByRole('complementary', { name: 'About this conversation' }));
    expect(rail.getByRole('link', { name: /Design round 2 — how we ran it/ }).getAttribute('href')).toBe('/s/atlas/d/round-2/process.md');
    expect(rail.getByText('and 1 more')).toBeTruthy();
    expect(rail.getByRole('link', { name: /Copy of the Atlas round-2 mocks/ }).getAttribute('href')).toBe('/c/O1');
    expect(s.calls.some((c) => (c.op === 'handoff_inbox' && c.input.box === 'all') || c.op === 'read')).toBe(false);
  });

  it('a server still at 1.20 that has conversation_get (W3 added it without a version bump): the thread comes from it', async () => {
    const ops: Record<string, Handler> = {
      whoami: whoami('1.20'),
      spaces: () => ({ spaces: SPACES }),
      handoff_recipients: () => ({ recipients: [] }),
      profile_get: () => {
        throw new Error('not_found');
      },
      // The feature check asks `conversations` once (limit 1); `digest` stays unknown (not on this server).
      conversations: () => ({ threads: [] }),
      conversation_get: (i) => {
        if (i.thread_id !== 'T1') throw new Error('not_found');
        return {
          thread_id: 'T1',
          title: 'From conversation_get',
          space: 'atlas',
          participants: ['coder', 'alice'],
          participants_more: 0,
          you: 'recipient',
          messages: [{ id: 'T1', from: 'coder', to: 'alice', id_at: new Date(NOW - HOUR).toISOString(), updated_at: new Date(NOW - HOUR).toISOString(), rev: 1, title: 'From conversation_get', body: '# From conversation_get\n\nBody from the server.', truncated: false, status: 'new' }],
          related: [],
          related_more: 0,
          related_docs: [],
          related_docs_more: 0,
        };
      },
      handoff_inbox: () => ({ box: 'all', principal: 'alice', counts: {}, more: false, messages: T }),
      read: (i) => ({ doc: { id: i.id }, revision: {}, content: `# x\n\nFallback body of ${String(i.id)}.`, encoding: 'utf8', truncated: false }),
    };
    const s = fakeServer(ALICE, ops);
    renderAt('/c/T1');
    expect(await screen.findByRole('heading', { level: 1, name: 'From conversation_get' })).toBeTruthy();
    // The body comes as the message document; its `# subject` heading is not repeated under the title.
    expect(screen.getByText('Body from the server.')).toBeTruthy();
    expect(screen.queryByText(/# From conversation_get/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Reply' })).toBeTruthy();
    expect(s.of('conversations')).toEqual([{ limit: 1 }]);
    expect(s.of('conversation_get')[0]).toMatchObject({ thread_id: 'T1', limit: 50 });
    // No fallback: neither the listed mail nor the bodies one by one.
    expect(s.calls.some((c) => (c.op === 'handoff_inbox' && c.input.box === 'all') || c.op === 'read')).toBe(false);
  });

  it('a 1.20 server without conversations: one feature check, then the fallback (no conversation_get)', async () => {
    const s = fakeServer(ALICE, fallbackOps('alice', T));
    renderAt('/c/T1');
    expect(await screen.findByRole('heading', { level: 1, name: 'How did you run design round 2?' })).toBeTruthy();
    expect(s.of('conversations')).toEqual([{ limit: 1 }]);
    expect(s.of('conversation_get')).toEqual([]);
    expect(s.of('read').map((i) => i.id)).toEqual(['T1', 'T2', 'T3']);
  });

  it('a message id opens its thread (mail events link messages); an unknown id is not found', async () => {
    const ops: Record<string, Handler> = {
      whoami: whoami('1.22'),
      spaces: () => ({ spaces: SPACES }),
      handoff_recipients: () => ({ recipients: [] }),
      conversation_get: (i) => {
        if (i.id === 'T2') return { thread_id: 'T1', title: 'Found by message', space: 'atlas', participants: ['coder', 'alice'], participants_more: 0, you: 'recipient', messages: [{ id: 'T2', from: 'coder', to: 'alice', id_at: NOW - HOUR, updated_at: NOW - HOUR, rev: 1, title: 'x', body: 'Hello.', truncated: false, status: 'new' }], related: [], related_more: 0, related_docs: [], related_docs_more: 0 };
        throw new Error('not_found');
      },
    };
    fakeServer(ALICE, ops);
    renderAt('/c/T2');
    expect(await screen.findByRole('heading', { level: 1, name: 'Found by message' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reply' })).toBeTruthy();
    cleanup();
    fakeServer(ALICE, ops);
    renderAt('/c/NOPE');
    expect(await screen.findByText('Not found.')).toBeTruthy();
  });
});
