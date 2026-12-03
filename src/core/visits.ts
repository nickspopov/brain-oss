// The caller's Today visits (spec §6.5, §9.3.1 `mark_visit`): one row per person, keyed only by the authenticated
// principal; nobody else's row is ever read or written. `today({mark_visit:true})` sets `last_today_at` := now on every
// call and starts a new visit (`prev_visit_at := visit_at; visit_at := now`) only when the previous
// `last_today_at` is more than 30 minutes ago. Agents never read or write visits.
import { getVisit, markVisit } from '../store/visits.js';
import type { AccessContext } from './guard.js';

/** A Today load more than this after the previous one starts a new visit. */
export const NEW_VISIT_AFTER_MS = 30 * 60 * 1000;

export interface Visit {
  /** Start of the current visit; null before the first `today({mark_visit:true})`. */
  visit_at: number | null;
  /** Start of the previous visit; null when there is none. */
  prev_visit_at: number | null;
}

/** The caller's visit times, after recording this Today load when `mark` is set (persons only). */
export function todayVisit(ctx: AccessContext, mark: boolean, now: number): Visit {
  if (ctx.principal.kind !== 'human') return { visit_at: null, prev_visit_at: null };
  const row = mark ? markVisit(ctx.core.db, ctx.principal.id, now, NEW_VISIT_AFTER_MS) : getVisit(ctx.core.db, ctx.principal.id);
  return row ? { visit_at: row.visit_at, prev_visit_at: row.prev_visit_at } : { visit_at: null, prev_visit_at: null };
}
