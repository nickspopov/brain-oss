import type { ReactNode } from 'react';
import { Icon } from './Icon';

/** Pill (`.pill`): a toggle-like filter with an optional count and chevron. A row of pills is `.filters` (scrolls on a phone). */
export function Pill({ on, count, chevron, onClick, children }: { on?: boolean; count?: number; chevron?: boolean; onClick?: () => void; children: ReactNode }) {
  return (
    <button type="button" className="pill" aria-pressed={!!on} onClick={onClick}>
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
