import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { cx } from './cx';

/** ConversationRow (`.conv`): AvatarPair · title (2-line clamp) · state (`wait`) · meta line · snippet (2-line clamp). */
export function ConversationRow({ to, pair, title, state, waiting, meta, snippet }: { to: string; pair: ReactNode; title: string; state: ReactNode; waiting?: boolean; meta: ReactNode; snippet?: ReactNode }) {
  return (
    <li>
      <Link className="conv" to={to}>
        {pair}
        <span className="b">
          <span className="top">
            <span className="ti c2" title={title}>
              {title}
            </span>
            <span className={cx('st', waiting && 'wait')}>{state}</span>
          </span>
          <span className="me t1" style={{ display: 'block' }}>{meta}</span>
          {snippet && <span className="sn c2">{snippet}</span>}
        </span>
      </Link>
    </li>
  );
}
