import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

/** Banner (`.banner`): icon · one sentence · one action. */
export function Banner({ icon = 'clock', children, action }: { icon?: IconName; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="banner" role="status">
      <Icon name={icon} />
      <p>{children}</p>
      {action}
    </div>
  );
}
