import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { cx } from './cx';
import { Icon } from './Icon';
import { Path } from './Path';

/**
 * TreeRow (`.tr`): icon · title · Path · meta. Folder (`dir`), indented (`in1`), quiet (AGENTS.md). With an action
 * (Move…) the row is not itself a link: the title is.
 */
export function TreeRow({ to, title, path, meta, dir, indent, quiet, action }: { to: string; title: string; path?: string; meta?: ReactNode; dir?: boolean; indent?: boolean; quiet?: boolean; action?: ReactNode }) {
  const cls = cx('tr', dir && 'dir', indent && 'in1', quiet && 'quiet');
  const body = (
    <>
      <Icon name={dir ? 'folder' : 'doc'} />
      <span className="ti t1" title={title}>
        {action ? <Link to={to}>{title}</Link> : title}
      </span>
      {path && <Path path={path} copy={false} />}
      {meta && <span className="me">{meta}</span>}
    </>
  );
  return (
    <li>
      {action ? (
        <div className={cls}>
          {body}
          {action}
        </div>
      ) : (
        <Link className={cls} to={to}>
          {body}
        </Link>
      )}
    </li>
  );
}
