import { tx } from '../i18n';
import { cx } from './cx';
import type { Waiting } from './useWaiting';

/** The count on the Today item and tab: hidden at 0; the label says what it counts. */
export function WaitingCount({ waiting }: { waiting: Waiting }) {
  if (waiting.total === 0) return null;
  const shown = `${waiting.total}${waiting.more ? '+' : ''}`;
  return (
    <span className={cx('count num')} aria-label={tx.shell.waitingCount(waiting.total)} title={tx.shell.waitingParts(waiting.messages, `${waiting.proposals}${waiting.more ? '+' : ''}`, waiting.unsorted)}>
      {shown}
    </span>
  );
}
