import type { ReactNode } from 'react';
import { tx } from '../i18n';

/** ObserverNote (`.observer`): shown instead of a Composer when the viewer is not a party; actions message A or B. */
export function ObserverNote({ actions }: { actions: ReactNode }) {
  return (
    <div className="observer" role="note">
      <p>{tx.ui.observer}</p>
      {actions}
    </div>
  );
}
