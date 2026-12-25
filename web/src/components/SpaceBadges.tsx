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

/** The tags, as a fragment: the caller places them. `short`: one word each, the full rule as the tooltip (a list's row). */
export function SpaceBadges({ space, short = false }: { space: SpaceRulesInput; short?: boolean }) {
  const ttl = space.ttl_days ?? null;
  if (!hasRules(space)) return null;
  const t = tx.spaceBadges;
  const review = space.executable ? (space.review_mode === 'off' ? t.notify : t.custom) : REVIEW_LABEL[space.review_mode];
  return (
    <>
      {(space.review_mode !== 'off' || space.executable) && (
        <Tag title={[short && review, space.executable && t.notifyTitle].filter(Boolean).join('; ') || undefined} tone="warn">
          {short ? t.short.review : review}
        </Tag>
      )}
      {ttl !== null && <Tag title={short ? t.ttl(ttl) : undefined}>{short ? t.short.ttl(ttl) : t.ttl(ttl)}</Tag>}
      {space.protected_paths.length > 0 && (
        <Tag title={short ? t.protected(space.protected_paths.join(', ')) : space.protected_paths.join(', ')}>{short ? t.short.protected : t.protected(space.protected_paths.join(', '))}</Tag>
      )}
      {space.archived && <Tag tone="err">{tx.common.inArchive}</Tag>}
    </>
  );
}
