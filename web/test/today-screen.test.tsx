// Today (spec §6, §7; W7) on a fake server: the `today` op when the server has it (contract ≥ 1.21) and the fallback
// over the 1.20 ops; the order and the folding; acts in place (Done, Reply, Send and mark done, suggestions, Accept,
// Reject with a note) and their failures; the keys j/k · Enter · r · e · a · x · Esc; the quiet state and first run.
// The successors of the Inbox assertions about mail waiting for you are marked “(inbox successor)”.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import type { TodayItem, TodayOut } from '../src/api/today';
import type { ChangeItem, HandoffMessage, Proposal } from '../src/api/types';
import { App } from '../src/App';

const NOW = Date.now();
const H = 3_600_000;
const D = 24 * H;
const iso = (ago: number) => new Date(NOW - ago).toISOString();
type Session = { name: string; kind: string; trust: string; role: string; admin: boolean };
const ALEX: Session = { name: 'alex', kind: 'human', trust: 'admin', role: 'superadmin', admin: true };
const CAROL: Session = { name: 'carol', kind: 'human', trust: 'trusted', role: 'member', admin: false };

function msg(id: string, over: Partial<HandoffMessage> & { due_at?: string; options?: string[] } = {}): HandoffMessage {
  return {
    id,
    space: 'proj-hive',
    canonical_space: 'proj-hive',
    path: `alex/${id}.md`,
    title: `Message ${id}`,
    from: 'ops',
    to: 'alex',
    status: 'new',
    rev: 1,
    content_rev: 1,
    thread_id: id,
    reply_to: null,
    created_at: iso(2 * H),
    changed_at: iso(2 * H),
    age: '2h',
    received_rev: null,
    received_at: null,
    resolution: null,
    resolved_at: null,
    resolved_by: null,
    note: null,
    snippet: `Snippet of ${id}`,
    ...over,
  };
}

function proposal(id: string, over: Partial<Proposal> = {}): Proposal {
  return {
    id,
    space: 'shared',
    path: 'notes/plan.md',
    doc_id: `DOC${id}`,
    base_rev: 3,
    content_hash: 'h',
    size: 20,
    message: 'refine the plan',
    author: { name: 'archivist', kind: 'agent', trust: 'trusted' },
    status: 'open',
    created_at: iso(H),
    human_required: false,
    ...over,
  };
}

const item = (id: string, over: Partial<TodayItem> = {}): TodayItem => ({
  kind: 'message',
  id,
  bucket: 'messages',
  t: NOW - H,
  age_ms: H,
  old: false,
  title: `Title ${id}`,
  space: 'proj-hive',
  from: 'ops',
  status: 'new',
  rev: 1,
  ...over,
});

const SPACES = [
  { slug: 'proj-hive', name: 'Hive', description: '', role: 'admin', review_mode: 'off', executable: false, protected_paths: [] },
  { slug: 'shared', name: 'Shared', description: '', role: 'admin', review_mode: 'off', executable: false, protected_paths: [] },
  { slug: 'dora-mail', name: 'Dora mail', description: '', role: 'guest', review_mode: 'off', executable: false, protected_paths: [] },
];

class Fail {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {}
}

type Ops = Record<string, (i: Record<string, unknown>) => unknown>;

function server(opts: { session?: Session; messages?: HandoffMessage[]; proposals?: Proposal[]; activity?: ChangeItem[]; ops?: Ops; contract?: string } = {}) {
  const messages = opts.messages ?? [];
  const proposals = opts.proposals ?? [];
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const me = (opts.session ?? ALEX).name;
  const ops: Ops = {
    spaces: () => ({ spaces: SPACES }),
    list: () => ({ entries: [] }),
    ...(opts.contract ? { whoami: () => ({ contract_version: opts.contract, server_version: 'x', principal: { id: 'P', name: me, kind: 'human', trust: 'admin' }, spaces: [] }) } : {}),
    handoff_inbox: (i) => {
      const xs = messages.filter((m) => (i.box === 'in' ? m.to === me : true) && (i.include_done || (m.status !== 'done' && m.status !== 'declined')));
      const counts = { new: 0, updated: 0, received: 0, done: 0, declined: 0 };
      for (const m of xs) counts[m.status]++;
      return { box: i.box ?? 'in', principal: me, counts, messages: xs.map((m) => ({ ...m })), more: false };
    },
    proposal_list: (i) => ({ proposals: proposals.filter((p) => !i.status || p.status === i.status) }),
    proposal_get: (i) => {
      const p = proposals.find((x) => x.id === i.id);
      if (!p) throw new Fail(404, 'not_found');
      return { proposal: p, content: 'new\n', diff: '--- a\n+++ b\n@@ -1,2 +1,2 @@\n keep\n-old line\n+new line\n', stale: false };
    },
    read: (i) => ({ doc: { id: i.id, space: 'shared', path: 'notes/plan.md', title: i.id === 'DOCP1' ? 'Notes for agents' : undefined, rev: 3, kind: 'text' } }),
    activity: () => ({ items: opts.activity ?? [] }),
    handoff_ack: (i) => {
      const m = messages.find((x) => x.id === i.id);
      if (!m) throw new Fail(404, 'not_found');
      if (i.expected_rev !== m.rev) throw new Fail(409, 'conflict');
      m.status = i.status as HandoffMessage['status'];
      if (i.status === 'done') m.resolution = 'done';
      return { message: m, already: false };
    },
    handoff_send: (i) => {
      const m = msg(`S${messages.length}`, { from: me, to: String(i.to), title: String(i.title), reply_to: String(i.reply_to ?? '') || null });
      messages.push(m);
      return { message: m, doc: {} };
    },
    proposal_decide: (i) => {
      const p = proposals.find((x) => x.id === i.id)!;
      p.status = i.decision === 'accept' ? 'accepted' : 'rejected';
      return { proposal: { ...p, result_rev: 4 }, ...(i.decision === 'accept' ? { doc: { id: p.doc_id, space: p.space, path: p.path, rev: 4 } } : {}) };
    },
    ...opts.ops,
  };
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (f: Fail) => new Response(JSON.stringify({ ok: false, error: { code: f.code, message: f.code, retryable: false, details: f.details } }), { status: f.status });
  setFetch((async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: opts.session ?? ALEX });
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
  }) as unknown as typeof fetch);
  return { messages, proposals, calls, of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input) };
}

function Where() {
  const l = useLocation();
  return <span hidden data-testid="location">{l.pathname + l.search}</span>;
}
const where = () => screen.getByTestId('location').textContent;

function renderAt(path = '/') {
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const list = () => screen.findByRole('list', { name: 'Waiting for you' });
/** The waiting rows (not receipts, sub-headings or folding rows), in order. */
const rows = (l: HTMLElement) => Array.from(l.querySelectorAll<HTMLElement>(':scope > li.w:not(.receipt):not(.today-more)'));
const rowOf = (l: HTMLElement, title: string) => rows(l).find((r) => r.textContent?.includes(title))!;
const press = (key: string, target: Element | Document = document) => fireEvent.keyDown(target, { key });

describe('Today on the 1.20 ops (fallback)', () => {
  it('lists open mail to me, proposals by others and the old unsorted notes in §6.2 order, with the count and its parts', async () => {
    const s = server({
      messages: [
        msg('M1', { title: 'Newer question', changed_at: iso(H) }),
        msg('M2', { title: 'Older question', changed_at: iso(5 * H), status: 'received' }),
        msg('DUE', { title: 'Deploy today?', changed_at: iso(30 * H), due_at: new Date(NOW + 2 * H).toISOString() }),
        msg('OLD', { title: 'Old ask', changed_at: iso(20 * D) }),
        msg('DONE', { title: 'Finished', status: 'done', resolution: 'done' }),
        msg('GUEST', { title: 'Guest mail', space: 'dora-mail', canonical_space: 'dora-mail' }),
        msg('OTHERS', { title: 'Between agents', to: 'coder' }),
      ],
      proposals: [proposal('P1'), proposal('MINE', { author: { name: 'alex', kind: 'human', trust: 'admin' } })],
      ops: {
        curation_unsorted_list: () => ({ items: [], spaces: [{ space: 'shared', count: 3, oldest: { age_days: 27, created_at: iso(27 * D), path: 'unsorted/a.md', id: 'U' } }], totals: { items: 3, older_than_14d: 3 } }),
      },
    });
    renderAt('/');
    const l = await list();
    await waitFor(() => expect(rows(l).length).toBe(6));
    // Due soon · messages newest first · proposals · old · unsorted (spec §6.2).
    expect(rows(l).map((r) => r.querySelector('.w-title')!.textContent)).toEqual([
      expect.stringContaining('Deploy today?'),
      'Newer question',
      'Older question',
      'Notes for agents',
      'Old ask',
      '3 unsorted notes older than 14 days',
    ]);
    expect(within(l).getByText('Still open and getting old')).toBeTruthy();
    // Received is still waiting; done mail, mail between others, my own proposal and Guest-space mail are not here.
    for (const gone of ['Finished', 'Between agents', 'Guest mail']) expect(within(l).queryByText(gone)).toBeNull();
    expect(within(rowOf(l, 'Notes for agents')).getByRole('link', { name: 'Open document' }).getAttribute('href')).toBe('/proposals/P1');
    const head = screen.getByRole('heading', { level: 2, name: 'Waiting for you' }).parentElement!;
    expect(head.textContent).toContain('6');
    // The unsorted row counts as one, as in the total (spec §6.3: “6 messages · 2 proposals · 1 to sort” = 9).
    expect(head.textContent).toContain('4 messages · 1 proposal · 1 to sort');
    // (inbox successor) a row shows who, the subject, the start of the text and the age.
    const r = rowOf(l, 'Newer question');
    expect(r.textContent).toContain('ops');
    expect(r.textContent).toContain('asks you · Hive');
    expect(r.textContent).toContain('Snippet of M1');
    expect(r.textContent).toContain('1 h');
    // The due Tag and the inline diff (≤ 6 changed lines).
    expect(within(rowOf(l, 'Deploy today?')).getByText(/^due (today|tomorrow) \d\d:\d\d$/)).toBeTruthy();
    expect(within(rowOf(l, 'Notes for agents')).getByRole('group', { name: 'Proposed change' }).textContent).toContain('new line');
    // The lede counts in words; the fallback has no visit marker: "In the last 7 days".
    expect(screen.getByText('Six things wait for you')).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 2, name: 'In the last 7 days' })).toBeTruthy();
    expect(s.of('today')).toEqual([]);
    // (inbox successor) Today never acknowledges anything on its own: no `received` ack from the list.
    await new Promise((x) => setTimeout(x, 30));
    expect(s.of('handoff_ack')).toEqual([]);
  });

  it('Done acks the revision on screen and leaves a receipt; a message changed meanwhile stays with an error (inbox successor)', async () => {
    const s = server({ messages: [msg('A', { title: 'Budget?', rev: 2 }), msg('B', { title: 'Lunch?', rev: 1 })] });
    renderAt('/');
    const l = await list();
    fireEvent.click(within(await waitFor(() => rowOf(l, 'Budget?'))).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(s.of('handoff_ack')).toEqual([expect.objectContaining({ id: 'A', expected_rev: 2, status: 'done', request_id: expect.stringMatching(/^ui-/) })]));
    const receipt = await within(l).findByRole('status');
    expect(receipt.textContent).toContain('Done · Budget?');
    expect(receipt.textContent).toContain('ops sees it in its outbox');
    // B changed on the server after the screen loaded: the ack with the old revision is refused, the row stays.
    s.messages.find((m) => m.id === 'B')!.rev = 5;
    fireEvent.click(within(rowOf(l, 'Lunch?')).getByRole('button', { name: 'Done' }));
    expect(await within(l).findByText('The message changed meanwhile: open it to see the new version.')).toBeTruthy();
    expect(rowOf(l, 'Lunch?')).toBeTruthy();
  });

  it('Reply → Send and mark done: send with reply_to and a request_id, then the ack; a failed ack never resends', async () => {
    const s = server({ messages: [msg('A', { title: 'Deploy?', rev: 3 })] });
    renderAt('/');
    const l = await list();
    fireEvent.click(within(await waitFor(() => rowOf(l, 'Deploy?'))).getByRole('button', { name: 'Reply' }));
    const box = within(l).getByLabelText('Reply to ops');
    // Empty: Send disabled.
    expect((within(l).getByRole('button', { name: 'Send and mark done' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: 'Go ahead.' } });
    // The ack fails once (another device changed the message).
    const orig = s.messages[0]!;
    orig.rev = 4;
    fireEvent.click(within(l).getByRole('button', { name: 'Send and mark done' }));
    await waitFor(() => expect(s.of('handoff_send')).toEqual([{ to: 'ops', title: 'Re: Deploy?', body: 'Go ahead.', reply_to: 'A', request_id: expect.stringMatching(/^ui-/) }]));
    expect(await within(l).findByText('Reply sent; marking done failed')).toBeTruthy();
    expect(s.of('handoff_ack')).toEqual([expect.objectContaining({ id: 'A', expected_rev: 3, status: 'done' })]);
    // Retry: only the ack again, never a second send.
    orig.rev = 3;
    fireEvent.click(within(l).getByRole('button', { name: 'Retry' }));
    expect((await within(l).findByRole('status')).textContent).toContain('Replied and done · Deploy?');
    expect(s.of('handoff_send')).toHaveLength(1);
    expect(s.of('handoff_ack')).toHaveLength(2);
  });

  it('Send only keeps the row open (no ack); suggestions answer and mark done in one click', async () => {
    const s = server({ messages: [msg('A', { title: 'Cancel streaming?', options: ['Да', 'Нет'] }), msg('B', { title: 'Plain question' })] });
    renderAt('/');
    const l = await list();
    const row = await waitFor(() => rowOf(l, 'Plain question'));
    fireEvent.click(within(row).getByRole('button', { name: 'Reply' }));
    fireEvent.change(within(l).getByLabelText('Reply to ops'), { target: { value: 'Later.' } });
    fireEvent.click(within(l).getByRole('button', { name: 'Send' }));
    expect(await within(l).findByText('Reply sent; the message stays open until you mark it done.')).toBeTruthy();
    expect(s.of('handoff_send')).toEqual([expect.objectContaining({ reply_to: 'B', body: 'Later.' })]);
    expect(s.of('handoff_ack')).toEqual([]);
    expect(rowOf(l, 'Plain question')).toBeTruthy();
    // Options are buttons on the row: a click sends that text and marks done.
    fireEvent.click(within(rowOf(l, 'Cancel streaming?')).getByRole('button', { name: 'Да' }));
    await waitFor(() => expect(s.of('handoff_ack')).toEqual([expect.objectContaining({ id: 'A', status: 'done' })]));
    expect(s.of('handoff_send').at(-1)).toMatchObject({ reply_to: 'A', body: 'Да' });
  });

  it('Accept and Reject in place: decide without expected_rev; Reject asks for an optional note; a stale proposal says to review again', async () => {
    const s = server({
      proposals: [proposal('P1'), proposal('P2', { path: 'glossary.md', created_at: iso(2 * H) }), proposal('P3', { path: 'stale.md', created_at: iso(3 * H) })],
      ops: {
        proposal_decide: (i) => {
          if (i.id === 'P3') throw new Fail(409, 'conflict', { reason: 'stale_proposal' });
          const p = s.proposals.find((x) => x.id === i.id)!;
          p.status = i.decision === 'accept' ? 'accepted' : 'rejected';
          return { proposal: { ...p, result_rev: 7 }, ...(i.decision === 'accept' ? { doc: { id: p.doc_id, rev: 7 } } : {}) };
        },
      },
    });
    renderAt('/');
    const l = await list();
    fireEvent.click(within(await waitFor(() => rowOf(l, 'Notes for agents'))).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(s.of('proposal_decide')[0]).toEqual({ id: 'P1', decision: 'accept', request_id: expect.stringMatching(/^ui-/) }));
    expect((await within(l).findByRole('status')).textContent).toContain('Accepted · Notes for agents · written as revision 7 of Notes for agents');
    fireEvent.click(within(rowOf(l, 'glossary')).getByRole('button', { name: 'Reject' }));
    fireEvent.change(within(l).getByLabelText('Why reject “glossary”'), { target: { value: 'covered elsewhere' } });
    fireEvent.click(within(rowOf(l, 'glossary')).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(s.of('proposal_decide')[1]).toMatchObject({ id: 'P2', decision: 'reject', note: 'covered elsewhere' }));
    fireEvent.click(within(rowOf(l, 'stale')).getByRole('button', { name: 'Accept' }));
    expect(await within(rowOf(l, 'stale')).findByText('The document changed since; review again.')).toBeTruthy();
  });

  it('keys: j/k select, Enter opens, r replies, Esc closes, e marks done, a accepts, x asks for the reject note; typing is not a key', async () => {
    const s = server({ messages: [msg('A', { title: 'First', changed_at: iso(H) }), msg('B', { title: 'Second', changed_at: iso(2 * H) })], proposals: [proposal('P1', { created_at: iso(3 * H) })] });
    renderAt('/');
    const l = await list();
    await waitFor(() => expect(rows(l)).toHaveLength(3));
    const current = () => rows(l).findIndex((r) => r.getAttribute('aria-current') === 'true');
    expect(current()).toBe(-1);
    press('j');
    expect(current()).toBe(0);
    press('j');
    press('j');
    press('j');
    expect(current()).toBe(2);
    press('k');
    expect(current()).toBe(1);
    // r opens the composer under the selected row; typing j there is text; Esc closes it.
    press('r');
    const box = within(rowOf(l, 'Second')).getByLabelText('Reply to ops');
    press('j', box);
    expect(current()).toBe(1);
    press('Escape');
    await waitFor(() => expect(within(l).queryByLabelText('Reply to ops')).toBeNull());
    // e: done with the revision on screen.
    press('e');
    await waitFor(() => expect(s.of('handoff_ack')).toEqual([expect.objectContaining({ id: 'B', expected_rev: 1, status: 'done' })]));
    // x on the proposal opens the note, a accepts.
    press('j');
    await waitFor(() => expect(rows(l)[current()]?.textContent).toContain('Notes for agents'));
    press('x');
    expect(within(l).getByLabelText('Why reject “Notes for agents”')).toBeTruthy();
    press('Escape', within(l).getByLabelText('Why reject “Notes for agents”'));
    press('a');
    await waitFor(() => expect(s.of('proposal_decide')).toEqual([expect.objectContaining({ id: 'P1', decision: 'accept' })]));
    // Enter opens the selected row: a message opens in the Inbox with its conversation.
    press('k');
    press('k');
    await waitFor(() => expect(rows(l)[current()]?.textContent).toContain('First'));
    press('Enter');
    await waitFor(() => expect(where()).toBe('/inbox/A'));
  });

  it('folds: at most 20 rows of buckets 1–3 (“Show n more”), at most 5 old rows (“n more getting old”)', async () => {
    server({
      messages: [
        ...Array.from({ length: 23 }, (_, i) => msg(`N${String(i).padStart(2, '0')}`, { title: `New ${i}`, changed_at: iso((i + 1) * 60_000) })),
        ...Array.from({ length: 7 }, (_, i) => msg(`O${i}`, { title: `Old ${i}`, changed_at: iso((15 + i) * D) })),
      ],
    });
    renderAt('/');
    const l = await list();
    await waitFor(() => expect(rows(l)).toHaveLength(25));
    fireEvent.click(within(l).getByRole('button', { name: 'Show 3 more' }));
    await waitFor(() => expect(rows(l)).toHaveLength(28));
    fireEvent.click(within(l).getByRole('button', { name: '2 more getting old' }));
    await waitFor(() => expect(rows(l)).toHaveLength(30));
    // An old row is one line with Reply and Done; it opens to its full form while you reply.
    const old = rowOf(l, 'Old 0');
    expect(old.className).toContain('compact');
    expect(within(old).getByRole('button', { name: 'Done' })).toBeTruthy();
    fireEvent.click(within(old).getByRole('button', { name: 'Reply' }));
    expect(await within(l).findByLabelText('Reply to ops')).toBeTruthy();
  });
});

describe('Today on the `today` op (contract ≥ 1.21)', () => {
  const page = (over: Partial<TodayOut> = {}): TodayOut => ({
    now: NOW,
    visit: { visit_at: NOW, prev_visit_at: NOW - 60_000 },
    counts: { messages: 2, proposals: 1, unsorted: 0, total: 3, new_since_visit: 2 },
    items: [
      // The server's order is kept as is (the client never re-ranks, div #28): the proposal first here.
      item('P1', { kind: 'proposal', bucket: 'proposals', title: 'Server first', from: 'atlas-lead', proposal: { path: 'AGENTS.md', doc_id: 'D', human_required: true, stale: false, diff_lines: ['-old', '+new'] } }),
      item('M1', { title: 'Deploy?', due_at: NOW + 60_000, options: ['Go ahead'] }),
      item('M2', { title: 'Other' }),
    ],
    handled_week: { messages: 0, proposals: 0 },
    ...over,
  });

  it('calls today with mark_visit and tz once, shows its items in its order, its count and the lede; refreshes do not mark', async () => {
    const s = server({ contract: '1.21', messages: [msg('M2', { title: 'Other' })], ops: { today: () => page() } });
    renderAt('/');
    const l = await list();
    await waitFor(() => expect(rows(l)).toHaveLength(3));
    expect(rows(l).map((r) => r.querySelector('.w-title')!.textContent)).toEqual(['Server first', expect.stringContaining('Deploy?'), 'Other']);
    expect(s.of('today')[0]).toEqual({ mark_visit: true, tz: expect.any(String), limit: 50 });
    expect(s.of('handoff_inbox').filter((i) => i.include_done)).toEqual([]);
    expect(screen.getByText('Three things wait for you')).toBeTruthy();
    expect(screen.getByText(/, two of them new since \d\d:\d\d\. One has a deadline: Deploy\? (at \d\d:\d\d today|on \w+)\./)).toBeTruthy();
    expect(screen.getByText(/^Last visit:/)).toBeTruthy();
    expect(await screen.findByRole('heading', { level: 2, name: /^Since \d\d:\d\d$/ })).toBeTruthy();
    expect(within(rowOf(l, 'Server first')).getByText('Needs you: only a person can accept this change.')).toBeTruthy();
    // After an act the list is fetched again, without mark_visit.
    fireEvent.click(within(rowOf(l, 'Other')).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(s.of('today').length).toBeGreaterThanOrEqual(2));
    expect(s.of('today').slice(1).every((i) => i.mark_visit === undefined)).toBe(true);
  });

  it('rules that wait: approved on the row only when the whole change is on it (contract 1.28)', async () => {
    const s = server({
      contract: '1.28',
      ops: {
        today: () =>
          page({
            counts: { messages: 0, proposals: 0, rules: 4, unsorted: 0, total: 4, new_since_visit: 0 },
            items: [
              item('R1', { kind: 'rules', bucket: 'proposals', title: 'Hive rules', from: 'ferry-bot', space: 'proj-hive', rules: { path: 'AGENTS.md', rev: 5, content_hash: 'h5', in_force_rev: 3, diff_lines: ['-old', '+new'] } }),
              item('R2', { kind: 'rules', bucket: 'proposals', title: 'Long change', from: 'ferry-bot', space: 'proj-hive', rules: { path: 'AGENTS.md', rev: 9, content_hash: 'h9', in_force_rev: 9 } }),
              item('R3', { kind: 'rules', bucket: 'proposals', title: 'New file', from: 'ferry-bot', space: 'proj-hive', rules: { path: 'AGENTS.md', rev: 1, content_hash: 'h1', in_force_rev: null } }),
              item('R4', { kind: 'rules', bucket: 'old', old: true, title: 'Old change', from: 'ferry-bot', space: 'proj-hive', rules: { path: 'AGENTS.md', rev: 2, content_hash: 'h2', in_force_rev: 1, diff_lines: ['+unseen'] } }),
            ],
          }),
        space_rules_approve: (i) => ({ id: i.id, space: 'proj-hive', rev: i.rev }),
      },
    });
    renderAt('/');
    const l = await list();
    await waitFor(() => expect(rows(l)).toHaveLength(4));
    expect(s.of('today')[0]).toMatchObject({ rules: true });
    expect(screen.getByText('4 to approve')).toBeTruthy();
    expect(within(rowOf(l, 'Hive rules')).getByText('Agents follow revision 3 until a space admin approves this one.')).toBeTruthy();
    for (const [title, note] of [
      ['Long change', 'Agents follow this text, but no space admin has approved it.'],
      ['New file', 'Agents get no rules from this file until a space admin approves it.'],
    ] as const) {
      const row = within(rowOf(l, title));
      expect(row.getByText(note)).toBeTruthy();
      expect(row.queryByRole('button', { name: 'Approve' })).toBeNull();
      expect(row.getByRole('link', { name: 'Open document' }).getAttribute('href')).toBe('/s/proj-hive/d/AGENTS.md');
    }
    // An old row is one line without the change: the key does not approve what the row does not show.
    for (let i = 0; i < 4; i++) fireEvent.keyDown(document.body, { key: 'j' });
    expect(rowOf(l, 'Old change').getAttribute('aria-current')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'a' });
    expect(s.of('space_rules_approve')).toEqual([]);
    fireEvent.click(within(rowOf(l, 'Hive rules')).getByRole('button', { name: 'Approve' }));
    expect(await within(l).findByText(/agents now follow revision 5/)).toBeTruthy();
    expect(s.of('space_rules_approve')).toEqual([{ id: 'R1', rev: 5, content_hash: 'h5', request_id: expect.any(String) }]);
  });

  it('a proposal for a space’s rules is accepted on the row only with its whole change; an old one by no key', async () => {
    const proposal = (over: Record<string, unknown>) => ({ path: 'AGENTS.md', doc_id: 'D', human_required: false, stale: false, ...over });
    const s = server({
      contract: '1.28',
      ops: {
        today: () =>
          page({
            items: [
              item('P1', { kind: 'proposal', bucket: 'proposals', title: 'Short', from: 'ferry-bot', proposal: proposal({ diff_lines: ['+new'] }) }),
              item('P2', { kind: 'proposal', bucket: 'proposals', title: 'Long', from: 'ferry-bot', proposal: proposal({ path: 'agents.md' }) }),
              item('P3', { kind: 'proposal', bucket: 'old', old: true, title: 'Old', from: 'ferry-bot', proposal: proposal({ path: 'notes/a.md', diff_lines: ['+x'] }) }),
            ],
          }),
      },
    });
    renderAt('/');
    const l = await list();
    await waitFor(() => expect(rows(l)).toHaveLength(3));
    expect(within(rowOf(l, 'Short')).getByRole('button', { name: 'Accept' })).toBeTruthy();
    const long = within(rowOf(l, 'Long'));
    expect(long.queryByRole('button', { name: 'Accept' })).toBeNull();
    expect(long.getByText('These are the rules agents follow in this space.')).toBeTruthy();
    for (let i = 0; i < 3; i++) fireEvent.keyDown(document.body, { key: 'j' });
    expect(rowOf(l, 'Old').getAttribute('aria-current')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'a' });
    expect(s.of('proposal_decide')).toEqual([]);
  });

  it('“Show more” fetches the next page with the cursor; an unknown `today` falls back to the 1.20 ops', async () => {
    const s = server({
      contract: '1.21',
      ops: { today: (i) => (i.cursor ? page({ items: [item('M9', { title: 'Second page' })] }) : page({ next_cursor: 'c2' })) },
    });
    renderAt('/');
    const l = await list();
    fireEvent.click(await within(l).findByRole('button', { name: 'Show more' }));
    expect(await within(l).findByText('Second page')).toBeTruthy();
    expect(s.of('today').at(-1)).toMatchObject({ cursor: 'c2' });
    cleanup();
    const s2 = server({ contract: '1.21', messages: [msg('A', { title: 'From the inbox' })] });
    renderAt('/');
    expect(await within(await list()).findByText('From the inbox')).toBeTruthy();
    expect(s2.of('today')).toHaveLength(1);
    expect(s2.of('handoff_inbox')).toContainEqual({ box: 'in', include_done: true });
  });

  it('quiet state: “Waiting for you 0”, this week’s handled count and the last one, Continue reading and Open between agents', async () => {
    const s = server({
      contract: '1.22',
      ops: {
        today: () =>
          page({
            items: [],
            counts: { messages: 0, proposals: 0, unsorted: 0, total: 0, new_since_visit: 0 },
            handled_week: { messages: 6, proposals: 2, last: { kind: 'proposal', id: 'P', title: 'Add Metric C', decision: 'rejected', at: NOW - H } },
          }),
        digest: () => ({ days: [] }),
        recents: () => ({ items: [{ doc: { id: 'D1', space: 'proj-hive', path: 'backlog.md', title: 'Backlog', rev: 40, updated_at: NOW }, read_rev: 37, read_at: NOW - D, new_revisions: 3 }] }),
        conversations: () => ({ threads: [{ thread_id: 'T1', title: 'Webhook retries', space: 'handoff', participants: ['ferry-bot', 'coder'], count: 1, last_at: NOW - 5 * D, last_from: 'ferry-bot', snippet: '', state: 'waiting', waiting_on: 'coder', waiting_since: NOW - 5 * D, related: [], related_more: 0 }] }),
      },
    });
    renderAt('/');
    const head = (await screen.findByRole('heading', { level: 2, name: 'Waiting for you' })).parentElement!;
    await waitFor(() => expect(head.textContent).toContain('0'));
    expect(await screen.findByText('Nothing is waiting for you')).toBeTruthy();
    expect(screen.getByText(/This week you answered 6 messages and decided 2 proposals\. The last one:/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Show handled' }).getAttribute('href')).toBe('/activity?actor=me');
    expect(screen.getByText(/^A quiet (morning|afternoon|evening): /)).toBeTruthy();
    expect(await screen.findByText('3 new revisions since you read it')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Webhook retries/ }).getAttribute('href')).toBe('/c/T1');
    expect(screen.getByText('not answered · 5 d')).toBeTruthy();
    expect(s.of('conversations')[0]).toMatchObject({ state: 'waiting', exclude_waiting_on_me: true });
    expect(screen.queryByRole('list', { name: 'Waiting for you' })).toBeNull();
  });
});

describe('first run', () => {
  it('nothing waits and nothing happened: the first-run card, Connect an agent for admins, Open Library otherwise', async () => {
    server();
    renderAt('/');
    expect(await screen.findByText('Brain is ready. Agents’ work and questions for you will show up here.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Connect an agent' }).getAttribute('href')).toBe('/manage/connect');
    cleanup();
    server({ session: CAROL });
    renderAt('/');
    expect(await screen.findByRole('link', { name: 'Open Library' })).toBeTruthy();
  });

  it('activity in the window: no first-run card; events in sentences, an agent in Agent activity, the document in Changed documents', async () => {
    const author = { name: 'ferry-bot', kind: 'agent' as const, trust: 'trusted' as const };
    const change = (n: number, over: Partial<ChangeItem> = {}): ChangeItem => ({
      rev: n,
      kind: 'update',
      author,
      via: 'mcp',
      message: 'm',
      created_at: iso(n * H),
      size: 1,
      content_hash: 'h',
      purged: false,
      attention: false,
      doc: { id: 'D1', space: 'shared', path: 'backup.md', title: 'Backup and restore' },
      ...over,
    });
    server({ activity: [change(1, { attention: true }), change(2, { kind: 'create' })] });
    renderAt('/');
    const since = await screen.findByRole('region', { name: 'In the last 7 days' });
    expect(await within(since).findByText('edited in Shared.')).toBeTruthy();
    expect(within(since).getAllByRole('link', { name: 'Backup and restore' })[0]!.getAttribute('href')).toBe('/s/shared/d/backup.md');
    const rail = screen.getByRole('complementary', { name: 'Changes and agent activity' });
    const changed = within(rail).getByRole('region', { name: 'Changed documents' });
    expect(within(changed).getByRole('link', { name: /Backup and restore/ }).textContent).toContain('flagged');
    expect(within(rail).getAllByText('ferry-bot').length).toBeGreaterThan(0);
    expect(screen.queryByText('Brain is ready. Agents’ work and questions for you will show up here.')).toBeNull();
    expect(screen.getByText(/A quiet (morning|afternoon|evening): /)).toBeTruthy();
  });
});

describe('“Since your last visit” notes', () => {
  // 0.5.0 acceptance: every digest row showed its raw note arguments (“1 · 0 · 1796387710734”: counts and an epoch ms).
  it('a mail note is words (“1 message sent”), never the raw template arguments; an unknown note code shows nothing', async () => {
    const at = NOW - H;
    server({
      contract: '1.22',
      ops: {
        today: () => ({ now: NOW, visit: { visit_at: NOW, prev_visit_at: null }, counts: { messages: 0, proposals: 0, unsorted: 0, total: 0, new_since_visit: 0 }, items: [], handled_week: { messages: 0, proposals: 0 } }),
        digest: (i) =>
          i.per_actor
            ? { days: [] }
            : {
                days: [
                  {
                    date: new Date(at).toISOString().slice(0, 10),
                    events: [
                      { id: 'e1', actor: { name: 'coder' }, verb: 'mail.thread', objects: [{ kind: 'message', id: 'M1', title: 'Deploy notes', space: 'proj-hive' }], objects_more: 0, space: 'proj-hive', count: 1, first_at: at, last_at: at, routine: false, flagged: false, note: { code: 'mail.thread', args: ['1', '0', String(at)] } },
                      { id: 'e2', actor: { name: 'ops', kind: 'agent' }, verb: 'doc.edited', objects: [{ kind: 'doc', id: 'D1', title: 'Backlog', space: 'proj-hive', path: 'backlog.md' }], objects_more: 0, space: 'proj-hive', count: 1, first_at: at, last_at: at, routine: false, flagged: false, note: { code: 'future.code', args: ['7', '8'] } },
                      { id: 'e3', actor: { name: 'ops', kind: 'agent' }, verb: 'mail.thread', objects: [{ kind: 'message', id: 'M2', title: 'Long thread', space: 'proj-hive' }], objects_more: 0, space: 'proj-hive', count: 4, first_at: at - H, last_at: at, routine: false, flagged: false, note: { code: 'mail.thread', args: ['4', '3', String(at)] } },
                    ],
                  },
                ],
              },
        recents: () => ({ items: [] }),
        conversations: () => ({ threads: [] }),
      },
    });
    renderAt('/');
    const since = await screen.findByRole('region', { name: 'In the last 7 days' });
    const row = (title: string) => within(since).getByRole('link', { name: title }).closest('li')!;
    await within(since).findByRole('link', { name: 'Deploy notes' });
    expect(row('Deploy notes').querySelector('.note')!.textContent).toBe('1 message sent');
    expect(row('Long thread').querySelector('.note')!.textContent).toMatch(/^4 messages sent, 3 received, until \d\d:\d\d$/);
    expect(row('Backlog').querySelector('.note')).toBeNull();
    expect(since.textContent).not.toContain(String(at));
    expect(since.textContent).not.toMatch(/\d · \d/);
  });
});

describe('a conversation in “Since your last visit”', () => {
  it('names its title once, without “Re:”, linked to the newest message; the note counts the messages', async () => {
    const at = NOW - H;
    const o = (id: string, title: string) => ({ kind: 'message', id, title, space: 'proj-hive' });
    server({
      contract: '1.22',
      ops: {
        today: () => ({ now: NOW, visit: { visit_at: NOW, prev_visit_at: null }, counts: { messages: 0, proposals: 0, unsorted: 0, total: 0, new_since_visit: 0 }, items: [], handled_week: { messages: 0, proposals: 0 } }),
        digest: (i) =>
          i.per_actor
            ? { days: [] }
            : { days: [{ date: new Date(at).toISOString().slice(0, 10), events: [{ id: 'e1', actor: { name: 'ops' }, verb: 'mail.thread', objects: [o('M3', 'Re: Design round 2?'), o('M2', 'RE: re: Design round 2?'), o('M1', 'Design round 2?'), o('M0', 'Budget')], objects_more: 3, space: 'proj-hive', count: 7, first_at: at, last_at: at, routine: false, flagged: false, note: { code: 'mail.thread', args: ['7', '0', String(at)] } }] }] },
        recents: () => ({ items: [] }),
        conversations: () => ({ threads: [] }),
      },
    });
    renderAt('/');
    const since = await screen.findByRole('region', { name: 'In the last 7 days' });
    const link = await within(since).findByRole('link', { name: 'Design round 2?' });
    const row = link.closest('li')!;
    expect(row.querySelector('p')!.textContent).toBe('ops wrote in Design round 2?, Budget.');
    expect(link.getAttribute('href')).toContain('M3');
    expect(row.querySelector('.note')!.textContent).toMatch(/^7 messages sent/);
  });
});

describe('previews are plain text', () => {
  it('a waiting message shows its snippet without markdown, compact and full rows alike', async () => {
    server({
      contract: '1.21',
      ops: {
        today: () => ({
          now: NOW,
          visit: { visit_at: NOW, prev_visit_at: null },
          counts: { messages: 2, proposals: 0, unsorted: 0, total: 2, new_since_visit: 2 },
          items: [
            item('M1', { title: 'Deployed', snippet: 'Brain **v0.5.0** is _live_ — see [notes](n.md)' }),
            item('M2', { title: 'Old one', bucket: 'old', old: true, t: NOW - 20 * D, age_ms: 20 * D, snippet: '**Still** open?' }),
          ],
          handled_week: { messages: 0, proposals: 0 },
        }),
      },
    });
    renderAt('/');
    const l = await list();
    await waitFor(() => expect(rows(l)).toHaveLength(2));
    expect(rowOf(l, 'Deployed').textContent).toContain('Brain v0.5.0 is live — see notes');
    expect(rowOf(l, 'Old one').textContent).toContain('“Still open?”');
    expect(l.textContent).not.toMatch(/\*\*|\]\(/);
  });
});

describe('names in prose', () => {
  // 0.5.0 acceptance: Today said “team-coder wrote in …” where the agent page says “Coder”.
  it('Today names principals by display name, the handle as the tooltip: digest sentences, rows, the rail', async () => {
    const at = NOW - H;
    const principals = [
      { id: '1', name: 'alex', display_name: 'Alex', kind: 'human', role: 'superadmin', trust: 'admin', admin: true, owner: null, harness: null, disabled: false, disabled_at: null, created_at: '' },
      { id: '2', name: 'team-coder', display_name: 'Coder', kind: 'agent', role: 'member', trust: 'trusted', admin: false, owner: 'alex', harness: null, disabled: false, disabled_at: null, created_at: '' },
      { id: '3', name: 'ops', display_name: 'Ops bot', kind: 'agent', role: 'member', trust: 'trusted', admin: false, owner: 'alex', harness: null, disabled: false, disabled_at: null, created_at: '' },
    ];
    const mail = { id: 'e1', actor: { name: 'team-coder' }, verb: 'mail.thread', objects: [{ kind: 'message', id: 'MX', title: 'Deploy notes', space: 'proj-hive' }], objects_more: 0, space: 'proj-hive', count: 1, first_at: at, last_at: at, routine: false, flagged: false };
    const edit = { id: 'e2', actor: { name: 'team-coder', kind: 'agent' }, verb: 'doc.edited', objects: [{ kind: 'doc', id: 'D1', title: 'Backlog', space: 'proj-hive', path: 'backlog.md' }], objects_more: 0, space: 'proj-hive', count: 1, first_at: at, last_at: at, routine: false, flagged: false };
    server({
      contract: '1.22',
      ops: {
        admin_principal_list: () => ({ principals }),
        today: () => ({ now: NOW, visit: { visit_at: NOW, prev_visit_at: null }, counts: { messages: 1, proposals: 0, unsorted: 0, total: 1, new_since_visit: 1 }, items: [item('M1', { title: 'Ready?', from: 'ops' }), item('unsorted', { kind: 'unsorted', bucket: 'unsorted', unsorted: { count: 2, oldest_days: 20, spaces: [{ slug: 'agent-coder', name: 'agent-coder', home_of: 'team-coder' }], spaces_more: 0 } })], handled_week: { messages: 0, proposals: 0 } }),
        digest: (i) => (i.per_actor ? { days: [{ date: new Date(at).toISOString().slice(0, 10), events: [edit] }] } : { days: [{ date: new Date(at).toISOString().slice(0, 10), events: [mail] }] }),
        recents: () => ({ items: [] }),
        conversations: () => ({ threads: [] }),
      },
    });
    renderAt('/');
    const since = await screen.findByRole('region', { name: 'In the last 7 days' });
    await waitFor(() => expect(since.textContent).toContain('Coder wrote in'));
    expect(since.textContent).not.toContain('team-coder');
    expect(within(since).getByText('Coder').getAttribute('title')).toBe('team-coder');
    const l = await list();
    await waitFor(() => expect(rowOf(l, 'Ready?').textContent).toContain('Ops bot asks you'));
    expect(within(rowOf(l, 'Ready?')).getByText('Ops bot').getAttribute('title')).toBe('ops');
    expect(l.textContent).toContain('in Coder’s home');
    const agents = within(screen.getByRole('region', { name: 'Agent activity' }));
    await waitFor(() => expect(agents.getByText('Coder').getAttribute('title')).toBe('team-coder'));
    expect(screen.getByRole('region', { name: 'Agent activity' }).textContent).not.toContain('team-coder');
  });
});
