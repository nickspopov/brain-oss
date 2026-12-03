import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { tx } from '../i18n';
import { cx } from './cx';
import { Icon } from './Icon';

/** DocRail (`.toc`): On this page (headings) · Mentioned in (from `mentions`) · History summary; hidden on a phone. */
export function DocRail({
  headings,
  current,
  mentions,
  history,
}: {
  headings: { id: string; text: string }[];
  current?: string;
  mentions?: { to: string; title: string; meta: string }[];
  history?: ReactNode;
}) {
  return (
    <aside className="toc">
      {headings.length > 0 && (
        <nav aria-label={tx.ui.onThisPage}>
          <div className="lab">{tx.ui.onThisPage}</div>
          {headings.map((h) => (
            <a key={h.id} href={`#${h.id}`} className={cx('h', h.id === current && 'on')}>
              {h.text}
            </a>
          ))}
        </nav>
      )}
      {mentions && mentions.length > 0 && (
        <section>
          <div className="lab">{tx.ui.mentionedIn}</div>
          {mentions.map((m) => (
            <Link key={m.to} to={m.to} className="ref">
              <Icon name="doc" size="sm" />
              <span className="b">
                <span className="ti c2">{m.title}</span>
                <span className="me t1">{m.meta}</span>
              </span>
            </Link>
          ))}
        </section>
      )}
      {history && (
        <section>
          <div className="lab">{tx.ui.history}</div>
          {history}
        </section>
      )}
    </aside>
  );
}
