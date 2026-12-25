// Media (design media.md, UI): a file document's Read view decides only from `doc_media` (classified from the shown
// revision's bytes, never the stored mime), /view shows static HTML sandboxed under a banner, markdown embeds fall back
// to their alt text, and uploads by drop (Library) and paste (editor) never overwrite blindly.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setFetch } from '../src/api/client';
import { App } from '../src/App';
import { Rendered } from '../src/components/Markdown';
import { escapeLabel, fileLink, numbered } from '../src/lib/upload';

vi.mock('../src/components/CodeEditor', () => ({
  default: ({ value, onChange, label, onFiles }: { value: string; onChange: (v: string) => void; label: string; onFiles?: (f: File[]) => Promise<string | null> }) => (
    <textarea
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData.files);
        if (!files.length || !onFiles) return;
        e.preventDefault();
        void onFiles(files).then((text) => text && onChange(value + text));
      }}
    />
  ),
}));

const ALICE = { name: 'alice', kind: 'human', trust: 'admin' } as const;
const SPACES = [{ slug: 'acme', name: 'Acme', description: '', role: 'write', review_mode: 'off', executable: false, protected_paths: [] }];
const doc = (over: Record<string, unknown> = {}) => ({
  id: '01FILE',
  space: 'acme',
  path: 'media/chart.png',
  kind: 'file',
  mime: 'image/png',
  title: 'chart.png',
  rev: 3,
  content_hash: 'h',
  size: 2048,
  updated_at: '2026-12-20T10:00:00.000Z',
  author: ALICE,
  trust_floor: 'trusted',
  deleted: false,
  ...over,
});
const rev = (n: number) => ({ rev: n, kind: n === 1 ? 'create' : 'update', author: ALICE, via: 'ui', message: `m${n}`, created_at: '2026-12-20T10:00:00.000Z', size: 10, content_hash: `h${n}`, purged: false, attention: false });
const media = (over: Record<string, unknown> = {}) => ({ doc_id: '01FILE', rev: 3, hash: 'h', size: 2048, class: 'image', mime: 'image/png', width: 640, height: 480, inline: true, ...over });

class Fail {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {}
}
type Handler = (input: Record<string, unknown>) => unknown;

function fakeServer(ops: Record<string, Handler> = {}, opts: { media?: (url: string) => unknown; put?: (url: string, body: unknown) => unknown } = {}) {
  const calls: { method: string; url: string; op: string; input: Record<string, unknown> }[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  const fail = (f: Fail) => new Response(JSON.stringify({ ok: false, error: { code: f.code, message: f.code, retryable: false, details: f.details } }), { status: f.status });
  const all: Record<string, Handler> = {
    spaces: () => ({ spaces: SPACES }),
    whoami: () => ({ contract_version: '1.26', limits: { max_doc_bytes: 1_000_000, max_file_bytes: 1000 } }),
    list: () => ({ entries: [] }),
    activity: () => ({ items: [] }),
    read: () => ({ doc: doc(), revision: rev(3), encoding: 'base64', truncated: false }),
    history: () => ({ revisions: [rev(3), rev(2), rev(1)] }),
    ...ops,
  };
  const run = (h: () => unknown) => {
    try {
      return ok(h());
    } catch (e) {
      if (e instanceof Fail) return fail(e);
      throw e;
    }
  };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return ok({ principal: { name: 'alice', kind: 'human', trust: 'admin', role: 'superadmin', admin: true } });
    const method = init?.method ?? 'GET';
    if (method === 'PUT') {
      calls.push({ method, url, op: 'PUT', input: {} });
      return run(() => opts.put!(url, init!.body));
    }
    if (method === 'GET' && /^\/api\/v1\/docs\/[^/]+\/media/.test(url)) {
      calls.push({ method, url, op: 'media', input: {} });
      return run(() => (opts.media ? opts.media(url) : media()));
    }
    const input = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const op = url.replace('/api/v1/ops/', '');
    calls.push({ method, url, op, input });
    const h = all[op];
    if (!h) return fail(new Fail(404, 'not_found'));
    return run(() => h(input));
  });
  setFetch(f as unknown as typeof fetch);
  return { calls, of: (op: string) => calls.filter((c) => c.op === op) };
}

function renderAt(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={createMemoryRouter([{ path: '*', element: <App /> }], { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  // jsdom has <dialog> without the modal API.
  const proto = HTMLDialogElement.prototype;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute('open')) return;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});
afterEach(() => cleanup());

const file = (name: string, size = 10, type = 'image/png') => new File([new Uint8Array(size)], name, { type });

describe('Read: a file document', () => {
  it('an image: lazy <img> of the pinned inline bytes, facts from the classified mime, a lightbox that closes and returns the focus', async () => {
    const s = fakeServer({ read: () => ({ doc: doc({ mime: 'application/octet-stream' }), revision: rev(3), encoding: 'base64', truncated: false }) });
    renderAt('/s/acme/d/media/chart.png');
    const zoom = await screen.findByRole('button', { name: 'Enlarge chart.png' });
    const img = within(zoom).getByRole('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/v1/docs/01FILE/raw?rev=3&inline=1');
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(s.of('media')[0]!.url).toBe('/api/v1/docs/01FILE/media?rev=3');
    expect(screen.getByText(/image\/png, 2\.0 KB, 640×480/)).toBeTruthy();
    expect(screen.queryByText(/application\/octet-stream/)).toBeNull();
    // Download: the attachment URL, never the inline one.
    const downloads = screen.getAllByRole('link', { name: /Download/ });
    expect(downloads.map((a) => a.getAttribute('href'))).toEqual(['/api/v1/docs/01FILE/raw?rev=3', '/api/v1/docs/01FILE/raw']);

    zoom.focus();
    fireEvent.click(zoom);
    const dialog = document.querySelector('dialog.lightbox') as HTMLDialogElement;
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe('/api/v1/docs/01FILE/raw?rev=3&inline=1');
    // A click on the image does not close it; a click on the backdrop (the dialog itself) does.
    fireEvent.click(dialog.querySelector('img')!);
    expect(dialog.hasAttribute('open')).toBe(true);
    (document.body as HTMLElement).focus();
    fireEvent.click(dialog);
    expect(dialog.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(zoom);
  });

  it('an old revision is classified and shown as that revision', async () => {
    const s = fakeServer({ read: () => ({ doc: doc(), revision: rev(2), encoding: 'base64', truncated: false }) }, { media: () => media({ rev: 2, class: 'video', mime: 'video/mp4' }) });
    renderAt('/s/acme/d/media/chart.png?rev=2');
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull());
    const video = document.querySelector('video')!;
    expect(video.getAttribute('src')).toBe('/api/v1/docs/01FILE/raw?rev=2&inline=1');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('preload')).toBe('metadata');
    expect(s.of('media')[0]!.url).toBe('/api/v1/docs/01FILE/media?rev=2');
  });

  it('static HTML: no inline preview, “Open in new tab” to /view in a new tab without opener or referrer', async () => {
    fakeServer({}, { media: () => media({ class: 'html', mime: 'text/html; charset=utf-8', width: undefined, height: undefined }) });
    renderAt('/s/acme/d/media/chart.png');
    const open = await screen.findByRole('link', { name: 'Open in new tab' });
    expect(open.getAttribute('href')).toBe('/view/01FILE?rev=3');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
    expect(document.querySelector('article img, article video, iframe')).toBeNull();
  });

  it('scripted HTML, PDF without the inline flag, and bytes that are no media (stored mime says image) are downloads only', async () => {
    for (const [m, text] of [
      [media({ class: 'html_active', mime: 'text/html; charset=utf-8', inline: false }), /Contains scripts: download only/],
      [media({ class: 'pdf', mime: 'application/pdf', inline: false }), /PDF: download it to read it/],
      [media({ class: 'none', mime: 'application/octet-stream', inline: false }), /No preview for this file/],
      // A server that says inline for a class the UI does not show inline still gets no preview.
      [media({ class: 'html_active', mime: 'text/html; charset=utf-8', inline: true }), /Contains scripts: download only/],
    ] as const) {
      fakeServer({}, { media: () => m });
      renderAt('/s/acme/d/media/chart.png');
      expect(await screen.findByText(text)).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'Open in new tab' })).toBeNull();
      expect(document.querySelector('article img, article video, iframe')).toBeNull();
      expect(screen.getAllByRole('link', { name: /Download/ })[0]!.getAttribute('href')).toBe('/api/v1/docs/01FILE/raw?rev=3');
      cleanup();
    }
  });

  it('PDF with the inline flag: Download and Open in new tab of the pinned inline bytes', async () => {
    fakeServer({}, { media: () => media({ class: 'pdf', mime: 'application/pdf', inline: true }) });
    renderAt('/s/acme/d/media/chart.png');
    const open = await screen.findByRole('link', { name: 'Open in new tab' });
    expect(open.getAttribute('href')).toBe('/api/v1/docs/01FILE/raw?rev=3&inline=1');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
    expect(open.getAttribute('target')).toBe('_blank');
  });

  it('without doc_media (older server) the file stays a download card', async () => {
    fakeServer({}, { media: () => { throw new Fail(404, 'not_found'); } });
    renderAt('/s/acme/d/media/chart.png');
    expect(await screen.findByText(/Attachment image\/png, 2\.0 KB/)).toBeTruthy();
    expect(document.querySelector('article img')).toBeNull();
  });
});

describe('/view/:id', () => {
  it('static HTML: the banner over an <iframe sandbox=""> of the pinned inline bytes, no Brain chrome', async () => {
    const s = fakeServer({}, { media: () => media({ class: 'html', mime: 'text/html; charset=utf-8' }) });
    renderAt('/view/01FILE?rev=3');
    expect(await screen.findByText('Uploaded file — not a Brain page. Shown without scripts; links are disabled.')).toBeTruthy();
    const frame = document.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('src')).toBe('/api/v1/docs/01FILE/raw?rev=3&inline=1');
    expect(s.of('media')[0]!.url).toBe('/api/v1/docs/01FILE/media?rev=3');
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('anything but inline static HTML: a message and the download, no frame', async () => {
    for (const m of [media({ class: 'html_active', inline: false }), media({ class: 'html', inline: false }), media({ class: 'image' }), media({ class: 'pdf', inline: true })]) {
      fakeServer({}, { media: () => m });
      renderAt('/view/01FILE?rev=3');
      expect(await screen.findByText('This file cannot be shown here. Download it instead.')).toBeTruthy();
      expect(document.querySelector('iframe')).toBeNull();
      expect(screen.getByRole('link', { name: /Download/ }).getAttribute('href')).toBe('/api/v1/docs/01FILE/raw?rev=3');
      cleanup();
    }
  });
});

describe('markdown embeds in the page', () => {
  it('an embed that fails to load leaves its alt text', () => {
    const { container } = render(
      <MemoryRouter>
        <Rendered className="md" html={'<p><img loading="lazy" src="/api/v1/files/acme/a.png" alt="the chart"><video controls preload="none" src="/api/v1/files/acme/v.mp4">the clip</video></p>'} />
      </MemoryRouter>,
    );
    fireEvent.error(container.querySelector('img')!);
    fireEvent.error(container.querySelector('video')!);
    expect(container.querySelector('img, video')).toBeNull();
    expect(container.textContent).toBe('[image: the chart][image: the clip]');
  });
});

describe('upload helpers', () => {
  it('numbers before the extension, escapes labels and encodes link targets', () => {
    expect(numbered('chart.png', 2)).toBe('chart-2.png');
    expect(numbered('archive.tar.gz', 3)).toBe('archive.tar-3.gz');
    expect(numbered('README', 9)).toBe('README-9');
    expect(numbered('.env', 2)).toBe('.env-2');
    expect(escapeLabel('a\\b[c](d)*e_f`g')).toBe('a\\\\b\\[c\\]\\(d\\)\\*e\\_f\\`g');
    expect(fileLink('my chart (1).png')).toBe('![my chart \\(1\\).png](my%20chart%20%281%29.png)');
    expect(fileLink('notes [draft].pdf')).toBe('[notes \\[draft\\].pdf](notes%20%5Bdraft%5D.pdf)');
    expect(fileLink('clip.WEBM')).toBe('![clip.WEBM](clip.WEBM)');
  });
});

describe('Library: drop files on the space', () => {
  it('uploads one after another into the folder shown, checks the limit first and replaces an existing path only on request, over its revision', async () => {
    const order: string[] = [];
    const s = fakeServer(
      {},
      {
        put: (url) => {
          order.push(url);
          if (url.startsWith('/api/v1/files/acme/old.png?expected_rev=0')) throw new Fail(409, 'conflict', { reason: 'already_exists', current: { rev: 4, content_hash: 'x', author: ALICE, updated_at: '' } });
          const path = decodeURIComponent(url.slice('/api/v1/files/acme/'.length).split('?')[0]!);
          return { status: 'committed', doc: doc({ path, rev: url.includes('expected_rev=4') ? 5 : 1 }) };
        },
      },
    );
    renderAt('/s/acme');
    const pane = await waitFor(() => {
      const el = document.querySelector('.lib-main.drop-zone');
      if (!el) throw new Error('no drop zone');
      return el as HTMLElement;
    });
    const files = [file('new one.png'), file('huge.mp4', 5000, 'video/mp4'), file('old.png')];
    fireEvent.dragOver(pane, { dataTransfer: { types: ['Files'], files: [] } });
    expect(await screen.findByText('Drop files here to upload them to the top of Acme, up to 1000 B each.')).toBeTruthy();
    fireEvent.drop(pane, { dataTransfer: { types: ['Files'], files } });
    await waitFor(() => expect(screen.getByText(/already exists \(revision 4\): not replaced/)).toBeTruthy());
    expect(screen.getByText(/larger than 1000 B: not uploaded/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'uploaded, revision 1' }).getAttribute('href')).toBe('/s/acme/d/new%20one.png');
    // In drop order, the too-large one never sent, new paths at expected_rev 0.
    expect(order.map((u) => u.split('&')[0])).toEqual(['/api/v1/files/acme/new%20one.png?expected_rev=0', '/api/v1/files/acme/old.png?expected_rev=0']);
    expect(s.of('PUT')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Replace: new revision on top of rev 4' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'uploaded, revision 5' })).toBeTruthy());
    expect(order[2]!.split('&')[0]).toBe('/api/v1/files/acme/old.png?expected_rev=4');
  });

  it('a space the caller only reads takes no drops', async () => {
    fakeServer({ spaces: () => ({ spaces: [{ ...SPACES[0], role: 'read' }] }) });
    renderAt('/s/acme');
    await screen.findAllByText('Acme');
    expect(document.querySelector('.lib-main')).not.toBeNull();
    expect(document.querySelector('.drop-zone')).toBeNull();
  });
});

describe('Editor: paste or drop files', () => {
  const text = { doc: doc({ path: 'notes/plan.md', kind: 'text', mime: 'text/markdown', title: 'Plan', id: '01DOC' }), revision: rev(3), content: '# Plan\n', encoding: 'utf8', truncated: false };

  it('uploads next to the document with expected_rev 0, takes name-2 when the name exists, and inserts an escaped, encoded link', async () => {
    const taken = new Set(['notes/shot (1).png']);
    const s = fakeServer(
      { read: () => ({ ...text, write_route: 'commit' }) },
      {
        put: (url) => {
          const path = decodeURIComponent(url.slice('/api/v1/files/acme/'.length).split('?')[0]!);
          expect(url).toContain('expected_rev=0');
          if (taken.has(path)) throw new Fail(409, 'conflict', { reason: 'already_exists', current: { rev: 1, content_hash: 'x', author: ALICE, updated_at: '' } });
          taken.add(path);
          return { status: 'committed', doc: doc({ path, rev: 1 }) };
        },
      },
    );
    renderAt('/s/acme/edit/notes/plan.md');
    const ta = (await screen.findByLabelText('Document text')) as HTMLTextAreaElement;
    expect(screen.getByText(/Files upload immediately and stay even if you discard the draft\./)).toBeTruthy();
    fireEvent.paste(ta, { clipboardData: { files: [file('shot (1).png'), file('big.pdf', 5000, 'application/pdf'), file('spec.pdf', 10, 'application/pdf')] } });
    await waitFor(() => expect(ta.value).toBe('# Plan\n![shot \\(1\\)-2.png](shot%20%281%29-2.png)\n[spec.pdf](spec.pdf)'));
    expect(s.of('PUT').map((c) => c.url.split('?')[0])).toEqual(['/api/v1/files/acme/notes/shot%20(1).png', '/api/v1/files/acme/notes/shot%20(1)-2.png', '/api/v1/files/acme/notes/spec.pdf']);
    expect(screen.getByText(/big\.pdf: larger than 1000 B: not uploaded/)).toBeTruthy();
    expect(s.of('write')).toHaveLength(0);
  });

  it('gives up after name-9 and inserts nothing', async () => {
    const s = fakeServer(
      { read: () => ({ ...text, write_route: 'commit' }) },
      { put: () => { throw new Fail(409, 'conflict', { reason: 'already_exists', current: { rev: 1, content_hash: 'x', author: ALICE, updated_at: '' } }); } },
    );
    renderAt('/s/acme/edit/notes/plan.md');
    const ta = (await screen.findByLabelText('Document text')) as HTMLTextAreaElement;
    fireEvent.paste(ta, { clipboardData: { files: [file('a.png')] } });
    expect(await screen.findByText(/a\.png: this name and its -2…-9 variants are taken/)).toBeTruthy();
    expect(s.of('PUT').map((c) => c.url.split('?')[0]!.split('/').pop())).toEqual(['a.png', ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `a-${n}.png`)]);
    expect(ta.value).toBe('# Plan\n');
  });

  it('a writer routed to review gets “Files need direct write access” and nothing is uploaded', async () => {
    const s = fakeServer({ read: () => ({ ...text, write_route: 'propose' }) }, { put: () => ({ status: 'committed' }) });
    renderAt('/s/acme/edit/notes/plan.md');
    const ta = (await screen.findByLabelText('Document text')) as HTMLTextAreaElement;
    expect(screen.getByText('Files need direct write access')).toBeTruthy();
    await act(async () => {
      fireEvent.paste(ta, { clipboardData: { files: [file('a.png')] } });
    });
    expect(s.of('PUT')).toHaveLength(0);
    expect(ta.value).toBe('# Plan\n');
  });
});
