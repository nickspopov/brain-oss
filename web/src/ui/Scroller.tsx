import { useEffect, useRef, useState, type ReactNode } from 'react';
import { tx } from '../i18n';
import { cx } from './cx';

/**
 * Scroller (`.scroller`): a frame for code and wide tables that scrolls inside, fades on the cut edge, and on a phone
 * shows the caption "n columns · scroll →". A declared scroller for the overflow probe (`data-scroll`).
 */
export function Scroller({ code, columns, label, children }: { code?: boolean; columns?: number; label?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setCut(el.scrollWidth - el.clientWidth - el.scrollLeft > 1);
    check();
    el.addEventListener('scroll', check, { passive: true });
    window.addEventListener('resize', check);
    return () => {
      el.removeEventListener('scroll', check);
      window.removeEventListener('resize', check);
    };
  }, []);
  return (
    <div className={cx('scroller', code && 'code', cut && 'cut', columns !== undefined && 'wide')}>
      <div className="in" ref={ref} data-scroll tabIndex={0} role="region" aria-label={label}>
        {children}
      </div>
      {columns !== undefined && cut && <div className="hint">{tx.ui.scrollHint(columns)}</div>}
    </div>
  );
}
