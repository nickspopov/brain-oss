import type { ReactNode } from 'react';
import { cx } from './cx';

/** The content frame of screens not yet rebuilt: left-aligned, `--list-w` for lists, `--measure` for documents and forms. */
export function Page({ width = 'list', className = '', children }: { width?: 'list' | 'doc'; className?: string; children: ReactNode }) {
  return <div className={cx('lpage', width === 'doc' && 'doc', className)}>{children}</div>;
}
