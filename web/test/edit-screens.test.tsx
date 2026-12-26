// Screens on a fake server: editing with expected_rev, conflict, proposal, secret,
// new document, history with diff and revert, move, delete, trash, file upload.
// CodeMirror is replaced by a textarea (the real one is tested in codemirror.test.tsx).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, type InitialEntry } from 'react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setFetch, setUnauthenticatedHandler } from '../src/api/client';
import { App } from '../src/App';
import { draftsOf, dropDraftsOf, keepDraft, newDraftKey } from '../src/lib/drafts';
import { endSession } from '../src/session';

vi.mock('../src/components/CodeEditor', () => ({
  default: ({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) => (
    <textarea aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const ALICE = { name: 'alice', kind: 'human', trust: 'admin' } as const;
const AGENT = { name: 'alice-helper', kind: 'agent', trust: 'trusted' } as const;
const SPACES = [{ slug: 'handoff', name: 'Handoff', description: '', role: 'write', review_mode: 'off', executable: false, protected_paths: [] }];

const doc = (over: Record<string, unknown> = {}) => ({
  id: '01DOC',
  space: 'handoff',
  path: 'notes/plan.md',
  kind: 'text',
  mime: 'text/markdown',
  title: 'Plan',
  rev: 2,
  content_hash: 'h',
  size: 20,
  updated_at: '2026-11-14T00:00:00.000Z',
  author: AGENT,
  trust_floor: 'trusted',
  deleted: false,
  ...over,
});
const rev = (n: number, over: Record<string, unknown> = {}) => ({
  rev: n,
  kind: n === 1 ? 'create' : 'update',
  author: n === 1 ? ALICE : AGENT,
  via: n === 1 ? 'ui' : 'mcp',
  message: `m${n}`,
  created_at: `2026-11-1${n}T00:00:00.000Z`,
  size: 10,
  content_hash: `h${n}`,
  purged: false,
  attention: false,
  ...over,
});

class Fail {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {}
}

type Handler = (input: Record<string, unknown>) => unknown;
type Call = { op: string; input: Record<string, unknown>; url: string; init?: RequestInit | undefined };

function fakeServer(ops: Record<string, Handler>, opts: { put?: (url: string, body: unknown) => unknown } = {}) {
  const calls: Call[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (f: Fail) => new Response(JSON.stringify({ ok: false, error: { code: f.code, message: f.code, retryable: false, details: f.details } }), { status: f.status });
  const all: Record<string, Handler> = {
    spaces: () => ({ spaces: SPACES }),
    list: () => ({ entries: [] }),
    read: () => ({ doc: doc(), revision: rev(2), content: '# Plan\n\nline\n', encoding: 'utf8', truncated: false }),
    ...ops,
  };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/logout') return ok({ logged_out: true });
    if (url === '/api/v1/auth/session') return ok({ principal: { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true } });
    const run = async (h: () => unknown) => {
      try {
        return ok(await h());
      } catch (e) {
        if (e instanceof Fail) return fail(e);
        throw e;
      }
    };
    if (init?.method === 'PUT') {
      calls.push({ op: 'PUT', input: {}, url, init });
      return run(() => opts.put!(url, init.body));
    }
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input, url, init });
    const h = all[op];
    if (!h) return fail(new Fail(404, 'not_found'));
    return run(() => h(input));
  });
  setFetch(f as unknown as typeof fetch);
  return { calls, of: (op: string) => calls.filter((c) => c.op === op) };
}

function renderAt(...paths: InitialEntry[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: paths });
  render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { qc, router, at: () => router.state.location.pathname, state: () => router.state.location.state as unknown };
}

beforeAll(() => {
  // jsdom has <dialog> without the modal API.
  const proto = HTMLDialogElement.prototype;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto.close = function (this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const who of ['alice', 'sam']) dropDraftsOf(who);
  localStorage.clear();
});

async function editorText(): Promise<HTMLTextAreaElement> {
  return (await screen.findByLabelText('Document text')) as HTMLTextAreaElement;
}

/** The save state in the action bar. */
const barState = () => within(screen.getByRole('button', { name: 'Save' }).closest('form')!).getByRole('status').textContent;
/** The sidebar's link (the breadcrumb has one too). */
const libraryLink = () => screen.getAllByRole('link', { name: 'Library' })[0]!;

describe('editor', () => {
  it('opens the head, previews markdown, saves with expected_rev, message and request_id, then shows the document', async () => {
    let saved = false;
    const s = fakeServer({
      read: () =>
        saved
          ? { doc: doc({ rev: 3, author: ALICE }), revision: rev(3, { author: ALICE, via: 'ui' }), content: '# Plan\n\nnew line\n', encoding: 'utf8', truncated: false }
          : { doc: doc(), revision: rev(2), content: '# Plan\n\nline\n', encoding: 'utf8', truncated: false },
      write: () => ((saved = true), { status: 'committed', doc: doc({ rev: 3 }) }),
    });
    const { state } = renderAt('/s/handoff/edit/notes/plan.md');
    const ta = await editorText();
    expect(ta.value).toBe('# Plan\n\nline\n');
    expect(barState()).toBe('Saved');
    expect(screen.getByText('· from revision 2')).toBeTruthy();
    fireEvent.change(ta, { target: { value: '# Plan\n\nnew line\n' } });
    expect(barState()).toBe('Unsaved changes');
    // The preview is markdown, with no HTML from the text.
    const preview = within(screen.getByRole('region', { name: 'Preview' }));
    expect(preview.getByRole('heading', { name: 'Plan' })).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Revision message'), { target: { value: 'refined the plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved: revision 3.')).toBeTruthy();
    expect(state()).toEqual({ notice: 'saved', rev: 3 });
    const w = s.of('write')[0]!.input;
    expect(w).toMatchObject({ space: 'handoff', path: 'notes/plan.md', content: '# Plan\n\nnew line\n', expected_rev: 2, message: 'refined the plan' });
    expect(String(w.request_id)).toMatch(/^ui-/);
    expect(await screen.findByText('new line')).toBeTruthy();
  });

  it('the rules of a space: the editor says what saving does, and only that write carries the mark', async () => {
    const s = fakeServer({
      read: (i) => ({ doc: doc({ path: i.path }), revision: rev(2), content: '# Plan\n', encoding: 'utf8', truncated: false }),
      write: () => ({ status: 'committed', doc: doc({ rev: 3 }) }),
    });
    for (const [path, mark] of [['AGENTS.md', true], ['notes/plan.md', undefined]] as const) {
      renderAt(`/s/handoff/edit/${path}`);
      const ta = await editorText();
      expect(screen.queryByText(/^Agents follow this file\./) !== null).toBe(mark === true);
      fireEvent.change(ta, { target: { value: `# ${path}\n` } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(s.of('write').at(-1)?.input.path).toBe(path));
      expect(s.of('write').at(-1)!.input.rules_reviewed).toBe(mark);
      cleanup();
    }
  });

  it('the rules of a space: Preview shows the source, frontmatter included; another document is rendered', async () => {
    fakeServer({ read: (i) => ({ doc: doc({ path: i.path }), revision: rev(2), content: '---\nnote: folded away\n---\n# Plan\n', encoding: 'utf8', truncated: false }) });
    for (const [path, shown] of [['AGENTS.md', true], ['notes/plan.md', false]] as const) {
      renderAt(`/s/handoff/edit/${path}`);
      await editorText();
      fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));
      expect(screen.getByRole('region', { name: 'Preview' }).textContent!.includes('note: folded away')).toBe(shown);
      cleanup();
    }
  });

  it('conflict: shows my version, the current one and the diff; nothing auto-merges; «keep mine» saves over the current rev', async () => {
    const current = { rev: 3, content_hash: 'h3', author: AGENT, updated_at: '2026-11-14T01:00:00.000Z', content: '# Plan\n\nline\ntheirs\n' };
    let attempt = 0;
    const s = fakeServer({
      write: () => {
        attempt++;
        if (attempt === 1) throw new Fail(409, 'conflict', { reason: 'stale', current, diff: '--- a\n+++ b\n@@ -1,3 +1,4 @@\n # Plan\n \n line\n+theirs\n' });
        return { status: 'committed', doc: doc({ rev: 4 }) };
      },
    });
    renderAt('/s/handoff/edit/notes/plan.md');
    fireEvent.change(await editorText(), { target: { value: '# Plan\n\nmine\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const box = within(await screen.findByRole('region', { name: 'Conflict: nothing was saved' }));
    expect(box.getByText('The document changed while you were editing it.')).toBeTruthy();
    expect(box.getByLabelText('My version').textContent).toBe('# Plan\n\nmine\n');
    expect(box.getByLabelText('Current version').textContent).toBe(current.content);
    const diff = box.getByLabelText('Difference between the current version and mine');
    expect(within(diff).getByText('mine').className).toBe('add');
    expect(within(diff).getByText('theirs').className).toBe('del');
    // The buttons come before the long texts.
    const keep = box.getByRole('button', { name: 'Keep editing on top of revision 3' });
    expect(keep.compareDocumentPosition(diff) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box.getByLabelText('Changes since the edit started')).toBeTruthy();
    // While the conflict is open, saving is not possible.
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(box.getByRole('button', { name: 'Keep editing on top of revision 3' }));
    expect((await editorText()).value).toBe('# Plan\n\nmine\n');
    expect(screen.getByText('· from revision 3')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved: revision 4.');
    const writes = s.of('write').map((c) => c.input);
    expect(writes.map((x) => x.expected_rev)).toEqual([2, 3]);
    expect(writes[0]!.request_id).not.toBe(writes[1]!.request_id);
  });

  it('conflict: «take the current version» replaces the text and the base revision', async () => {
    const current = { rev: 5, content_hash: 'h5', author: AGENT, updated_at: '2026-11-14T01:00:00.000Z', content: 'current\n' };
    fakeServer({
      write: () => {
        throw new Fail(409, 'conflict', { reason: 'stale', current });
      },
    });
    renderAt('/s/handoff/edit/notes/plan.md');
    fireEvent.change(await editorText(), { target: { value: 'my text\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Take the current version' }));
    expect((await editorText()).value).toBe('current\n');
    expect(screen.getByText('· from revision 5')).toBeTruthy();
    expect(barState()).toBe('Saved');
  });

  it('a write that became a proposal says so and leaves the document unchanged', async () => {
    fakeServer({
      write: () => ({
        status: 'proposed',
        proposal: { id: 'P1', space: 'handoff', path: 'notes/plan.md', base_rev: 2, content_hash: 'x', size: 1, message: 'm', author: ALICE, status: 'open', created_at: 't', human_required: false },
      }),
    });
    renderAt('/s/handoff/edit/notes/plan.md');
    fireEvent.change(await editorText(), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByText(/saved as a proposal/)).textContent).toContain('P1');
  });

  it('secret_detected lists findings without the value; the human superadmin may confirm with allow_secret', async () => {
    let n = 0;
    const s = fakeServer({
      write: () => {
        if (n++ === 0) throw new Fail(422, 'secret_detected', { findings: [{ rule: 'aws-access-key', line: 3, column: 1 }] });
        return { status: 'committed', doc: doc({ rev: 3 }) };
      },
    });
    renderAt('/s/handoff/edit/notes/plan.md');
    fireEvent.change(await editorText(), { target: { value: 'AKIA…' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('aws-access-key: line 3, column 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'This is not a secret — save it (superadmin)' }));
    await screen.findByText('Saved: revision 3.');
    expect(s.of('write').map((c) => c.input.allow_secret)).toEqual([undefined, true]);
  });

  it('files and truncated documents are not edited in the browser', async () => {
    fakeServer({ read: () => ({ doc: doc({ kind: 'file', mime: 'application/pdf' }), revision: rev(2), encoding: 'base64', truncated: false }) });
    renderAt('/s/handoff/edit/notes/plan.md');
    expect(await screen.findByText(/This is a file/)).toBeTruthy();
    expect(screen.queryByLabelText('Document text')).toBeNull();
    cleanup();
    fakeServer({ read: () => ({ doc: doc(), revision: rev(2), content: 'beginning', encoding: 'utf8', truncated: true }) });
    renderAt('/s/handoff/edit/notes/plan.md');
    expect(await screen.findByText(/too large to edit in the browser/)).toBeTruthy();
  });

  it('a new document is created with expected_rev 0 at the given path; a taken path is a conflict, not an overwrite', async () => {
    let n = 0;
    const s = fakeServer({
      write: (i) => {
        if (n++ === 0) throw new Fail(409, 'conflict', { reason: 'already_exists', current: { rev: 7, content_hash: 'h', author: AGENT, updated_at: 't', content: 'theirs\n' } });
        return { status: 'committed', doc: doc({ path: String(i.path), rev: 1 }) };
      },
    });
    renderAt('/s/handoff/new?folder=notes');
    const path = (await screen.findByLabelText('Path in space Handoff')) as HTMLInputElement;
    expect(path.value).toBe('notes/');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('The path must not start or end with “/”.')).toBeTruthy();
    expect(s.of('write')).toHaveLength(0);

    fireEvent.change(path, { target: { value: 'notes/new.md' } });
    fireEvent.change(await editorText(), { target: { value: '# New\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('A document already exists at this path.')).toBeTruthy();
    fireEvent.change(path, { target: { value: 'notes/new2.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved: revision 1.');
    expect(s.of('write').map((c) => [c.input.path, c.input.expected_rev, c.input.message])).toEqual([
      ['notes/new.md', 0, 'Create notes/new.md'],
      ['notes/new2.md', 0, 'Create notes/new2.md'],
    ]);
  });
});

const EDIT = '/s/handoff/edit/notes/plan.md';
const type = async (text: string) => fireEvent.change(await editorText(), { target: { value: text } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const leaveDialog = () => screen.queryByRole('dialog', { name: 'Leave without saving?' });

describe('leaving the editor with unsaved text', () => {
  it('a link asks; Stay keeps the text, Leave goes on and the text is offered (not applied) on return', async () => {
    const s = fakeServer({ write: () => ({ status: 'committed', doc: doc({ rev: 3 }) }) });
    const { router, at } = renderAt(EDIT);
    await type('mine\n');
    fireEvent.click(libraryLink());
    expect(await screen.findByRole('dialog', { name: 'Leave without saving?' })).toBeTruthy();
    expect(screen.getByText(/This browser keeps it for 14 days/)).toBeTruthy();
    click('Stay');
    await waitFor(() => expect(leaveDialog()).toBeNull());
    expect(at()).toBe(EDIT);
    expect((await editorText()).value).toBe('mine\n');

    fireEvent.click(screen.getByRole('link', { name: 'Close' }));
    await screen.findByRole('dialog', { name: 'Leave without saving?' });
    click('Leave without saving');
    await waitFor(() => expect(at()).toBe('/s/handoff/d/notes/plan.md'));

    await act(() => router.navigate(EDIT));
    expect((await editorText()).value).toBe('# Plan\n\nline\n');
    expect(screen.getByText(/^Restore your unsaved text from \d\d:\d\d\?$/)).toBeTruthy();
    click('Restore');
    expect((await editorText()).value).toBe('mine\n');
    expect(screen.queryByText(/^Restore your unsaved text/)).toBeNull();
    click('Save');
    await screen.findByText('Saved: revision 3.');
    expect(s.of('write')[0]!.input).toMatchObject({ content: 'mine\n', expected_rev: 2 });
    expect(draftsOf('alice')).toEqual([]);
  });

  it('Back is guarded; unchanged text, a changed-back text and a jump inside the page are not', async () => {
    fakeServer({});
    const { router, at } = renderAt('/library', EDIT);
    await type('mine\n');
    await act(() => router.navigate(-1));
    expect(leaveDialog()).toBeTruthy();
    expect(at()).toBe(EDIT);
    click('Stay');
    await waitFor(() => expect(leaveDialog()).toBeNull());
    await act(() => router.navigate(`${EDIT}#part`));
    expect(leaveDialog()).toBeNull();
    await type('# Plan\n\nline\n');
    expect(draftsOf('alice')).toEqual([]);
    await act(() => router.navigate('/library'));
    expect(leaveDialog()).toBeNull();
    expect(at()).toBe('/library');
  });

  it('Save and leave saves and goes where the link led; on a conflict it stays with the text', async () => {
    let n = 0;
    fakeServer({
      write: () => {
        if (n++ === 0) throw new Fail(409, 'conflict', { reason: 'stale', current: { rev: 3, content_hash: 'h', author: AGENT, updated_at: 't', content: 'theirs\n' } });
        return { status: 'committed', doc: doc({ rev: 4 }) };
      },
    });
    const { at } = renderAt(EDIT);
    await type('mine\n');
    fireEvent.click(libraryLink());
    fireEvent.click(await screen.findByRole('button', { name: 'Save and leave' }));
    await screen.findByRole('region', { name: 'Conflict: nothing was saved' });
    await waitFor(() => expect(leaveDialog()).toBeNull());
    expect(at()).toBe(EDIT);
    click('Keep editing on top of revision 3');
    expect((await editorText()).value).toBe('mine\n');
    fireEvent.click(libraryLink());
    fireEvent.click(await screen.findByRole('button', { name: 'Save and leave' }));
    await waitFor(() => expect(at()).toBe('/library'));
    expect(draftsOf('alice')).toEqual([]);
  });

  it('text typed while a save is running stays in the editor, on top of the saved revision', async () => {
    const s = fakeServer({ write: (i) => ({ status: 'committed', doc: doc({ rev: Number(i.expected_rev) + 1 }) }) });
    const { at } = renderAt(EDIT);
    await type('one\n');
    const ta = await editorText();
    click('Save');
    fireEvent.change(ta, { target: { value: 'one\ntwo\n' } });
    expect(await screen.findByText('· from revision 3')).toBeTruthy();
    expect(at()).toBe(EDIT);
    expect((await editorText()).value).toBe('one\ntwo\n');
    await waitFor(() => expect(barState()).toBe('Unsaved changes'));
    click('Save');
    await screen.findByText('Saved: revision 4.');
    expect(s.of('write').map((c) => [c.input.content, c.input.expected_rev])).toEqual([['one\n', 2], ['one\ntwo\n', 3]]);
  });

  it('left while the save was running: its answer does not pull the user back', async () => {
    let answer = () => {};
    fakeServer({ write: () => new Promise((r) => (answer = () => r({ status: 'committed', doc: doc({ rev: 3 }) }))) });
    const { router, at } = renderAt(EDIT);
    await type('one\n');
    click('Save');
    fireEvent.click(libraryLink());
    click('Leave without saving');
    await waitFor(() => expect(at()).toBe('/library'));
    await act(() => router.navigate('/people'));
    answer();
    await waitFor(() => expect(draftsOf('alice')).toEqual([]));
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(at()).toBe('/people');
  });

  it('with the on-screen keyboard open the shell is as tall as what is visible; closing it or leaving undoes that', async () => {
    const vv = Object.assign(new EventTarget(), { scale: 1, height: 800 });
    vi.stubGlobal('visualViewport', vv);
    vi.stubGlobal('scrollTo', vi.fn());
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800);
    const root = document.documentElement;
    fakeServer({});
    renderAt(EDIT);
    await editorText();
    expect(root.hasAttribute('data-kb')).toBe(false);
    vv.height = 460;
    vv.dispatchEvent(new Event('resize'));
    expect(root.hasAttribute('data-kb')).toBe(true);
    expect(root.style.getPropertyValue('--kb-visible')).toBe('460px');
    cleanup();
    expect(root.hasAttribute('data-kb')).toBe(false);
    vi.unstubAllGlobals();
  });

  it('Ctrl+S saves from anywhere on the page', async () => {
    const s = fakeServer({ write: () => ({ status: 'committed', doc: doc({ rev: 3 }) }) });
    renderAt(EDIT);
    await type('mine\n');
    fireEvent.keyDown(screen.getByLabelText('Revision message'), { key: 's', ctrlKey: true });
    await screen.findByText('Saved: revision 3.');
    expect(s.of('write')).toHaveLength(1);
  });
});

describe('kept drafts', () => {
  const at = Date.now() - 60_000;

  it('the document moved on: the offer says so and saving goes through the conflict screen', async () => {
    keepDraft(newDraftKey('alice', '01DOC'), { text: 'mine\n', baseRev: 1, path: 'notes/plan.md', at });
    const s = fakeServer({
      write: () => {
        throw new Fail(409, 'conflict', { reason: 'stale', current: { rev: 2, content_hash: 'h', author: AGENT, updated_at: 't', content: 'theirs\n' } });
      },
    });
    renderAt(EDIT);
    expect(await screen.findByText(/that text started from revision 1, now it is revision 2/)).toBeTruthy();
    click('Restore');
    click('Save');
    expect(await screen.findByRole('region', { name: 'Conflict: nothing was saved' })).toBeTruthy();
    expect(s.of('write')[0]!.input).toMatchObject({ content: 'mine\n', expected_rev: 1 });
  });

  it('Discard removes the draft; text typed beside an undecided offer does not overwrite it', async () => {
    keepDraft(newDraftKey('alice', '01DOC'), { text: 'older\n', baseRev: 2, path: 'notes/plan.md', at });
    fakeServer({});
    renderAt(EDIT);
    await type('newer\n');
    expect(draftsOf('alice').map((d) => d.text)).toEqual(['newer\n', 'older\n']);
    click('Restore');
    expect((await editorText()).value).toBe('older\n');
    click('Restore');
    expect((await editorText()).value).toBe('newer\n');
    click('Discard');
    expect(screen.queryByText(/^Restore your unsaved text/)).toBeNull();
    expect(draftsOf('alice').map((d) => d.text)).toEqual(['newer\n']);
  });

  it('a new document: the draft comes back with its path; a ready path is only offered its own', async () => {
    keepDraft(newDraftKey('alice', 'new:handoff'), { text: 'idea\n', baseRev: 0, path: 'notes/idea.md', at });
    fakeServer({});
    renderAt('/s/handoff/new?folder=notes');
    expect(await screen.findByText(/^Restore your unsaved text for notes\/idea\.md from/)).toBeTruthy();
    click('Restore');
    expect((await editorText()).value).toBe('idea\n');
    expect((screen.getByLabelText('Path in space Handoff') as HTMLInputElement).value).toBe('notes/idea.md');
    cleanup();
    renderAt('/s/handoff/new?path=AGENTS.md');
    await editorText();
    expect(screen.queryByText(/^Restore your unsaved text/)).toBeNull();
  });

  it('another principal’s draft of the same document is neither offered nor counted', async () => {
    keepDraft(newDraftKey('sam', '01DOC'), { text: 'sam’s text\n', baseRev: 2, path: 'notes/plan.md', at });
    fakeServer({});
    const { at: where } = renderAt(EDIT);
    await editorText();
    expect(screen.queryByText(/^Restore your unsaved text/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Account menu/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));
    await waitFor(() => expect(where()).toBe('/login'));
    expect(draftsOf('sam')).toHaveLength(1);
  });

  it('logging out asks when it would delete unsaved text, then deletes it without the leave question', async () => {
    fakeServer({});
    const { at: where } = renderAt(EDIT);
    await type('mine\n');
    const logout = () => {
      fireEvent.click(screen.getByRole('button', { name: /Account menu/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Log out' }));
    };
    logout();
    expect(await screen.findByRole('dialog', { name: 'Log out and delete unsaved text?' })).toBeTruthy();
    click('Stay');
    expect((await editorText()).value).toBe('mine\n');
    expect(draftsOf('alice')).toHaveLength(1);
    logout();
    click('Log out and delete');
    await waitFor(() => expect(where()).toBe('/login'));
    expect(leaveDialog()).toBeNull();
    expect(draftsOf('alice')).toEqual([]);
    expect(JSON.stringify(localStorage)).not.toContain('mine');
  });

  it('an expired session goes to the login page without a question and keeps the draft', async () => {
    fakeServer({
      write: () => {
        throw new Fail(401, 'unauthenticated');
      },
    });
    const { qc, at: where } = renderAt(EDIT);
    setUnauthenticatedHandler(() => endSession(qc));
    await type('mine\n');
    click('Save');
    await waitFor(() => expect(where()).toBe('/login'));
    setUnauthenticatedHandler(() => {});
    expect(leaveDialog()).toBeNull();
    expect(draftsOf('alice').map((d) => d.text)).toEqual(['mine\n']);
  });

  it('a full or disabled storage does not break editing, and the leave question tells the truth', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    fakeServer({ write: () => ({ status: 'committed', doc: doc({ rev: 3 }) }) });
    renderAt(EDIT);
    await type('mine\n');
    fireEvent.click(libraryLink());
    expect(await screen.findByText(/could not keep a copy\. If you leave, it is lost\./)).toBeTruthy();
    click('Stay');
    click('Save');
    expect(await screen.findByText('Saved: revision 3.')).toBeTruthy();
  });
});

describe('history', () => {
  const history = () => ({ revisions: [rev(3, { kind: 'revert', ref_rev: 1 }), rev(2), rev(1)] });

  it('lists revisions, diffs two of them, and reverts with one click (expected_rev = head)', async () => {
    let head = 3;
    const s = fakeServer({
      read: () => ({ doc: doc({ rev: head }), revision: rev(head), encoding: 'utf8', truncated: false }),
      history,
      diff: (i) => ({ from: i.from, to: i.to, diff: `--- a\n+++ b\n@@ -1 +1 @@\n-before ${String(i.from)}\n+after ${String(i.to)}\n`, added: 1, removed: 1, truncated: false }),
      revert: (i) => ((head = 4), { status: 'committed', doc: doc({ rev: 4 }), ref: i }),
    });
    renderAt('/s/handoff/history/notes/plan.md');
    // The revisions are in the History panel (spec §4 HistoryPanel): one row per revision, newest first.
    const panel = within(await screen.findByRole('complementary', { name: 'History' }));
    await panel.findAllByRole('listitem');
    const list = panel;
    expect(list.getAllByRole('listitem')).toHaveLength(3);
    expect(list.getByText('→ to revision 1')).toBeTruthy();
    expect(list.getByText('revert')).toBeTruthy();
    // By default, the latest edit (2 → 3).
    expect((await screen.findByText('after 3')).className).toBe('add');
    expect(s.of('diff')[0]!.input).toMatchObject({ id: '01DOC', from: 2, to: 3 });

    fireEvent.change(screen.getByLabelText('Revision A'), { target: { value: '1' } });
    expect((await screen.findByText('before 1')).className).toBe('del');
    // Selecting a revision shows what it changed (was: its “What changed” button).
    fireEvent.click(list.getByRole('button', { name: /Revision 2\b/ }));
    expect((await screen.findByText('after 2')).className).toBe('add');

    // The head has no restore; another revision restores after a confirmation (Restore it… → Revert to rev n).
    fireEvent.click(list.getByRole('button', { name: /Revision 3\b/ }));
    expect(list.queryByRole('button', { name: 'Restore it…' })).toBeNull();
    expect(list.queryByRole('button', { name: 'Revert to rev 3' })).toBeNull();
    fireEvent.click(list.getByRole('button', { name: /Revision 1\b/ }));
    expect(list.getByRole('link', { name: 'See this version' }).getAttribute('href')).toBe('/s/handoff/d/notes/plan.md?rev=1');
    expect(list.queryByRole('button', { name: 'Revert to rev 1' })).toBeNull();
    fireEvent.click(list.getByRole('button', { name: 'Restore it…' }));
    expect(s.of('revert')).toHaveLength(0);
    fireEvent.click(list.getByRole('button', { name: 'Revert to rev 1' }));
    expect(await screen.findByText('Reverted: revision 4.')).toBeTruthy();
    expect(s.of('revert')[0]!.input).toMatchObject({ id: '01DOC', to_rev: 1, expected_rev: 3, message: 'Revert to revision 1' });
  });

  it('over 1000 differing lines the server sends counts only: the history says so', async () => {
    fakeServer({
      read: () => ({ doc: doc({ rev: 3 }), revision: rev(3), encoding: 'utf8', truncated: false }),
      history,
      diff: (i) => ({ from: i.from, to: i.to, added: 4000, removed: 4000, truncated: true }),
    });
    renderAt('/s/handoff/history/notes/plan.md');
    expect(await screen.findByText(/More than 1000 lines differ/)).toBeTruthy();
    expect(screen.queryByText('The difference is too large: showing the beginning.')).toBeNull();
    expect(screen.getByText('+4000')).toBeTruthy();
  });

  it('a stale revert is a conflict message, not a silent overwrite', async () => {
    fakeServer({
      read: () => ({ doc: doc({ rev: 3 }), revision: rev(3), encoding: 'utf8', truncated: false }),
      history,
      diff: () => ({ from: 2, to: 3, diff: '', added: 0, removed: 0, truncated: false }),
      revert: () => {
        throw new Fail(409, 'conflict', { reason: 'stale' });
      },
    });
    renderAt('/s/handoff/history/notes/plan.md');
    fireEvent.click(await screen.findByRole('button', { name: /Revision 2\b/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore it…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Revert to rev 2' }));
    expect(await screen.findByText('The document changed while you were editing it.')).toBeTruthy();
  });

  it('an old revision has a one-click revert on the document page', async () => {
    const s = fakeServer({
      read: (i) => ({ doc: doc({ rev: 3 }), revision: rev(Number(i.rev ?? 3)), content: 'old', encoding: 'utf8', truncated: false }),
      revert: () => ({ status: 'committed', doc: doc({ rev: 4 }) }),
    });
    const { state } = renderAt('/s/handoff/d/notes/plan.md?rev=1');
    fireEvent.click(await screen.findByRole('button', { name: 'Revert to this revision' }));
    expect(await screen.findByText('Reverted: revision 4.')).toBeTruthy();
    expect(state()).toEqual({ notice: 'reverted', rev: 4 });
    expect(s.of('revert')[0]!.input).toMatchObject({ to_rev: 1, expected_rev: 3 });
    expect(screen.queryByRole('button', { name: 'Revert to this revision' })).toBeNull();
  });
});

describe('document actions', () => {
  it('the head of a text document offers edit, history, move and delete', async () => {
    fakeServer({});
    renderAt('/s/handoff/d/notes/plan.md');
    const bar = within(await screen.findByRole('toolbar', { name: 'Actions' }));
    expect(bar.getByRole('link', { name: 'Edit' }).getAttribute('href')).toBe('/s/handoff/edit/notes/plan.md');
    expect(bar.getByRole('link', { name: 'History' }).getAttribute('href')).toBe('/s/handoff/history/notes/plan.md');
  });

  it('move sends to_path with expected_rev and opens the moved document', async () => {
    let moved = false;
    const s = fakeServer({
      read: () => ({ doc: doc(moved ? { path: 'archive/plan.md' } : {}), revision: rev(2), content: 'x', encoding: 'utf8', truncated: false }),
      move: (i) => ((moved = true), { doc: doc({ path: String(i.to_path), rev: 3 }) }),
    });
    const { at, state } = renderAt('/s/handoff/d/notes/plan.md');
    // Move and Delete sit in the toolbar's ⋯ menu (spec §2.1 Read: Edit · History · ⋯).
    fireEvent.click(within(await screen.findByRole('toolbar', { name: 'Actions' })).getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }));
    const form = within(screen.getByRole('form', { name: 'Move' }));
    fireEvent.change(form.getByLabelText('New path'), { target: { value: 'archive/plan.md' } });
    fireEvent.click(form.getByRole('button', { name: 'Move' }));
    expect(await screen.findByText('Moved.')).toBeTruthy();
    expect(at()).toBe('/s/handoff/d/archive/plan.md');
    expect(state()).toEqual({ notice: 'moved' });
    expect(s.of('move')[0]!.input).toMatchObject({ id: '01DOC', to_path: 'archive/plan.md', expected_rev: 2 });
  });

  it('delete asks first, sends expected_rev and returns to the space with a pointer to the trash', async () => {
    const s = fakeServer({ delete: () => ({ doc: doc({ deleted: true, rev: 3 }) }) });
    const { state } = renderAt('/s/handoff/d/notes/plan.md');
    fireEvent.click(within(await screen.findByRole('toolbar', { name: 'Actions' })).getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(s.of('delete')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }));
    expect(await screen.findByText('The document is in the trash. You can restore it from there.')).toBeTruthy();
    expect(state()).toEqual({ notice: 'deleted' });
    expect(s.of('delete')[0]!.input).toMatchObject({ id: '01DOC', expected_rev: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Trash' }).getAttribute('href')).toBe('/s/handoff/trash');
  });

  it('a save and a revert that changed nothing, and a server that names no revision: a fixed line and nothing else in the entry', async () => {
    for (const [answer, saved, reverted] of [
      [{ status: 'committed', unchanged: true, doc: doc() }, ['No changes: no revision was created.', { notice: 'unchanged' }], ['The body already matches this revision.', { notice: 'revertUnchanged' }]],
      [{ status: 'committed' }, ['Saved.', { notice: 'saved' }], ['Reverted.', { notice: 'reverted' }]],
      [{ status: 'committed', doc: doc({ rev: 'Zebra offer' }) }, ['Saved.', { notice: 'saved' }], ['Reverted.', { notice: 'reverted' }]],
    ] as const) {
      fakeServer({ read: (i) => ({ doc: doc(), revision: rev(Number(i.rev ?? 2)), content: 'line', encoding: 'utf8', truncated: false }), write: () => answer, revert: () => answer });
      const edit = renderAt('/s/handoff/edit/notes/plan.md');
      fireEvent.change(await editorText(), { target: { value: 'other line' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(document.querySelector('.note-ok')?.textContent).toBe(saved[0]));
      expect(edit.state()).toEqual(saved[1]);
      cleanup();
      const old = renderAt('/s/handoff/d/notes/plan.md?rev=1');
      fireEvent.click(await screen.findByRole('button', { name: 'Revert to this revision' }));
      await waitFor(() => expect(document.querySelector('.note-ok')?.textContent).toBe(reverted[0]));
      expect(old.state()).toEqual(reverted[1]);
      cleanup();
    }
  });

  // The browser keeps history state for the tab, whoever signs in next: a text in it could name what they may not see.
  it('a history entry shows only the fixed lines: no text, as versions up to 0.9.0 left it there, and no unknown code', async () => {
    fakeServer({});
    for (const [state, shown] of [
      [{ notice: '“Zebra offer” is in the trash. You can restore it from the trash.' }, null],
      [{ notice: 'toString', rev: 1 }, null],
      [{ notice: { deleted: 'Zebra offer' } }, null],
      [{ notice: 'saved', rev: 'Zebra offer' }, 'Saved.'],
      [{ notice: 'reverted', rev: NaN }, 'Reverted.'],
      [{ notice: 'saved', rev: -1.5 }, 'Saved.'],
      [{ notice: 'unchanged' }, 'No changes: no revision was created.'],
      [{ notice: 'revertUnchanged' }, 'The body already matches this revision.'],
      [{ notice: 'deleted', title: 'Zebra offer' }, 'The document is in the trash. You can restore it from there.'],
    ] as const) {
      renderAt({ pathname: '/s/handoff/d/notes/plan.md', state });
      await screen.findByText('line');
      expect(document.querySelector('.note-ok')?.textContent ?? null, JSON.stringify(state)).toBe(shown);
      expect(document.body.textContent).not.toContain('Zebra');
      cleanup();
    }
  });
});

describe('trash', () => {
  it('lists deleted documents and restores; a taken path asks for another one', async () => {
    let n = 0;
    const s = fakeServer({
      list: () => ({ entries: [{ type: 'doc', ...doc({ id: 'D1', path: 'old.md', title: 'Old notes', deleted: true, author: ALICE }) }, { type: 'doc', ...doc({ id: 'L1', path: 'live.md' }) }] }),
      restore: (i) => {
        if (n++ === 0) throw new Fail(409, 'conflict', { reason: 'path_taken' });
        return { doc: doc({ id: 'D1', path: String(i.path), deleted: false }) };
      },
    });
    renderAt('/s/handoff/trash');
    const list = within(await screen.findByRole('list', { name: 'Deleted documents' }));
    expect(list.getAllByRole('listitem')).toHaveLength(1);
    expect(list.getByText('Old notes')).toBeTruthy();
    expect(s.of('list').some((c) => c.input.include_deleted === true && c.input.depth === 5)).toBe(true);

    fireEvent.click(list.getByRole('button', { name: 'Restore' }));
    expect(await list.findByText('This path is taken by another document.')).toBeTruthy();
    fireEvent.change(list.getByLabelText('New path'), { target: { value: 'old-restored.md' } });
    fireEvent.click(list.getByRole('button', { name: 'Restore' }));
    const link = await list.findByRole('link', { name: 'old-restored.md' });
    expect(link.getAttribute('href')).toBe('/s/handoff/d/old-restored.md');
    expect(s.of('restore').map((c) => c.input)).toEqual([
      expect.objectContaining({ id: 'D1' }),
      expect.objectContaining({ id: 'D1', path: 'old-restored.md' }),
    ]);
    expect(s.of('restore')[0]!.input.path).toBeUndefined();
  });

  it('an empty trash says so', async () => {
    fakeServer({});
    renderAt('/s/handoff/trash');
    expect(await screen.findByText('The trash is empty.')).toBeTruthy();
  });
});

describe('upload', () => {
  it('uploads bytes to the chosen path; an existing file is replaced only on request, over its current rev', async () => {
    let n = 0;
    const s = fakeServer(
      {},
      {
        put: (url) => {
          if (n++ === 0) throw new Fail(409, 'conflict', { reason: 'already_exists', current: { rev: 2, content_hash: 'h', author: AGENT, updated_at: 't' } });
          return { status: 'committed', doc: doc({ path: 'scan.pdf', kind: 'file', rev: 3, url }) };
        },
      },
    );
    renderAt('/s/handoff');
    fireEvent.click(await screen.findByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Upload a file' }));
    const form = within(screen.getByRole('form', { name: 'Upload a file' }));
    const file = new File([new Uint8Array([37, 80, 68, 70])], 'scan.pdf', { type: 'application/pdf' });
    fireEvent.change(form.getByLabelText('File'), { target: { files: [file] } });
    expect((form.getByLabelText('File path') as HTMLInputElement).value).toBe('scan.pdf');
    fireEvent.click(form.getByRole('button', { name: 'Upload' }));
    expect(await form.findByText('A document already exists at this path.')).toBeTruthy();
    fireEvent.click(form.getByRole('button', { name: 'Replace: new revision on top of rev 2' }));
    expect(await form.findByText('Uploaded: revision 3.')).toBeTruthy();

    const puts = s.of('PUT');
    expect(puts.map((c) => c.url.split('?')[0])).toEqual(['/api/v1/files/handoff/scan.pdf', '/api/v1/files/handoff/scan.pdf']);
    expect(new URL(puts[0]!.url, 'http://x').searchParams.get('expected_rev')).toBe('0');
    expect(new URL(puts[1]!.url, 'http://x').searchParams.get('expected_rev')).toBe('2');
    expect(puts[0]!.init?.body).toBe(file);
    expect((puts[0]!.init?.headers as Record<string, string>)['X-Brain-Client']).toBe('brain-web');
  });

  it('a file document offers «new version» over its current rev', async () => {
    const s = fakeServer(
      { read: () => ({ doc: doc({ kind: 'file', mime: 'application/pdf', path: 'scan.pdf', rev: 4 }), revision: rev(4), encoding: 'base64', truncated: false }) },
      { put: () => ({ status: 'committed', doc: doc({ path: 'scan.pdf', kind: 'file', rev: 5 }) }) },
    );
    renderAt('/s/handoff/d/scan.pdf');
    const bar = within(await screen.findByRole('toolbar', { name: 'Actions' }));
    expect(bar.queryByRole('link', { name: 'Edit' })).toBeNull();
    fireEvent.click(bar.getByRole('button', { name: 'New version' }));
    const form = within(screen.getByRole('form', { name: 'Upload a new version' }));
    fireEvent.change(form.getByLabelText('File'), { target: { files: [new File(['x'], 'other-name.pdf')] } });
    fireEvent.click(form.getByRole('button', { name: 'Upload a new version' }));
    await waitFor(() => expect(s.of('PUT')).toHaveLength(1));
    const url = new URL(s.of('PUT')[0]!.url, 'http://x');
    expect(url.pathname).toBe('/api/v1/files/handoff/scan.pdf');
    expect(url.searchParams.get('expected_rev')).toBe('4');
  });
});
