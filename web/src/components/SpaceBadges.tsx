// Space rules as exceptions only: a tag appears only when a setting differs from the default — Review (approval,
// notify me, custom), a TTL, protected paths, archived. No tag for defaults and none for the viewer's own role.
import type { ReviewMode } from '../api/types';
import { REVIEW_LABEL } from '../lib/format';
import { tx } from '../i18n';
import { Tag } from '../ui/Tag';

export interface SpaceRulesInput {
  review_mode: ReviewMode;
  executable: boolean;
  ttl_days?: number | null | undefined;
  protected_paths: string[];
  archived?: boolean;
}

/** Whether a space has any rule worth a tag. */
export function hasRules(space: SpaceRulesInput): boolean {
  return space.review_mode !== 'off' || space.executable || (space.ttl_days ?? null) !== null || space.protected_paths.length > 0 || !!space.archived;
}

/** The tags, as a fragment: the caller places them (a row's meta line, a header's tag row). */
export function SpaceBadges({ space }: { space: SpaceRulesInput }) {
  const ttl = space.ttl_days ?? null;
  if (!hasRules(space)) return null;
  return (
    <>
      {space.review_mode !== 'off' && !space.executable && <Tag tone="warn">{REVIEW_LABEL[space.review_mode]}</Tag>}
      {space.executable && (
        <Tag title={tx.spaceBadges.notifyTitle} tone="warn">
          {space.review_mode === 'off' ? tx.spaceBadges.notify : tx.spaceBadges.custom}
        </Tag>
      )}
      {ttl !== null && <Tag>{tx.spaceBadges.ttl(ttl)}</Tag>}
      {space.protected_paths.length > 0 && <Tag title={space.protected_paths.join(', ')}>{tx.spaceBadges.protected(space.protected_paths.join(', '))}</Tag>}
      {space.archived && <Tag tone="err">{tx.common.inArchive}</Tag>}
    </>
  );
}
