import type { ReactNode } from 'react';
import { tx } from '../i18n';
import { Card } from './Card';
import { Icon } from './Icon';

/** AllClear (`.allclear`): check ring · "Nothing is waiting for you" · this week's handled count and last decision · action. */
export function AllClear({ summary, action }: { summary: ReactNode; action?: ReactNode }) {
  return (
    <Card className="allclear">
      <span className="ring">
        <Icon name="check" size="lg" />
      </span>
      <div className="b">
        <div className="ti">{tx.ui.allClear}</div>
        <div className="me">{summary}</div>
      </div>
      {action}
    </Card>
  );
}
