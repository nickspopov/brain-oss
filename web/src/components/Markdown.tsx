// Rendered markdown: the HTML is already sanitised (lib/markdown). Internal links go through the router, without a
// reload. Tables and code sit in scroll frames (`.scroller`): the frame fades on its cut edge and, on a phone, a
// caption says how many columns a table has (spec §5.1, div #25, #26).
import { useEffect, useMemo, useRef, type MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { renderMarkdown, type RenderEnv } from '../lib/markdown';
import { tx } from '../i18n';

export function Markdown({ source, env }: { source: string; env: RenderEnv }) {
  const html = useMemo(() => renderMarkdown(source, env), [source, env.space, env.docPath]);
  return <Rendered html={html} className="md" />;
}

/** Sanitised HTML in a container: router links, scroll frames with a fade and the phone caption. */
export function Rendered({ html, className }: { html: string; className: string }) {
  const navigate = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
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
