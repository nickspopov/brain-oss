// Task-list checkboxes on Read: clickable only on the live head for a reader whose write commits (`read.write_route`,
// contract 1.24); a toggle writes the whole text with exactly that one marker flipped, with `expected_rev`; a conflict
// or a refusal puts the box back and says so; old revisions, proposals, Viewers and review paths get disabled boxes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';

const AGENT = { name: 'fluzer', kind: 'agent', trust: 'trusted' } as const;
const SPACES = [{ slug: 'hive', name: 'Hive', description: '', role: 'write', review_mode: 'off', executable: false, protected_paths: [] }];
const doc = (over: Record<string, unknown> = {}) => ({
  id: '01DOC',
  space: 'hive',
  path: 'days/today.md',
  kind: 'text',
  mime: 'text/markdown',
  title: 'Today',
  rev: 3,
  content_hash: 'h',
  size: 120,
  updated_at: '2026-12-10T10:00:00.000Z',
  author: AGENT,
  trust_floor: 'trusted',
  deleted: false,
  ...over,
});
const rev = (n: number) => ({ rev: n, kind: 'update', author: AGENT, via: 'mcp', message: `m${n}`, created_at: '2026-12-10T10:00:00.000Z', size: 10, content_hash: `h${n}`, purged: false, attention: false });
// Frontmatter first: the offsets of the rendered body are shifted back into the whole text.
const TEXT = '---\ntags: [day]\n---\n# Today\n\n## Done\n\n- [x] same\n- [ ] same\n- [ ] other `[ ]` thing\n\n```\n- [ ] in code\n```\n';

type Reply = { status: number; body: unknown };
function fakeServer(opts: { route?: 'commit' | 'propose'; content?: string; truncated?: boolean; write?: (input: Record<string, unknown>) => Reply } = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  let content = opts.content ?? TEXT;
  let head = 3;
  // Read marks as the server keeps them: the head of the last complete read, returned before this read moves it.
  let mark: number | undefined;
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: { name: 'nick', kind: 'human', trust: 'admin', role: 'member', admin: false } });
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    if (op === 'spaces') return ok({ spaces: SPACES });
    if (op === 'history') return ok({ revisions: [rev(head)] });
    if (op === 'read') {
      const r = typeof input.rev === 'number' ? input.rev : head;
      const marks = mark === undefined ? {} : { you_read_rev: mark, new_since_you_read: head - mark };
      if (input.format === 'full' && input.rev === undefined) mark = head;
      return ok({
        ...marks,
        doc: doc({ rev: head }),
        revision: rev(r),
        encoding: 'utf8',
        truncated: opts.truncated ?? false,
        ...(opts.route ? { write_route: opts.route } : {}),
        ...(input.format === 'full' ? { content } : {}),
      });
    }
    if (op === 'write') {
      const reply = opts.write?.(input) ?? { status: 200, body: { ok: true, result: { status: 'committed', doc: doc({ rev: head + 1 }) } } };
      if (reply.status === 200) {
        content = String(input.content);
        head++;
      }
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    }
    return new Response(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'not_found', retryable: false } }), { status: 404 });
  });
  setFetch(f as unknown as typeof fetch);
  return {
    of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input),
    /** Someone else writes a new revision. */
    agentEdit: (text: string) => {
      content = text;
      head++;
    },
  };
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const boxes = () => screen.getAllByRole('checkbox') as HTMLInputElement[];

afterEach(() => cleanup());

describe('task-list checkboxes on Read', () => {
  it('an Editor (write_route commit) toggles the second of two identical items: one marker flipped, expected_rev, a message', async () => {
    const s = fakeServer({ route: 'commit' });
    renderAt('/s/hive/d/days/today.md');
    await screen.findAllByRole('checkbox', { name: 'same' });
    expect(boxes().map((b) => [b.getAttribute('aria-label'), b.checked, b.disabled])).toEqual([
      ['same', true, false],
      ['same', false, false],
      ['other [ ] thing', false, false],
    ]);
    fireEvent.click(boxes()[1]!);
    await waitFor(() => expect(s.of('write')).toHaveLength(1));
    const w = s.of('write')[0]!;
    expect(w).toMatchObject({ space: 'hive', path: 'days/today.md', expected_rev: 3, message: 'Toggle task: same' });
    expect(w.content).toBe(TEXT.replace('- [x] same\n- [ ] same', '- [x] same\n- [x] same'));
    expect(typeof w.request_id).toBe('string');
    // The document is read again and shows the saved state; the boxes stay usable.
    await waitFor(() => expect(boxes().map((b) => b.checked)).toEqual([true, true, false]));
    expect(boxes().every((b) => !b.disabled)).toBe(true);
    fireEvent.click(boxes()[0]!);
    await waitFor(() => expect(s.of('write')).toHaveLength(2));
    expect(s.of('write')[1]).toMatchObject({ expected_rev: 4, content: TEXT.replace('- [x] same\n- [ ] same', '- [ ] same\n- [x] same') });
  });

  it('your own toggle is not "new since you read it"; a revision by someone else still is', async () => {
    const s = fakeServer({ route: 'commit' });
    renderAt('/s/hive/d/days/today.md');
    await screen.findAllByRole('checkbox', { name: 'same' });
    fireEvent.click(boxes()[1]!);
    await waitFor(() => expect(boxes().map((b) => b.checked)).toEqual([true, true, false]));
    await waitFor(() => expect(s.of('read').filter((i) => i.format === 'full').length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByText(/since you last read it/)).toBeNull();
    // Control: an agent's revision, then the next toggle fails on it and the page reloads: that one is news.
    s.agentEdit(TEXT.replace('- [ ] other', '- [x] other'));
    cleanup();
    renderAt('/s/hive/d/days/today.md');
    expect(await screen.findByText(/1 new revision since you last read it/)).toBeTruthy();
  });

  it('the message carries at most the first 60 characters of the item', async () => {
    const long = 'x'.repeat(70);
    const s = fakeServer({ route: 'commit', content: `- [ ] ${long}\n` });
    renderAt('/s/hive/d/days/today.md');
    fireEvent.click(await screen.findByRole('checkbox'));
    await waitFor(() => expect(s.of('write')).toHaveLength(1));
    expect(s.of('write')[0]!.message).toBe(`Toggle task: ${'x'.repeat(60)}`);
  });

  it('a stale rev: the box goes back, the document is reloaded and a short note says so', async () => {
    const s = fakeServer({
      route: 'commit',
      write: () => ({ status: 409, body: { ok: false, error: { code: 'conflict', message: 'Conflict', retryable: false, details: { reason: 'stale' } } } }),
    });
    renderAt('/s/hive/d/days/today.md');
    await screen.findAllByRole('checkbox', { name: 'same' });
    const reads = s.of('read').length;
    fireEvent.click(boxes()[1]!);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('The document changed in the meantime. It is reloaded; try again.'));
    expect(boxes()[1]!.checked).toBe(false);
    expect(s.of('read').length).toBeGreaterThan(reads);
  });

  it('a refused write (forbidden) puts the box back and says why', async () => {
    fakeServer({ route: 'commit', write: () => ({ status: 403, body: { ok: false, error: { code: 'forbidden', message: 'Forbidden', retryable: false } } }) });
    renderAt('/s/hive/d/days/today.md');
    await screen.findAllByRole('checkbox', { name: 'same' });
    fireEvent.click(boxes()[2]!);
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/^The checkbox was not saved: /));
    expect(boxes()[2]!.checked).toBe(false);
  });

  for (const [name, opts, url] of [
    ['a Viewer (no write_route)', {}, '/s/hive/d/days/today.md'],
    ['a review path (write_route propose)', { route: 'propose' }, '/s/hive/d/days/today.md'],
    ['an old revision (?rev=)', { route: 'commit' }, '/s/hive/d/days/today.md?rev=2'],
    ['the head opened as ?rev=<head>', { route: 'commit' }, '/s/hive/d/days/today.md?rev=3'],
    ['a proposal over the document', { route: 'commit' }, '/s/hive/d/days/today.md?proposal=01P'],
    ['a truncated body', { route: 'commit', truncated: true }, '/s/hive/d/days/today.md'],
  ] as const) {
    it(`${name}: disabled checkboxes, a click writes nothing`, async () => {
      const s = fakeServer(opts);
      renderAt(url);
      await screen.findAllByRole('checkbox', { name: 'same' });
      expect(boxes().every((b) => b.disabled)).toBe(true);
      expect(boxes().map((b) => b.checked)).toEqual([true, false, false]);
      fireEvent.click(boxes()[1]!);
      await new Promise((r) => setTimeout(r, 20));
      expect(s.of('write')).toEqual([]);
    });
  }
});
