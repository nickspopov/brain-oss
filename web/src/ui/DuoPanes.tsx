import type { ReactNode } from 'react';
import { cx } from './cx';
import { Segmented } from './Segmented';

/**
 * DuoPanes (`.duo`): two equal panes on desktop; below 1100 px a Segmented switches them (`tab` survives reload when
 * the screen keeps it in the URL, e.g. `?tab=work`).
 */
export function DuoPanes<T extends string>({ label, tab, onTab, panes }: { label: string; tab: T; onTab: (t: T) => void; panes: [{ key: T; title: ReactNode; body: ReactNode }, { key: T; title: ReactNode; body: ReactNode }] }) {
  return (
    <>
      <div className="duo-tabs">
        <Segmented label={label} value={tab} onChange={onTab} options={panes.map((p) => ({ value: p.key, label: p.title }))} />
      </div>
      <div className="duo">
        {panes.map((p) => (
          <section key={p.key} className={cx('pane', p.key === tab && 'on')}>
            {p.body}
          </section>
        ))}
      </div>
    </>
  );
}
