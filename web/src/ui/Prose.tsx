import type { HTMLAttributes } from 'react';
import { cx } from './cx';

/** Prose (`.prose`): rendered markdown in the reading face (`--t-read`), measure 720. */
export function Prose({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cx('prose', className)} {...rest} />;
}
