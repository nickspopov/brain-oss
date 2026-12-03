import type { ReactNode } from 'react';
import { tx } from '../i18n';
import { cx } from './cx';
import { Icon } from './Icon';

/** Step (`.step`): number or ✓ · heading · summary · body; states done, now, todo. */
export function Step({ n, state, heading, summary, children }: { n: number; state: 'done' | 'now' | 'todo'; heading: ReactNode; summary?: ReactNode; children?: ReactNode }) {
  return (
    <section className={cx('step', state)} aria-current={state === 'now' ? 'step' : undefined}>
      <span className="no">{state === 'done' ? <Icon name="check" size="sm" /> : n}</span>
      <div style={{ minWidth: 0 }}>
        <h2 className="st-h">
          {heading}
          {state === 'done' && <span className="sr-only"> ({tx.ui.stepDone})</span>}
        </h2>
        {summary && <div className="sum">{summary}</div>}
        {state === 'now' && children}
      </div>
    </section>
  );
}
