import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { cx } from './cx';

/** Stat (`.three` > `.stat`): three linked tiles, label + one-line value (`warn`). */
export function Stats({ items }: { items: { to: string; label: string; value: ReactNode; warn?: boolean }[] }) {
  return (
    <div className="three">
      {items.map((s) => (
        <Link key={s.label} className="stat" to={s.to}>
          <div className="k">{s.label}</div>
          <div className={cx('v t1', s.warn && 'warn')}>{s.value}</div>
        </Link>
      ))}
    </div>
  );
}
