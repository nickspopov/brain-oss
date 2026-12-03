import { useState, type ReactNode } from 'react';
import { tx } from '../i18n';
import { cx } from './cx';
import { Icon } from './Icon';

/** DigestDay (`.day`): a day label over its events. */
export function DigestDay({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="day">{label}</h3>
      <ul>{children}</ul>
    </section>
  );
}

/** DigestEvent (`.ev`): time · avatar or kind icon · sentence (links to objects) · optional note (`flag` = warn). */
export function DigestEvent({ time, timeTitle, lead, children, note, flag, routine }: { time?: string; timeTitle?: string; lead: ReactNode; children: ReactNode; note?: ReactNode; flag?: boolean; routine?: boolean }) {
  return (
    <li className={cx('ev', routine && 'routine')}>
      <time title={timeTitle}>{time}</time>
      {lead}
      <div>
        <p>{children}</p>
        {note && <p className={cx('note', flag && 'flag')}>{note}</p>}
      </div>
    </li>
  );
}

/** A folded line (`.ev.folded`): "n routine events · …"; a click expands the events in place. */
export function DigestFolded({ count, summary, children, defaultOpen = false }: { count: number; summary: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <li>
      <button type="button" className="ev folded" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span />
        <span className="lead">
          <Icon name="right" size="sm" />
        </span>
        <p className="t1">
          <b>{tx.ui.routine(count)}</b> · {summary}
        </p>
      </button>
      {open && <ul>{children}</ul>}
    </li>
  );
}
