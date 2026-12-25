import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { initialsOf } from './Avatar';
import { cx } from './cx';

/** SpaceRow (`.sp`): glyph or the home owner's avatar · name · description (1 line) · last change. */
export function SpaceRow({ to, lead, name, description, last, selected, muted, warn }: { to: string; lead: ReactNode; name: string; description?: ReactNode; last?: ReactNode; selected?: boolean; muted?: boolean; warn?: boolean }) {
  return (
    <li>
      <Link className={cx('sp', selected && 'sel', muted && 'muted')} to={to} aria-current={selected ? 'page' : undefined}>
        {lead}
        <span className="b">
          <span className="nm t1" style={{ display: 'block' }} title={name}>
            {name}
          </span>
          {description && <span className={cx('ds t1', warn && 'warn-t')} style={{ display: 'block' }}>{description}</span>}
        </span>
        {last && <span className="ag">{last}</span>}
      </Link>
    </li>
  );
}

/** The two-letter glyph of a space (`.glyph`). */
export function SpaceGlyph({ name }: { name: string }) {
  return (
    <span className="glyph" aria-hidden="true">
      {initialsOf(name)}
    </span>
  );
}
