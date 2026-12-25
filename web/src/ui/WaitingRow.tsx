import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { tx } from '../i18n';
import { Button } from './Button';
import { cx } from './cx';
import { Icon } from './Icon';
import { InlineError } from './InlineError';

/**
 * WaitingRow (`.w`): avatar · kicker ("**Ops** asks you · Hive") · age · title (+ due Tag) · text (2-line clamp) ·
 * optional related line · optional InlineDiff · actions. States: default; `old` (age in --warn); `compact` (one line,
 * under "Still open and getting old"); reply or reject note open (`below`); `leaving` (animates out); `error`
 * (inline message under the actions, the row stays). The receipt is its own component (WaitingReceipt).
 */
export function WaitingRow({
  avatar,
  kicker,
  age,
  ageTitle,
  old,
  title,
  due,
  text,
  related,
  diff,
  actions,
  below,
  compact,
  leaving,
  error,
  onRetry,
  selected,
}: {
  avatar: ReactNode;
  kicker: ReactNode;
  age: string;
  /** ISO UTC time for the tooltip (assumption (f)). */
  ageTitle?: string;
  old?: boolean;
  title: ReactNode;
  due?: ReactNode;
  text?: ReactNode;
  related?: ReactNode;
  diff?: ReactNode;
  actions?: ReactNode;
  /** Suggestions + Composer, or the reject note, under the row. */
  below?: ReactNode;
  compact?: boolean;
  leaving?: boolean;
  error?: string;
  onRetry?: () => void;
  selected?: boolean;
}) {
  if (compact) {
    return (
      <li className={cx('w compact', leaving && 'leaving')} aria-current={selected || undefined}>
        {avatar}
        <div className="w-body">
          <span className="w-title t1">{title}</span>
          <span className="w-kicker t1">{kicker}</span>
          <span className={cx('w-age', old && 'old')} title={ageTitle}>
            {age}
          </span>
        </div>
        {actions && <div className="w-act">{actions}</div>}
      </li>
    );
  }
  return (
    <li className={cx('w', leaving && 'leaving')} aria-current={selected || undefined}>
      {avatar}
      <div className="w-body">
        <div className="w-top">
          <span className="w-kicker t1">{kicker}</span>
          <span className={cx('w-age', old && 'old')} title={ageTitle}>
            {age}
          </span>
        </div>
        <div className="w-title">
          {title}
          {due}
        </div>
        {text && <p className="w-text c2">{text}</p>}
        {related && <div className="related">{related}</div>}
        {diff}
        {actions && <div className="w-act">{actions}</div>}
        {error && <InlineError message={error} onRetry={onRetry} retryLabel={tx.ui.retry} />}
        {below}
      </div>
    </li>
  );
}

/** The receipt after an act in place (`.w.receipt`): ✓ verb · title · who sees it · Open. Shown 10 s by the screen. */
export function WaitingReceipt({ children, openTo }: { children: ReactNode; openTo?: string }) {
  return (
    <li className="w receipt" role="status">
      <div className="w-body">
        <Icon name="check" />
        <span className="t1">{children}</span>
        {openTo && (
          <Link className="btn quiet" to={openTo}>
            {tx.ui.open}
          </Link>
        )}
      </div>
    </li>
  );
}

/** The "Still open and getting old" sub-heading inside the waiting card. */
export function WaitingSubhead({ children }: { children: ReactNode }) {
  return <li className="sub-h">{children}</li>;
}

export { Button as WaitingAction };
