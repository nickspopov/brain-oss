// Rendered markdown: the HTML is already sanitised (lib/markdown). Internal links go through the router, without a
// reload. Tables and code sit in scroll frames (`.scroller`): the frame fades on its cut edge and, on a phone, a
// caption says how many columns a table has (spec §5.1, div #25, #26).
import { useEffect, useLayoutEffect, useMemo, useRef, type MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { renderMarkdown, type RenderEnv } from '../lib/markdown';
import { tx } from '../i18n';

export function Markdown({ source, env }: { source: string; env: RenderEnv }) {
  const html = useMemo(() => renderMarkdown(source, env), [source, env.space, env.docPath]);
  return <Rendered html={html} className="md" />;
}

/**
 * Toggling task-list checkboxes in place. `onToggle` gets the checkbox's `data-task` index and its new state, and
 * resolves to whether the change was saved; until it settles every other toggle is refused, and a refused or failed one
 * puts the box back. A saved one comes back as new `html`, and the focus returns to the same box.
 */
export interface TaskToggle {
  onToggle: (index: number, checked: boolean) => Promise<boolean>;
}

/** Sanitised HTML in a container: router links, scroll frames with a fade and the phone caption, task checkboxes. */
export function Rendered({ html, className, tasks }: { html: string; className: string; tasks?: TaskToggle | undefined }) {
  const navigate = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  const toggleRef = useRef(tasks);
  toggleRef.current = tasks;
  const refocus = useRef<number | null>(null);
  const interactive = tasks !== undefined;
  // Checkboxes come disabled from the renderer; they are enabled only for a reader who may toggle them.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !interactive) return;
    const boxes = Array.from(root.querySelectorAll<HTMLInputElement>('input.task-check'));
    for (const box of boxes) box.disabled = false;
    if (refocus.current !== null) {
      root.querySelector<HTMLInputElement>(`input.task-check[data-task="${refocus.current}"]`)?.focus();
      refocus.current = null;
    }
    let busy = false;
    const onChange = (e: Event) => {
      const box = e.target as HTMLInputElement;
      if (!box.classList.contains('task-check')) return;
      const checked = box.checked;
      if (busy || !toggleRef.current) {
        box.checked = !checked;
        return;
      }
      busy = true;
      root.classList.add('busy');
      const index = Number(box.dataset.task);
      if (document.activeElement === box) refocus.current = index;
      void toggleRef.current
        .onToggle(index, checked)
        .catch(() => false)
        .then((saved) => {
          busy = false;
          root.classList.remove('busy');
          if (!saved) {
            box.checked = !checked;
            refocus.current = null;
          }
        });
    };
    root.addEventListener('change', onChange);
    return () => {
      root.removeEventListener('change', onChange);
      for (const box of boxes) box.disabled = true;
    };
  }, [html, interactive]);
  // An embedded file that fails to load (missing, not readable, not shown inline) leaves its alt text, as a caption.
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const onError = (e: Event) => {
      const el = e.target as HTMLElement;
      if (el.tagName !== 'IMG' && el.tagName !== 'VIDEO') return;
      const caption = document.createElement('span');
      caption.className = 'md-image-link';
      caption.textContent = tx.markdown.image(el.tagName === 'IMG' ? (el.getAttribute('alt') ?? '') : (el.textContent ?? ''));
      el.replaceWith(caption);
    };
    // `error` does not bubble: caught on the way down.
    root.addEventListener('error', onError, true);
    return () => root.removeEventListener('error', onError, true);
  }, [html]);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const frames = Array.from(root.querySelectorAll<HTMLElement>('.scroller > .in'));
    const checks = frames.map((inner) => {
      const frame = inner.parentElement!;
      const table = inner.querySelector('table');
      // Focusable, so a keyboard can scroll the frame (DOMPurify keeps no tabindex from the markup).
      inner.tabIndex = 0;
      if (table) {
        const cols = table.rows[0]?.cells.length ?? 0;
        inner.setAttribute('role', 'region');
        inner.setAttribute('aria-label', tx.library.read.tableLabel(cols));
      } else inner.setAttribute('aria-label', tx.library.read.codeLabel);
      const check = () => {
        const cut = inner.scrollWidth - inner.clientWidth - inner.scrollLeft > 1;
        frame.classList.toggle('cut', cut);
        if (table && inner.scrollWidth > inner.clientWidth + 1 && !frame.querySelector(':scope > .hint')) {
          const hint = document.createElement('div');
          hint.className = 'hint';
          hint.textContent = tx.ui.scrollHint(table.rows[0]?.cells.length ?? 0);
          frame.appendChild(hint);
        }
      };
      check();
      inner.addEventListener('scroll', check, { passive: true });
      return { inner, check };
    });
    const onResize = () => checks.forEach((c) => c.check());
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      checks.forEach((c) => c.inner.removeEventListener('scroll', c.check));
    };
  }, [html]);
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as HTMLElement).closest('a[data-internal]');
    if (!a) return;
    const href = a.getAttribute('href');
    if (!href) return;
    e.preventDefault();
    navigate(href);
  };
  return <div ref={ref} className={className} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
