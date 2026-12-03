// Unsorted notes across spaces (the `curation_unsorted_list` query, extracted unchanged so that `today` S3 runs the
// handler's own query): live documents under `unsorted/` in every non-archived space the caller can see, each through
// the same guard as `read`. No role check here: callers decide who may use it (`requires: 'curator'` on the
// operation; `today` only when `curation_unsorted_list` is in the caller's tool set).
import { visibleDocsIn, visibleSpaces, type AccessContext, type DocumentView } from './guard.js';
import { allPrincipals } from './principals.js';
import type { SpaceRow } from '../store/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const UNSORTED = 'unsorted/';

export interface UnsortedRow {
  slug: string;
  space: SpaceRow;
  doc: DocumentView;
}

export interface UnsortedFilter {
  /** Only this space (slug). */
  space?: string | undefined;
  /** Only notes at least this many days old (exactly N days old counts as older than N days). */
  olderThanDays?: number | undefined;
  /** Only notes created by the principal with this name. */
  author?: string | undefined;
  /** The caller's clock reading for the age threshold (default: now). */
  now?: number | undefined;
}

/** Thresholds compare timestamps: exactly N days old counts as older than N days. */
export const olderThan = (now: number, ms: number, days: number): boolean => ms <= now - days * DAY_MS;

/** Every visible unsorted note matching the filter, oldest first (then space slug, then path). */
export function unsortedRows(ctx: AccessContext, filter: UnsortedFilter = {}): UnsortedRow[] {
  const now = filter.now ?? ctx.core.now();
  const names = filter.author !== undefined ? new Map(allPrincipals(ctx.core).map((p) => [p.id, p.name])) : undefined;
  const rows: UnsortedRow[] = [];
  for (const { space } of visibleSpaces(ctx)) {
    if (space.archived_at !== null) continue;
    if (filter.space !== undefined && space.slug !== filter.space) continue;
    for (const doc of visibleDocsIn(ctx, space, UNSORTED, false)) {
      if (filter.olderThanDays !== undefined && !olderThan(now, doc.created_at, filter.olderThanDays)) continue;
      if (names !== undefined && names.get(doc.created_by ?? '') !== filter.author) continue;
      rows.push({ slug: space.slug, space, doc });
    }
  }
  rows.sort((a, b) => a.doc.created_at - b.doc.created_at || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) || (a.doc.path < b.doc.path ? -1 : 1));
  return rows;
}
