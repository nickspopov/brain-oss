import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { cx } from './cx';

/** PersonRow (`.pl`): avatar · name + Tag · what they do · last notable act · seen; `off` when disabled. With `waits` the last column (who waits for you) stays on narrow screens. */
export function PersonRow({ to, avatar, name, tag, does, last, seen, off, waits }: { to: string; avatar: ReactNode; name: string; tag?: ReactNode; does?: ReactNode; last?: ReactNode; seen?: ReactNode; off?: boolean; waits?: boolean }) {
  return (
    <li>
      <Link className={cx('pl', off && 'off', waits && 'waits')} to={to}>
        {avatar}
        <span style={{ minWidth: 0 }}>
          <span className="nm" style={{ display: 'block' }}>
            <span className="t1" style={{ display: 'inline-block', maxWidth: '100%', verticalAlign: 'bottom' }}>{name}</span>
            {tag}
          </span>
          {does && <span className="ds t1" style={{ display: 'block' }}>{does}</span>}
        </span>
        <span className="last c2">{last}</span>
        <span className="seen">{seen}</span>
      </Link>
    </li>
  );
}
