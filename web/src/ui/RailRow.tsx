import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { cx } from './cx';

/** RailRow (`.r`): icon or AvatarPair · title (2-line clamp) · meta (1 line) · right meta (age or state; `wait` = warn). */
export function RailRow({ to, lead, title, titleFull, meta, right, wait }: { to: string; lead: ReactNode; title: ReactNode; titleFull?: string; meta?: ReactNode; right?: ReactNode; wait?: boolean }) {
  return (
    <li>
      <Link className="r" to={to}>
        <span className="ic">{lead}</span>
        <span className="b">
          <span className="ti c2" title={titleFull}>
            {title}
          </span>
          {meta && <span className="me t1" style={{ display: 'block' }}>{meta}</span>}
        </span>
        {right && <span className={cx(wait ? 'st wait' : 'ag')}>{right}</span>}
      </Link>
    </li>
  );
}
