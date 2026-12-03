import type { ReactNode } from 'react';
import { tx } from '../i18n';
import { Button } from './Button';
import { cx } from './cx';
import { IconButton } from './IconButton';

export interface PanelRevision {
  rev: number;
  avatar: ReactNode;
  title: ReactNode;
  meta: ReactNode;
  age: string;
}

/**
 * HistoryPanel (`.panel`): summary line · weekly sparkline · "New since you read it" · earlier weeks folded · created.
 * The selected revision offers "See this version" and "Restore it…" (danger).
 */
export function HistoryPanel({
  title,
  summary,
  weeks,
  groups,
  selected,
  onSelect,
  onSee,
  onRestore,
  onClose,
  closeLabel,
}: {
  title: ReactNode;
  summary: ReactNode;
  /** Revisions per week, oldest first; `true` marks weeks with revisions new since the viewer read it. */
  weeks: { count: number; isNew?: boolean }[];
  groups: { label: ReactNode; revisions: PanelRevision[] }[];
  selected?: number;
  onSelect: (rev: number) => void;
  onSee: (rev: number) => void;
  onRestore: (rev: number) => void;
  onClose?: () => void;
  closeLabel?: string;
}) {
  const max = Math.max(1, ...weeks.map((w) => w.count));
  return (
    <aside className="panel" data-scroll>
      <div className="ph">
        <h2>{title}</h2>
        {onClose && <IconButton icon="x" label={closeLabel ?? tx.ui.cancel} onClick={onClose} />}
      </div>
      <p className="psub">{summary}</p>
      <div className="spark" aria-hidden="true">
        {weeks.map((w, i) => (
          <i key={i} className={cx(w.isNew && 'new')} style={{ height: `${Math.round((w.count / max) * 100)}%` }} />
        ))}
      </div>
      {groups.map((g, gi) => (
        <section key={gi}>
          <h3 className="sect">{g.label}</h3>
          <ul>
            {g.revisions.map((r) => (
              <li key={r.rev}>
                <div className={cx('rev', r.rev === selected && 'sel')}>
                  {r.avatar}
                  <button type="button" style={{ textAlign: 'left', minWidth: 0 }} onClick={() => onSelect(r.rev)} aria-pressed={r.rev === selected}>
                    <span className="ti" style={{ display: 'block' }}>{r.title}</span>
                    <span className="me" style={{ display: 'block' }}>{r.meta}</span>
                  </button>
                  <span className="ag">{r.age}</span>
                  {r.rev === selected && (
                    <div className="acts">
                      <Button onClick={() => onSee(r.rev)}>{tx.ui.seeVersion}</Button>
                      <Button variant="danger" onClick={() => onRestore(r.rev)}>
                        {tx.ui.restoreIt}
                      </Button>
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </aside>
  );
}
