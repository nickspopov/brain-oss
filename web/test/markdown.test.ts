import { describe, expect, it } from 'vitest';
import { renderDocument, renderMarkdown, setTask } from '../src/lib/markdown';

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
    const el = dom(renderMarkdown('![diagram](https://tracker.example/p.png) ![local](img/a.png)', env));
    expect(el.querySelector('img')).toBeNull();
    const a = el.querySelector('a.md-image-link');
    expect(a?.getAttribute('href')).toBe('https://tracker.example/p.png');
    expect(a?.getAttribute('rel')).toContain('noreferrer');
    expect(el.textContent).toContain('[image: local]');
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
