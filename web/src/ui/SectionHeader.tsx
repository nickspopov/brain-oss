import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Icon } from './Icon';

/**
 * SectionHeader (`.sh`): label · count · right-aligned "more →" link. The count is hidden at 0 unless `showZero`
 * ("Waiting for you 0").
 */
export function SectionHeader({
  id,
  label,
  count,
  showZero,
  more,
  level = 2,
}: {
  id?: string;
  label: ReactNode;
  count?: number;
  showZero?: boolean;
  more?: { to: string; label: string } | ReactNode;
  level?: 2 | 3;
}) {
  const H = level === 2 ? 'h2' : 'h3';
  const isLink = (m: unknown): m is { to: string; label: string } => !!m && typeof m === 'object' && 'to' in m && 'label' in m;
  const moreNode: ReactNode = isLink(more) ? (
    <Link className="more" to={more.to}>
      {more.label}
      <Icon name="arrow" size="sm" />
    </Link>
  ) : (
    (more as ReactNode)
  );
  return (
    <div className="sh">
      <H id={id}>{label}</H>
      {count !== undefined && (count > 0 || showZero) && <span className="n num">{count}</span>}
      {moreNode}
    </div>
  );
}
