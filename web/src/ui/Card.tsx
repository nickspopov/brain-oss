import type { HTMLAttributes } from 'react';
import { cx } from './cx';

/** Card (`.card`): raised surface with the card shadow; `flush` = rows edge to edge with hairlines between them. */
export function Card({ flush, as: As = 'div', className, ...rest }: HTMLAttributes<HTMLElement> & { flush?: boolean; as?: 'div' | 'section' | 'ul' | 'ol' }) {
  return <As className={cx('card', flush && 'flush', className)} {...rest} />;
}
