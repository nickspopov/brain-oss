import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from './Icon';

/**
 * Pill (`.pill`): a toggle-like filter with an optional count and chevron. A row of pills is `.filters`; it scrolls on a
 * phone, and the active pill is brought into view in it (the row only: the page does not move).
 */
export function Pill({ on, count, chevron, onClick, children }: { on?: boolean; count?: number; chevron?: boolean; onClick?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const row = ref.current?.closest('.filters');
    if (!on || !row) return;
    const a = ref.current!.getBoundingClientRect();
    const b = row.getBoundingClientRect();
    if (a.left < b.left || a.right > b.right) row.scrollLeft += (a.left + a.right - b.left - b.right) / 2;
  }, [on, count]);
  return (
    <button ref={ref} type="button" className="pill" aria-pressed={!!on} onClick={onClick}>
      {children}
      {count !== undefined && <span className="n">{count}</span>}
      {chevron && <Icon name="down" size="sm" />}
    </button>
  );
}

export function Pills({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="filters" role="group" aria-label={label} data-scroll>
      {children}
    </div>
  );
}
