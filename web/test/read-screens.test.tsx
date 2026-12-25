// Read (W8, spec §2.1, §4 DocRail/Scroller/Banner, §7, §8): text first, one meta line, the outline rail with the
// history summary, scroll frames for tables and code, the read-mark banner (contract 1.21, only when present),
// a proposal over the document.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';
import { renderDocument } from '../src/lib/markdown';

const AGENT = { name: 'coder', kind: 'agent', trust: 'trusted' } as const;
const OPS = { name: 'ops', kind: 'agent', trust: 'trusted' } as const;
const SPACES = [{ slug: 'hive', name: 'Hive', description: '', role: 'write', review_mode: 'off', executable: false, protected_paths: [] }];
const doc = (over: Record<string, unknown> = {}) => ({
  id: '01DOC',
  space: 'hive',
  path: 'notes/backlog.md',
  kind: 'text',
  mime: 'text/markdown',
  title: 'Backlog',
  rev: 3,
  content_hash: 'h',
  size: 120,
  updated_at: '2026-11-14T10:00:00.000Z',
  author: AGENT,
  trust_floor: 'trusted',
  deleted: false,
  ...over,
});
const rev = (n: number, author: typeof AGENT | typeof OPS = AGENT) => ({ rev: n, kind: n === 1 ? 'create' : 'update', author, via: 'mcp', message: `m${n}`, created_at: `2026-11-1${n}T10:00:00.000Z`, size: 10, content_hash: `h${n}`, purged: false, attention: false });
const TEXT = '# Backlog\n\nIntro.\n\n## Что получилось\n\nText.\n\n## Wide table\n\n| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n\n```sh\necho hi\n```\n';

type Handler = (input: Record<string, unknown>) => unknown;
function fakeServer(ops: Record<string, Handler> = {}) {
  const calls: { op: string; input: Record<string, unknown> }[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (status: number, code: string) => new Response(JSON.stringify({ ok: false, error: { code, message: code, retryable: false } }), { status });
  const all: Record<string, Handler> = {
    spaces: () => ({ spaces: SPACES }),
    read: (i) => ({ doc: doc(), revision: rev(3), encoding: 'utf8', truncated: false, ...(i.format === 'full' ? { content: TEXT } : {}) }),
    history: () => ({ revisions: [rev(3, OPS), rev(2), rev(1)] }),
    ...ops,
  };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true } });
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ op, input });
    const h = all[op];
    if (!h) return fail(404, 'not_found');
    try {
      return ok(h(input));
    } catch (e) {
      return fail(400, (e as Error).message);
    }
  });
  setFetch(f as unknown as typeof fetch);
  return { of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.input) };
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

afterEach(() => cleanup());

describe('read', () => {
  it('title, one meta line (authors from the history, edited, revisions, reading time), outline rail and history summary', async () => {
    fakeServer();
    renderAt('/s/hive/d/notes/backlog.md');
    const article = within(await screen.findByRole('article'));
    expect(article.getByRole('heading', { level: 1, name: 'Backlog' })).toBeTruthy();
    // Two authors once the history is in (coder 2, ops 1), the revision count and a reading time.
    expect(await article.findByText('ops')).toBeTruthy();
    expect(article.getByText('coder')).toBeTruthy();
    expect(article.getByText('3 revisions')).toBeTruthy();
    expect(article.getByText('1 min read')).toBeTruthy();
    // On this page: the h2 headings, linked by id (Cyrillic kept).
    const toc = within(screen.getByRole('navigation', { name: 'On this page' }));
    expect(toc.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Что получилось', '#h-что-получилось'],
      ['Wide table', '#h-wide-table'],
    ]);
    expect(document.getElementById('h-что-получилось')?.tagName).toBe('H2');
    // History in the rail: count since the first revision, by author; the way to History.
    expect(screen.getByText(/^3 revisions since/)).toBeTruthy();
    expect(screen.getByText('by coder 2, ops 1')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open history' }).getAttribute('href')).toBe('/s/hive/history/notes/backlog.md');
    // Tables and code scroll inside labelled frames (declared scrollers for the overflow probe).
    const table = screen.getByRole('region', { name: 'Table, 3 columns' });
    expect(table.getAttribute('data-scroll')).not.toBeNull();
    expect(table.getAttribute('tabindex')).toBe('0');
    expect(table.parentElement?.className).toContain('scroller');
    expect(screen.getByText('sh').className).toBe('codebar');
    // The footer: the full path with a copy button, the download, Details.
    expect(screen.getByTitle('hive/notes/backlog.md')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeTruthy();
  });

  it('a document written once says so in the rail; a document without headings has no outline', async () => {
    fakeServer({
      read: (i) => ({ doc: doc({ rev: 1 }), revision: rev(1), encoding: 'utf8', truncated: false, ...(i.format === 'full' ? { content: 'Plain words only.\n' } : {}) }),
      history: () => ({ revisions: [rev(1)] }),
    });
    renderAt('/s/hive/d/notes/backlog.md');
    expect(await screen.findByText('Written once, not edited')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'On this page' })).toBeNull();
    expect(screen.queryByText(/revisions/)).toBeNull();
  });

  describe('AGENTS.md that waits for approval (contract 1.28)', () => {
    const SOURCE = '---\nnote: folded away\n---\n# Rules\n\n- [ ] Task\n';
    const page = (pending: Record<string, unknown> | undefined, over: Record<string, unknown> = {}) => (i: Record<string, unknown>) => ({
      doc: doc({ path: 'AGENTS.md' }),
      revision: rev(3),
      encoding: 'utf8',
      truncated: false,
      write_route: 'commit',
      ...(pending ? { rules_pending: { rev: 3, author: AGENT, ...pending } } : {}),
      ...(i.format === 'full' ? { content: SOURCE, ...over } : {}),
    });
    // Longer than a diff is shown at once elsewhere: here all of it stands above the decision.
    const PATCH = `--- a\n+++ b\n@@ -1 +1,502 @@\n-old line\n${'+line\n'.repeat(500)}+new line\n+note: folded away\n`;
    const open = async () => {
      renderAt('/s/hive/d/AGENTS.md');
      await screen.findByRole('heading', { level: 1, name: 'Backlog' });
    };
    const approveButton = () => screen.queryByRole('button', { name: 'Approve' });

    it('shows what approving changes, then approves exactly that document and revision', async () => {
      let read = page({ in_force_rev: 1, can_approve: true });
      const s = fakeServer({ read: (i) => read(i), diff: () => ({ from: 1, to: 3, added: 2, removed: 1, truncated: false, diff: PATCH }), space_rules_approve: (i) => ((read = page(undefined)), i) });
      await open();
      const text = 'Revision 3 by coder is not in force: no space admin has approved it. Agents follow revision 1.';
      expect(await screen.findByText(text)).toBeTruthy();
      const diff = await screen.findByRole('region', { name: 'What approving changes for agents' });
      expect(diff.textContent).toContain('note: folded away');
      expect(s.of('diff')).toEqual([{ id: '01DOC', from: 1, to: 3 }]);
      // A tick would write, and so approve, the whole text.
      expect(document.querySelector<HTMLInputElement>('input.task-check')!.disabled).toBe(true);
      fireEvent.click(approveButton()!);
      await waitFor(() => expect(screen.queryByText(text)).toBeNull());
      expect(s.of('space_rules_approve')).toEqual([{ id: '01DOC', rev: 3, content_hash: 'h', request_id: expect.any(String) }]);
      await waitFor(() => expect(document.querySelector<HTMLInputElement>('input.task-check')!.disabled).toBe(false));
    });

    it('no diff against a text that nobody approved: it would leave that text out', async () => {
      const s = fakeServer({ read: page({ in_force_rev: 1, in_force_unapproved: true, can_approve: true }) });
      await open();
      expect(await screen.findByRole('region', { name: 'The whole text, as agents get it' })).toBeTruthy();
      expect(s.of('diff')).toEqual([]);
    });

    it('without a revision to compare with: the whole source, frontmatter included; a failure is said', async () => {
      fakeServer({
        read: page({ in_force_rev: 3, in_force_unapproved: true, can_approve: true }),
        space_rules_approve: () => {
          throw new Error('forbidden');
        },
      });
      await open();
      expect(await screen.findByText('Agents follow this text, but no space admin has approved it.')).toBeTruthy();
      expect((await screen.findByRole('region', { name: 'The whole text, as agents get it' })).textContent).toContain('note: folded away');
      fireEvent.click(approveButton()!);
      expect(await screen.findByText(/^Could not approve: /)).toBeTruthy();
      expect(approveButton()).toBeTruthy();
    });

    it('no Approve while the text is not there whole, nor for who cannot approve', async () => {
      fakeServer({ read: page({ in_force_rev: null, can_approve: true }, { truncated: true }) });
      await open();
      expect(await screen.findByText(/too long to show whole here/)).toBeTruthy();
      expect(approveButton()).toBeNull();
      cleanup();
      const full = page({ in_force_rev: null, can_approve: true });
      fakeServer({
        read: (i) => {
          if (i.format === 'full') throw new Error('internal');
          return full(i);
        },
      });
      await open();
      await screen.findByText(/Agents get no rules from this file\.$/);
      expect(approveButton()).toBeNull();
      cleanup();
      const s = fakeServer({ read: page({ in_force_rev: 1 }) });
      await open();
      await screen.findByText(/^Revision 3 by coder is not in force/);
      expect(approveButton()).toBeNull();
      expect(s.of('diff')).toEqual([]);
    });
  });

  it('the read mark (contract 1.21): new revisions since you read it → a banner to the changes; absent fields → no banner', async () => {
    fakeServer({ read: (i) => ({ doc: doc(), revision: rev(3), encoding: 'utf8', truncated: false, you_read_rev: 1, new_since_you_read: 2, ...(i.format === 'full' ? { content: TEXT } : {}) }) });
    renderAt('/s/hive/d/notes/backlog.md');
    expect(await screen.findByText('2 new revisions since you last read it (revision 1).')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Show what changed' }).getAttribute('href')).toBe('/s/hive/history/notes/backlog.md?since=1');
    cleanup();
    fakeServer();
    renderAt('/s/hive/d/notes/backlog.md');
    await screen.findByText('Intro.');
    expect(screen.queryByText(/since you last read it/)).toBeNull();
  });

  it('an empty document says so', async () => {
    fakeServer({ read: (i) => ({ doc: doc(), revision: rev(3), encoding: 'utf8', truncated: false, ...(i.format === 'full' ? { content: '' } : {}) }) });
    renderAt('/s/hive/d/notes/backlog.md');
    expect(await screen.findByText('This document is empty.')).toBeTruthy();
  });

  it('?proposal= shows the proposal as a diff over the document, with the way to decide', async () => {
    fakeServer({
      proposal_get: () => ({
        proposal: { id: 'P1', space: 'hive', path: 'notes/backlog.md', base_rev: 3, content_hash: 'x', size: 1, message: 'Add item 13', author: OPS, status: 'open', created_at: 't', human_required: false },
        content: 'x',
        diff: '--- a\n+++ b\n@@ -1 +1,2 @@\n line\n+item 13\n',
        stale: false,
      }),
    });
    renderAt('/s/hive/d/notes/backlog.md?proposal=P1');
    expect(await screen.findByText(/A proposal by ops/)).toBeTruthy();
    expect(within(screen.getByLabelText('Proposed change')).getByText('item 13').className).toBe('add');
    expect(screen.getByRole('link', { name: 'Open the proposal to decide' }).getAttribute('href')).toBe('/proposals/P1');
  });

  it('on a phone: History is the clock in the top bar and Edit moves into ⋯', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      fakeServer();
      renderAt('/s/hive/d/notes/backlog.md');
      const bar = within(await screen.findByRole('toolbar', { name: 'Actions' }));
      expect(bar.getByRole('link', { name: 'History' }).getAttribute('href')).toBe('/s/hive/history/notes/backlog.md');
      expect(bar.queryByRole('link', { name: 'Edit' })).toBeNull();
      fireEvent.click(bar.getByRole('button', { name: 'More actions' }));
      expect(screen.getByRole('menuitem', { name: 'Edit' }).getAttribute('href')).toBe('/s/hive/edit/notes/backlog.md');
    } finally {
      window.matchMedia = original;
    }
  });

  it('the crumbs are names: Library › Hive › notes › Backlog', async () => {
    fakeServer();
    renderAt('/s/hive/d/notes/backlog.md');
    await screen.findByRole('article');
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    await waitFor(() => expect(crumbs.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Library', 'Hive', 'notes', 'Backlog']));
  });
});

describe('history', () => {
  const day = (d: number) => `2026-11-${String(d).padStart(2, '0')}T10:00:00.000Z`;
  // 6 revisions over three weeks (Mon 2, Mon 9, Mon 16 November): 1–2, 3–4, 5–6.
  const revs = [6, 5, 4, 3, 2, 1].map((n) => ({ ...rev(n, n % 2 ? OPS : AGENT), created_at: day(n <= 2 ? n + 2 : n <= 4 ? n + 7 : n + 12) }));

  it('summary, sparkline, New since you read it, the latest week, earlier weeks folded, created; ?since= compares from the read revision', async () => {
    const s = fakeServer({
      read: () => ({ doc: doc({ rev: 6 }), revision: rev(6), encoding: 'utf8', truncated: false, you_read_rev: 4, new_since_you_read: 2 }),
      history: () => ({ revisions: revs }),
      diff: (i) => ({ from: i.from, to: i.to, diff: `--- a\n+++ b\n@@ -1 +1 @@\n-r${String(i.from)}\n+r${String(i.to)}\n`, added: 1, removed: 1, truncated: false }),
    });
    renderAt('/s/hive/history/notes/backlog.md?since=4');
    const panel = within(await screen.findByRole('complementary', { name: 'History' }));
    expect(await panel.findByText(/^6 revisions since .* · coder 3, ops 3$/)).toBeTruthy();
    expect(panel.getByText(/^New since you read it/)).toBeTruthy();
    expect(panel.getAllByRole('button', { name: /^(coder|ops)/ }).length).toBe(2 + 2);
    // Earlier weeks are folded: one row each, expanded on click.
    const folded = panel.getByRole('button', { name: /2 revisions$/ });
    expect(folded.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(folded);
    expect(folded.getAttribute('aria-expanded')).toBe('true');
    expect(panel.getByRole('button', { name: /Revision 1\b/ })).toBeTruthy();
    expect(panel.getByText('Created by ops')).toBeTruthy();
    // ?since=4: the banner and the diff 4 → 6.
    expect(screen.getByText('Showing what changed since you last read it: 2 revisions.')).toBeTruthy();
    expect((await screen.findByText('r6')).className).toBe('add');
    expect(s.of('diff')[0]).toMatchObject({ from: 4, to: 6 });
    expect(screen.getByRole('link', { name: 'Show current text' }).getAttribute('href')).toBe('/s/hive/d/notes/backlog.md');
    // history asked once with summary (1.22); this fake server ignores it, the summary is folded here.
    expect(s.of('history')[0]).toMatchObject({ space: 'hive', path: 'notes/backlog.md', summary: true });
  });

  it('without history.summary (contract < 1.22) the summary is folded from the revisions; a single revision says so', async () => {
    const s = fakeServer({
      read: () => ({ doc: doc({ rev: 1 }), revision: rev(1), encoding: 'utf8', truncated: false }),
      history: (i) => {
        if ('summary' in i) throw new Error('invalid_input');
        return { revisions: [rev(1)] };
      },
    });
    renderAt('/s/hive/history/notes/backlog.md');
    const panel = within(await screen.findByRole('complementary', { name: 'History' }));
    expect(await panel.findByText('Written once, not edited')).toBeTruthy();
    expect(s.of('history').length).toBeGreaterThanOrEqual(1);
  });
});

describe('history: what changed', () => {
  const day = (d: number) => `2026-11-${String(d).padStart(2, '0')}T10:00:00.000Z`;
  const DIRECTORY = {
    admin_principal_list: () => ({
      principals: [
        { id: 'A', name: 'coder', display_name: 'Coding agent', kind: 'agent' },
        { id: 'B', name: 'ops', display_name: 'Ops bot', kind: 'agent', external: { owner_label: null } },
        { id: 'C', name: 'alex', display_name: 'Alex', kind: 'human' },
      ],
    }),
  };
  const base = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
    ...DIRECTORY,
    read: () => ({ doc: doc({ rev: 4 }), revision: rev(4), encoding: 'utf8', truncated: false }),
    history: () => ({ revisions: [4, 3, 2, 1].map((n) => ({ ...rev(n, n % 2 ? OPS : AGENT), kind: n === 1 ? 'create' : n === 3 ? 'move' : 'update', created_at: day(15 + n) })) }),
    diff: (i) => (i.to === 3 ? { from: 2, to: 3, diff: '', added: 0, removed: 0, truncated: false } : { from: i.from, to: i.to, diff: `--- a/notes/backlog.md\trev\n+++ b/notes/backlog.md\trev\n@@ -41 +41 @@\n-r${String(i.from)}\n+r${String(i.to)}\n`, added: 1, removed: 1, truncated: false }),
    ...over,
  });
  const scrolls: { on: string; opts: ScrollIntoViewOptions }[] = [];
  const phone = (reduced: boolean) => {
    const matchMedia = window.matchMedia;
    const scroll = Element.prototype.scrollIntoView;
    scrolls.length = 0;
    window.matchMedia = ((query: string) => ({ matches: query.includes('reduced-motion') ? reduced : true, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    Element.prototype.scrollIntoView = function (this: Element, opts) {
      scrolls.push({ on: this.className, opts: opts as ScrollIntoViewOptions });
    };
    return () => {
      window.matchMedia = matchMedia;
      Element.prototype.scrollIntoView = scroll;
    };
  };

  it('on a phone a chosen revision leads to its difference once it is there, with the focus, and back to the list', async () => {
    const restore = phone(false);
    try {
      fakeServer(base());
      renderAt('/s/hive/history/notes/backlog.md');
      const panel = within(await screen.findByRole('complementary', { name: 'History' }));
      const second = await panel.findByRole('button', { name: /Revision 2\b/ });
      await screen.findByText('r4');
      expect(scrolls).toEqual([]);
      fireEvent.click(second);
      // Nothing moves while the difference loads: the page would be too short to scroll there.
      expect(scrolls).toEqual([]);
      expect((await screen.findByText('r2')).className).toBe('add');
      const changes = screen.getByRole('region', { name: 'Compare revisions' });
      await waitFor(() => expect(document.activeElement).toBe(changes));
      expect(scrolls).toEqual([{ on: changes.className, opts: { block: 'start', behavior: 'smooth' } }]);
      fireEvent.click(within(changes).getByRole('button', { name: 'Back to the list' }));
      expect(document.activeElement).toBe(second);
      expect(scrolls).toHaveLength(2);
      // The same revision again leads there again (its difference is already loaded).
      fireEvent.click(second);
      await waitFor(() => expect(document.activeElement).toBe(changes));
    } finally {
      restore();
    }
  });

  it('with reduced motion it jumps; on a wide screen nothing scrolls and there is no way back to offer', async () => {
    let restore = phone(true);
    try {
      fakeServer(base());
      renderAt('/s/hive/history/notes/backlog.md');
      fireEvent.click(await screen.findByRole('button', { name: /Revision 2\b/ }));
      await waitFor(() => expect(scrolls.map((s) => s.opts.behavior)).toEqual(['auto']));
    } finally {
      restore();
    }
    cleanup();
    restore = phone(false);
    window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      fakeServer(base());
      renderAt('/s/hive/history/notes/backlog.md');
      fireEvent.click(await screen.findByRole('button', { name: /Revision 2\b/ }));
      await screen.findByText('r2');
      expect(scrolls).toEqual([]);
      expect(screen.queryByRole('button', { name: 'Back to the list' })).toBeNull();
    } finally {
      restore();
    }
  });

  it('no raw diff headers, unchanged lines counted; a move, the first revision and a file say what they are', async () => {
    fakeServer(base());
    renderAt('/s/hive/history/notes/backlog.md');
    const diff = await screen.findByRole('group', { name: 'Difference between revisions 3 and 4' });
    expect(diff.textContent).toBe('… 40 lines−r3+r4');
    fireEvent.click(screen.getByRole('button', { name: /Revision 3\b/ }));
    expect(await screen.findByText('The text did not change in this revision (move).')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Revision 1\b/ }));
    expect(await screen.findByText('This is the first revision: the document was created with it.')).toBeTruthy();
    expect(screen.queryByRole('group', { name: /^Difference/ })).toBeNull();
    cleanup();
    fakeServer(base({ read: () => ({ doc: doc({ rev: 4, kind: 'file', mime: 'image/png' }), revision: rev(4), encoding: 'base64', truncated: false }) }));
    renderAt('/s/hive/history/notes/backlog.md');
    expect(await screen.findByText(/^This is a file: its versions are not compared/)).toBeTruthy();
  });

  it('names people and agents by display name, with the same avatar marks as elsewhere', async () => {
    fakeServer(base());
    renderAt('/s/hive/history/notes/backlog.md');
    const panel = await screen.findByRole('complementary', { name: 'History' });
    await waitFor(() => expect(panel.textContent).toContain('Coding agent 2, Ops bot 2'));
    expect(panel.textContent).toContain('Created by Ops bot');
    expect(panel.textContent).not.toMatch(/coder|\bops\b/);
    const row = within(panel).getByRole('button', { name: /Revision 3\b/ });
    expect(within(row).getByText('Ops bot').getAttribute('title')).toBe('ops');
    // An outside agent is an outline.
    expect(row.parentElement!.querySelector('.av')!.className).toContain('ext');
    cleanup();
    fakeServer({ ...DIRECTORY, history: () => ({ revisions: [rev(3, OPS), rev(2), rev(1)] }) });
    renderAt('/s/hive/d/notes/backlog.md');
    const article = within(await screen.findByRole('article'));
    expect((await article.findByText('Ops bot')).getAttribute('title')).toBe('ops');
    expect(article.getByText('Coding agent').getAttribute('title')).toBe('coder');
    expect(screen.getByText('by Coding agent 2, Ops bot 1')).toBeTruthy();
  });
});

describe('renderDocument', () => {
  it('gives headings unique ids and lists them; tables and code get scroll frames that survive sanitising', () => {
    const { html, headings } = renderDocument('## A\n\n## A\n\n### Sub\n\n| x |\n|---|\n| 1 |\n', { space: 's', docPath: 'd.md' });
    expect(headings).toEqual([
      { id: 'h-a', level: 2, text: 'A' },
      { id: 'h-a-2', level: 2, text: 'A' },
      { id: 'h-sub', level: 3, text: 'Sub' },
    ]);
    const el = document.createElement('div');
    el.innerHTML = html;
    expect(el.querySelector('#h-a-2')?.tagName).toBe('H2');
    const inner = el.querySelector('.scroller > .in');
    expect(inner?.hasAttribute('data-scroll')).toBe(true);
    expect(inner?.querySelector('table')).not.toBeNull();
  });
});
