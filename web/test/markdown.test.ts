import { describe, expect, it } from 'vitest';
import { fileUrl } from '../src/api/client';
import { MAX_EMBEDS, renderDocument, renderMarkdown, sanitize, setTask } from '../src/lib/markdown';

const env = { space: 'proj-alpha', docPath: 'notes/plan.md' };

function dom(html: string): HTMLElement {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
}

describe('renderMarkdown (html:false + DOMPurify)', () => {
  it('renders ordinary markdown', () => {
    const el = dom(renderMarkdown('# Heading\n\n- one\n- **two**\n\n`code`', env));
    expect(el.querySelector('h1')?.textContent).toBe('Heading');
    expect(el.querySelectorAll('li')).toHaveLength(2);
    expect(el.querySelector('strong')?.textContent).toBe('two');
    expect(el.querySelector('code')?.textContent).toBe('code');
  });

  it('never passes raw HTML through', () => {
    const src = '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<iframe src="https://evil"></iframe>\n\n<b onclick="x()">b</b>';
    const el = dom(renderMarkdown(src, env));
    expect(el.querySelector('script, iframe, img, b')).toBeNull();
    expect(el.textContent).toContain('<script>alert(1)</script>');
    for (const node of el.querySelectorAll('*')) {
      expect([...node.attributes].map((a) => a.name).filter((n) => n.startsWith('on'))).toEqual([]);
    }
  });

  it('drops javascript:, vbscript: and data:text links', () => {
    const el = dom(renderMarkdown('[a](javascript:alert(1)) [b](vbscript:x) [c](data:text/html;base64,PHNjcmlwdD4=)', env));
    for (const a of el.querySelectorAll('a')) {
      expect(a.getAttribute('href') ?? '').not.toMatch(/^(javascript|vbscript|data):/i);
    }
  });

  it('does not load external images: they become a labelled link', () => {
    // (Before media embeds the second image was a space file, `img/a.png`; those are embedded now, see below.)
    const el = dom(renderMarkdown('![diagram](https://tracker.example/p.png) ![cdn](//cdn.example/a.png)', env));
    expect(el.querySelector('img')).toBeNull();
    const a = el.querySelector('a.md-image-link');
    expect(a?.getAttribute('href')).toBe('https://tracker.example/p.png');
    expect(a?.getAttribute('rel')).toContain('noreferrer');
    expect(el.textContent).toContain('[image: cdn]');
  });

  it('keeps inline data: images (allowed by CSP)', () => {
    const el = dom(renderMarkdown('![dot](data:image/png;base64,iVBORw0KGgo=)', env));
    expect(el.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  });

  it('relative links resolve to documents of the same space inside the UI', () => {
    const el = dom(renderMarkdown('[a](other.md) [b](../README.md#top) [c](/specs/api%20v1.md) [d](#local)', env));
    const hrefs = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/s/proj-alpha/d/notes/other.md', '/s/proj-alpha/d/README.md#top', '/s/proj-alpha/d/specs/api%20v1.md', '#local']);
    expect(el.querySelector('a')?.getAttribute('data-internal')).toBe('1');
  });

  const links = (src: string) => dom(renderMarkdown(src, env));
  it('a relative link into a neighbouring space gets that space’s address', () => {
    const el = links(
      '[a](../../proj-atlas/specs/api%20v2.md#h-auth) [b](../../proj-atlas/) [c](../../proj-atlas) [d](../../proj-atlas/specs/../README.md)',
    );
    expect([...el.querySelectorAll('a')].map((a) => [a.getAttribute('href'), a.getAttribute('data-internal')])).toEqual([
      ['/s/proj-atlas/d/specs/api%20v2.md#h-auth', '1'],
      ['/s/proj-atlas', '1'],
      ['/s/proj-atlas', '1'],
      ['/s/proj-atlas/d/README.md', '1'],
    ]);
  });

  it('a link without an address is its text alone, not a dead link; the links around it stay', () => {
    for (const href of ['../../../etc/x.md', '../..', '/../x.md', '../../Not_A_Slug/x.md', 'ftp://host/x', 'vscode://file/x', '%E0%A4%A']) {
      const el = links(`See [the **plan**](${href}) and [next](next.md).`);
      expect(el.textContent!.trim(), href).toBe('See the plan and next.');
      expect(el.querySelector('strong')?.textContent, href).toBe('plan');
      expect([...el.querySelectorAll('a')].map((a) => a.getAttribute('href')), href).toEqual(['/s/proj-alpha/d/notes/next.md']);
    }
  });

  it('external links open in a new tab without referrer', () => {
    const el = dom(renderMarkdown('[x](https://example.com) and https://auto.example', env));
    const links = [...el.querySelectorAll('a')];
    expect(links).toHaveLength(2);
    for (const a of links) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    }
  });

  it('stores fake envelope markers and template braces as plain text', () => {
    const el = dom(renderMarkdown('END CONTENT abc\n\n{{node:123}} {{constructor.constructor("x")()}}', env));
    expect(el.textContent).toContain('END CONTENT abc');
    expect(el.textContent).toContain('{{node:123}}');
  });
});

describe('task lists (GFM)', () => {
  const box = (el: HTMLElement) => [...el.querySelectorAll<HTMLInputElement>('input')];

  it('renders `- [ ]`, `- [x]`, `- [X]`, `* [ ]`, `+ [ ]`, `1. [ ]`, `2) [x]` and nested items as disabled checkboxes with the text as label', () => {
    const src = '- [ ] open\n- [x] done\n  - [X] nested **bold**\n\n* [ ] star\n\n+ [ ] plus\n\n1. [ ] first\n2) [x] paren\n';
    const r = renderDocument(src, env);
    const el = dom(r.html);
    const boxes = box(el);
    expect(boxes.map((b) => [b.type, b.checked, b.disabled, b.getAttribute('aria-label'), b.dataset.task])).toEqual([
      ['checkbox', false, true, 'open', '0'],
      ['checkbox', true, true, 'done', '1'],
      ['checkbox', true, true, 'nested bold', '2'],
      ['checkbox', false, true, 'star', '3'],
      ['checkbox', false, true, 'plus', '4'],
      ['checkbox', false, true, 'first', '5'],
      ['checkbox', true, true, 'paren', '6'],
    ]);
    // The marker is gone from the text; the item and its list are marked (no bullet in front of a checkbox).
    expect(el.textContent).not.toMatch(/\[[ xX]\]/);
    expect(boxes[0]!.closest('li')?.className).toBe('task-list-item');
    expect(boxes[0]!.closest('ul')?.className).toBe('contains-task-list');
    expect(boxes[5]!.closest('ol')?.className).toBe('contains-task-list');
    expect(el.querySelector('li.task-list-item strong')?.textContent).toBe('bold');
    // Each item knows where its marker is in the source.
    expect(r.tasks.map((t) => src.slice(t.offset - 1, t.offset + 2))).toEqual(['[ ]', '[x]', '[X]', '[ ]', '[ ]', '[ ]', '[x]']);
    expect(r.tasks.map((t) => [t.checked, t.source])).toEqual([
      [false, 'open'],
      [true, 'done'],
      [true, 'nested **bold**'],
      [false, 'star'],
      [false, 'plus'],
      [false, 'first'],
      [true, 'paren'],
    ]);
  });

  it('in a blockquote, after a blank first line and as an empty item', () => {
    const src = '> - [ ] quoted\n\n-\n  [x] later\n- [ ]\n';
    const r = renderDocument(src, env);
    expect(box(dom(r.html)).map((b) => b.checked)).toEqual([false, true, false]);
    expect(r.tasks.map((t) => src.slice(t.offset - 1, t.offset + 2))).toEqual(['[ ]', '[x]', '[ ]']);
  });

  it('`[ ]` in code, mid-sentence, after other text, without a space, as a link, or outside a list stays text', () => {
    const src =
      '```\n- [ ] fenced\n```\n\n    - [ ] indented code\n\n- `[ ]` code span\n- not [ ] a task\n- [ ]no space\n- [x](https://example.com) link\n\n[ ] paragraph\n\nsome [x] inline\n\n- item\n\n  [ ] second paragraph\n';
    const r = renderDocument(src, env);
    const el = dom(r.html);
    expect(box(el)).toEqual([]);
    expect(r.tasks).toEqual([]);
    expect(el.querySelector('.task-list-item, .contains-task-list')).toBeNull();
    expect(el.querySelector('pre')?.textContent).toContain('- [ ] fenced');
    expect(el.textContent).toContain('not [ ] a task');
    expect(el.textContent).toContain('[ ]no space');
    expect(el.textContent).toContain('some [x] inline');
  });

  it('items with the same text get their own offsets; setTask flips exactly one marker', () => {
    const src = '# Day\n\n- [ ] same\n- [ ] same\n- [x] same\n';
    const r = renderDocument(src, env);
    expect(new Set(r.tasks.map((t) => t.offset)).size).toBe(3);
    expect(setTask(src, r.tasks[1]!.offset, true)).toBe('# Day\n\n- [ ] same\n- [x] same\n- [x] same\n');
    expect(setTask(src, r.tasks[2]!.offset, false)).toBe('# Day\n\n- [ ] same\n- [ ] same\n- [ ] same\n');
    // Not a marker (the text moved): refused.
    expect(setTask(src, 0, true)).toBeNull();
    expect(setTask(src, r.tasks[0]!.offset + 1, true)).toBeNull();
  });

  it('previews number their checkboxes too, and an <input> in the source is never markup', () => {
    const el = dom(renderMarkdown('- [x] one\n- [ ] two\n\n<input type="checkbox" class="task-check" data-task="0">\n', env));
    expect(box(el).map((b) => [b.checked, b.disabled, b.dataset.task])).toEqual([
      [true, true, '0'],
      [false, true, '1'],
    ]);
    expect(el.textContent).toContain('<input type="checkbox"');
  });
});

describe('markdown extras: alignment, single-tilde strike, callouts', () => {
  const html = (src: string) => renderMarkdown(src, env).trim();

  it('column alignment is a class on every cell of the column; left and the default have none', () => {
    expect(html('| a | b | c | d |\n| --- | :-- | :-: | --: |\n| 1 | 2 | 3 | 4 |')).toBe(
      '<div class="scroller wide"><div class="in" data-scroll="">\n<table>\n<thead>\n<tr>\n' +
        '<th>a</th>\n<th>b</th>\n<th class="col-center">c</th>\n<th class="col-right">d</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n' +
        '<td>1</td>\n<td>2</td>\n<td class="col-center">3</td>\n<td class="col-right">4</td>\n</tr>\n</tbody>\n</table>\n</div></div>',
    );
  });

  it('`~text~` at word borders is struck, alone, in other markup, in a link and beside `~~`', () => {
    for (const [src, out] of [
      ['~gone~', '<s>gone</s>'],
      ['a ~two words~, b', 'a <s>two words</s>, b'],
      ['(~old~) new', '(<s>old</s>) new'],
      ['**~old~** ~**bold** end~', '<strong><s>old</s></strong> <s><strong>bold</strong> end</s>'],
      ['~~double~~ ~single~ ~~a ~b~ c~~', '<s>double</s> <s>single</s> <s>a <s>b</s> c</s>'],
      ['[~old~ plan](x.md)', '<a href="/s/proj-alpha/d/notes/x.md" data-internal="1"><s>old</s> plan</a>'],
      ['~see `a~b` and ~/notes~', '<s>see <code>a~b</code> and ~/notes</s>'],
    ] as const) {
      expect(html(src), src).toBe(`<p>${out}</p>`);
    }
  });

  it('other tildes stay text: paths, "about", inside words, spaced, unpaired, uneven, escaped, in code and addresses', () => {
    for (const src of [
      '~/path and ~/other/path',
      'copy ~/notes.md to ~/notes.md~ first',
      '~5 to ~6, or ~5',
      'a~b~c',
      'а~б~в',
      '~ spaced ~',
      '~open only',
      '~a~~ b',
      'home www.example/~alex or backup~ here',
    ]) {
      expect(html(src), src).toBe(`<p>${src}</p>`);
    }
    expect(html('\\~kept\\~')).toBe('<p>~kept~</p>');
    expect(html('`~code~`')).toBe('<p><code>~code~</code></p>');
    const urls = dom(html('https://example.com/~alex/ and https://example.com/~sam/ and [x](~old~/a.md)'));
    expect(urls.querySelector('s')).toBeNull();
    expect([...urls.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://example.com/~alex/', 'https://example.com/~sam/', '/s/proj-alpha/d/notes/~old~/a.md']);
  });

  it('long runs of tildes and of unpaired markers render in linear time', () => {
    // Quadratic work on these takes tens of seconds; linear work well under one.
    const n = 100_000;
    for (const src of ['~'.repeat(n), '~a '.repeat(n), 'a~ '.repeat(n), `${'~a '.repeat(n)}${'*b '.repeat(n)}`, '[~a '.repeat(n / 10)]) {
      const start = performance.now();
      html(src);
      expect(performance.now() - start, src.slice(0, 6)).toBeLessThan(5000);
    }
  }, 30_000);

  it('the five callouts: our title and class, any case; the quote’s text follows', () => {
    for (const [marker, type, title] of [
      ['NOTE', 'note', 'Note'],
      ['tip', 'tip', 'Tip'],
      ['Important', 'important', 'Important'],
      ['WARNING', 'warning', 'Warning'],
      ['cAuTiOn', 'caution', 'Caution'],
    ] as const) {
      expect(html(`> [!${marker}]  \n> Some **text**.`), marker).toBe(
        `<blockquote class="callout callout-${type}" role="note">\n<p class="callout-title">${title}</p>\n<p>Some <strong>text</strong>.</p>\n</blockquote>`,
      );
    }
  });

  it('unknown types, text beside the marker and a marker that is not the first line stay plain quotes', () => {
    for (const src of ['> [!DANGER]\n> x', '> [!NOTE] Title\n> x', '> [!NOTE\n> x', '> [! NOTE]\n> x', '> [!note" class="x]\n> x', '> **[!NOTE]**\n> x', '> x\n> [!NOTE]', '> x\n>\n> [!NOTE]', '>\n> [!NOTE]\n> x', '>     [!NOTE]', '[!NOTE]\nx', '- [!NOTE]\n  x']) {
      const el = dom(html(src));
      expect(el.querySelector('.callout, .callout-title, [role]'), src).toBeNull();
      expect(el.textContent, src).toMatch(/\[! ?(NOTE|DANGER|note)/);
    }
    expect(html('> [!DANGER]\n> x')).toBe('<blockquote>\n<p>[!DANGER]\nx</p>\n</blockquote>');
  });

  it('a callout cannot be redefined from the text: a link definition for its marker changes nothing', () => {
    expect(html('> [!NOTE]\n> x\n\n[!NOTE]: https://example.com "t"')).toBe('<blockquote class="callout callout-note" role="note">\n<p class="callout-title">Note</p>\n<p>x</p>\n</blockquote>');
  });

  it('what follows the marker is parsed as the start of a quote: lists, rules, code; it ends where the quote ends', () => {
    const open = '<blockquote class="callout callout-tip" role="note">\n<p class="callout-title">Tip</p>\n';
    expect(dom(html('> [!TIP]\n> 2. two')).querySelector('.callout > ol > li')?.textContent).toBe('two');
    expect(dom(html('> [!TIP]\n>     two')).querySelector('.callout pre')?.textContent).toBe('two\n');
    expect(html('> [!TIP]\n> Head\n> ---')).toBe(`${open}<h2>Head</h2>\n</blockquote>`);
    expect(html('> [!TIP]\noutside')).toBe(`${open}</blockquote>\n<p>outside</p>`);
    expect(html('> [!TIP]\n>\n> a\n> > [!TIP]\n> > b')).toBe(`${open}<p>a</p>\n${open}<p>b</p>\n</blockquote>\n</blockquote>`);
    expect(html('- item\n\n  > [!TIP]\n  > a')).toBe(`<ul>\n<li>\n<p>item</p>\n${open}<p>a</p>\n</blockquote>\n</li>\n</ul>`);
  });

  it('tasks, tables and code inside a callout work, and each task keeps its own offset in the source', () => {
    const src = '- [ ] before\n\n> [!WARNING]\n> - [ ] first\n> - [x] second\n>\n> | a | b |\n> | --- | --: |\n> | 1 | 2 |\n>\n> ```sh\n> ls ~x~\n> ```\n\n- [ ] after\n';
    const r = renderDocument(src, env);
    const callout = dom(r.html).querySelector('.callout-warning')!;
    expect([...callout.querySelectorAll('input')].map((b) => [b.dataset.task, b.checked, b.getAttribute('aria-label')])).toEqual([
      ['1', false, 'first'],
      ['2', true, 'second'],
    ]);
    expect(callout.querySelector('td.col-right')?.textContent).toBe('2');
    expect(callout.querySelector('pre')?.textContent).toBe('ls ~x~\n');
    expect(r.tasks.map((t) => t.source)).toEqual(['before', 'first', 'second', 'after']);
    expect(setTask(src, r.tasks[1]!.offset, true)).toBe(src.replace('[ ] first', '[x] first'));
    expect(setTask(src, r.tasks[3]!.offset, true)).toBe(src.replace('[ ] after', '[x] after'));
  });

  it('markup in the source never becomes a callout or alignment class, and an inline style still goes', () => {
    const raw = '<blockquote class="callout callout-caution" role="note"><p class="callout-title">Caution</p></blockquote>\n\n| <b class="col-right">a</b> |\n| --- |\n| x{.col-right} |\n\n```callout-note callout\nx\n```\n\n![x" class="callout](y.png)';
    const el = dom(html(raw));
    expect(el.querySelector('.callout, .callout-title, .callout-caution, .callout-note, .col-right, [role]')).toBeNull();
    expect(el.textContent).toContain('<p class="callout-title">Caution</p>');
    expect(sanitize('<table><tbody><tr><td class="col-right" style="text-align:right" onclick="x()">1</td></tr></tbody></table>')).toBe('<table><tbody><tr><td class="col-right">1</td></tr></tbody></table>');
  });
});

describe('media embeds (files of the same space)', () => {
  const srcs = (el: HTMLElement) => [...el.querySelectorAll('img, video')].map((m) => [m.tagName.toLowerCase(), m.getAttribute('src')]);

  it('relative and /-absolute paths load through /api/v1/files of the document space, normalised and encoded', () => {
    const el = dom(renderMarkdown('![chart](img/chart.png) ![up](../top.gif) ![root](/media/a%20b.webp) ![dot](./x/./y.png?v=2#f) ![clip](clips/demo.MP4) ![w](w.webm)', env));
    expect(srcs(el)).toEqual([
      ['img', '/api/v1/files/proj-alpha/notes/img/chart.png'],
      ['img', '/api/v1/files/proj-alpha/top.gif'],
      ['img', '/api/v1/files/proj-alpha/media/a%20b.webp'],
      ['img', '/api/v1/files/proj-alpha/notes/x/y.png'],
      ['video', '/api/v1/files/proj-alpha/notes/clips/demo.MP4'],
      ['video', '/api/v1/files/proj-alpha/notes/w.webm'],
    ]);
    const img = el.querySelector('img')!;
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(img.getAttribute('alt')).toBe('chart');
    const video = el.querySelector('video')!;
    expect([...video.attributes].map((a) => a.name).sort()).toEqual(['controls', 'preload', 'src']);
    expect(video.getAttribute('preload')).toBe('none');
    expect(video.textContent).toBe('clip');
  });

  it('a path that climbs out of the space root (also percent-encoded) is not loaded', () => {
    const el = dom(renderMarkdown('![a](../../other-space/x.png) ![b](/../other-space/x.png) ![c](%2E%2E/%2E%2E/other-space/x.png) ![d](..%2F..%2Fother-space%2Fx.png)', env));
    expect(el.querySelector('img, video')).toBeNull();
    expect(el.textContent).toContain('[image: a]');
    expect(el.textContent).toContain('[image: d]');
  });

  it('encoded names stay inside one segment of the file URL: no route, query or fragment can be smuggled in', () => {
    const el = dom(renderMarkdown('![q](a%3Fx%3D1.png) ![h](a%23b.png) ![bs](..%5C..%5Cops.png) ![amp](%26%22%3C.png)', env));
    expect(srcs(el)).toEqual([
      ['img', '/api/v1/files/proj-alpha/notes/a%3Fx%3D1.png'],
      ['img', '/api/v1/files/proj-alpha/notes/a%23b.png'],
      ['img', '/api/v1/files/proj-alpha/notes/..%5C..%5Cops.png'],
      ['img', '/api/v1/files/proj-alpha/notes/%26%22%3C.png'],
    ]);
  });

  it('javascript:, other schemes and external addresses are never embedded', () => {
    const el = dom(renderMarkdown('![j](javascript:alert(1)) ![v](vbscript:x) ![f](file:///etc/passwd) ![h](https://evil.example/x.mp4) ![p](//evil.example/x.png) ![t](data:text/html;base64,PHNjcmlwdD4=)', env));
    expect(el.querySelector('img, video')).toBeNull();
    for (const a of el.querySelectorAll('a')) expect(a.getAttribute('href') ?? '').toMatch(/^https:\/\/evil\.example\//);
  });

  it(`at most ${MAX_EMBEDS} file embeds per document load; the rest are links to the files' pages`, () => {
    const src = Array.from({ length: MAX_EMBEDS + 3 }, (_, i) => `![f${i}](img/${i}.${i % 2 ? 'png' : 'mp4'})`).join('\n\n');
    for (const render of [(s: string) => renderDocument(s, env).html, (s: string) => renderMarkdown(s, env)]) {
      const el = dom(render(src));
      expect(el.querySelectorAll('img, video')).toHaveLength(MAX_EMBEDS);
      const rest = [...el.querySelectorAll('a.md-image-link')];
      expect(rest.map((a) => a.getAttribute('href'))).toEqual([20, 21, 22].map((i) => `/s/proj-alpha/d/notes/img/${i}.${i % 2 ? 'png' : 'mp4'}`));
      expect(rest[0]!.getAttribute('data-internal')).toBe('1');
    }
    // data: images are not file embeds and not counted.
    expect(dom(renderMarkdown(`${src}\n\n![dot](data:image/png;base64,iVBORw0KGgo=)`, env)).querySelectorAll('img[src^="data:"]')).toHaveLength(1);
  });

  it('the sanitiser keeps media only from /api/v1/files/ (or a data: image) and a video only with src, controls, preload', () => {
    const el = dom(
      sanitize(
        '<img src="/api/v1/files/s/a.png" alt="ok">' +
          '<img src="//evil.example/a.png"><img src="/api/v1/ops/whoami"><img src="/api/v1/files//evil"><img src="https://evil.example/a.png">' +
          '<video src="/api/v1/files/s/v.mp4" controls preload="none" autoplay muted loop poster="/api/v1/files/s/p.png" onplay="x()"></video>' +
          '<video src="/api/v1/docs/x/raw?inline=1"></video><video src="data:image/png;base64,AA=="></video><audio src="/api/v1/files/s/a.mp3"></audio>',
      ),
    );
    expect(srcs(el)).toEqual([
      ['img', '/api/v1/files/s/a.png'],
      ['video', '/api/v1/files/s/v.mp4'],
    ]);
    expect([...el.querySelector('video')!.attributes].map((a) => a.name).sort()).toEqual(['controls', 'preload', 'src']);
    expect(el.querySelector('audio')).toBeNull();
  });
});

describe('fileUrl', () => {
  it('normalises the path, encodes each segment and refuses to leave the space root', () => {
    expect(fileUrl('proj-alpha', 'a/./b//c d.png')).toBe('/api/v1/files/proj-alpha/a/b/c%20d.png');
    expect(fileUrl('proj-alpha', 'a/../b.png')).toBe('/api/v1/files/proj-alpha/b.png');
    expect(fileUrl('proj-alpha', '../b.png')).toBeNull();
    expect(fileUrl('proj-alpha', 'a/../../b.png')).toBeNull();
    expect(fileUrl('proj-alpha', '')).toBeNull();
    expect(fileUrl('a/b', 'x?.png')).toBe('/api/v1/files/a%2Fb/x%3F.png');
  });
});
