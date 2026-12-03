import type { ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

/** Message (`.msg`): avatar l · name · time · text in the reading face; `own` for the viewer's messages. */
export function Message({ avatar, name, time, timeTitle, own, children }: { avatar: ReactNode; name: ReactNode; time: string; timeTitle?: string; own?: boolean; children: ReactNode }) {
  return (
    <article className={cx('msg', own && 'own')}>
      {avatar}
      <div style={{ minWidth: 0 }}>
        <div className="hd">
          <b className="t1">{name}</b>
          <time title={timeTitle}>{time}</time>
        </div>
        <div className="tx">{children}</div>
      </div>
    </article>
  );
}

/** Day separator (`.daysep`). */
export function DaySeparator({ children }: { children: ReactNode }) {
  return <div className="daysep">{children}</div>;
}

/** End line (`.endline`): "Coder closed the conversation · when". */
export function EndLine({ children }: { children: ReactNode }) {
  return (
    <div className="endline">
      <Icon name="check" size="sm" />
      <span>{children}</span>
    </div>
  );
}
