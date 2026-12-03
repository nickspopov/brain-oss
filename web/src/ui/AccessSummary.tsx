import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { tx } from '../i18n';
import { Card } from './Card';
import { Icon } from './Icon';

/**
 * AccessSummary (`.sumcard`): "X will be able to" — ✓ lines (spaces and roles from `will_see`), one ✗ line
 * "n other spaces" (`wont_see_count`), `problems[]` with a fix link, a footnote. Never document names.
 */
export function AccessSummary({ name, will, wontCount, problems = [], footnote }: { name: string; will: { space: string; role: string }[]; wontCount: number; problems?: { text: string; fix?: string }[]; footnote?: ReactNode }) {
  return (
    <Card className="box sumcard" aria-live="polite">
      <div className="lab">{tx.ui.willBeAble(name)}</div>
      <ul>
        {will.map((w) => (
          <li key={w.space} className="yes">
            <Icon name="check" size="sm" />
            <span>
              <b>{w.space}</b> · {w.role}
            </span>
          </li>
        ))}
        {wontCount > 0 && (
          <li className="no">
            <Icon name="x" size="sm" />
            <span>{tx.ui.otherSpaces(wontCount)}</span>
          </li>
        )}
        {problems.map((p) => (
          <li key={p.text} className="prob">
            <Icon name="alert" size="sm" />
            <span>
              {p.text}
              {p.fix && (
                <>
                  {' '}
                  <Link className="link" to={p.fix}>
                    {tx.ui.fix}
                  </Link>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
      {footnote && <p className="foot">{footnote}</p>}
    </Card>
  );
}
