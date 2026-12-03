import type { ReactNode } from 'react';
import { Icon } from './Icon';

/** ActivityRow (`.act`): avatar · one sentence (the agent's latest notable act) · time · space. */
export function ActivityRow({ avatar, children, meta }: { avatar: ReactNode; children: ReactNode; meta: ReactNode }) {
  return (
    <li className="act">
      {avatar}
      <div className="b">
        <p>{children}</p>
        <div className="me t1">{meta}</div>
      </div>
    </li>
  );
}

/** The last, quiet row: "n agents, nothing notable in 7 days". */
export function ActivityQuiet({ children }: { children: ReactNode }) {
  return (
    <li className="act quiet">
      <span className="lead">
        <Icon name="right" size="sm" />
      </span>
      <p>{children}</p>
    </li>
  );
}
