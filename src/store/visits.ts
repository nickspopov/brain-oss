// Today visit times of a person (migration 0014, table visits), SQL only, no access checks.
// One row per principal, overwritten; keyed only by the authenticated principal.
import type { Db } from '../db/open.js';

export interface VisitRow {
  principal_id: string;
  visit_at: number;
  prev_visit_at: number | null;
  /** Time of the last today({mark_visit:true}); used only for the new-visit rule. */
  last_today_at: number;
}

export function getVisit(db: Db, principalId: string): VisitRow | undefined {
  return db.prepare('SELECT principal_id, visit_at, prev_visit_at, last_today_at FROM visits WHERE principal_id = ?').get(principalId) as
    | VisitRow
    | undefined;
}

/**
 * Records a Today load of `principalId` in one statement: `last_today_at` := now on every call;
 * `prev_visit_at` := `visit_at` and `visit_at` := now only when the previous `last_today_at` is more than
 * `newVisitAfterMs` before now (the first call creates the row with no previous visit). Returns the new row.
 */
export function markVisit(db: Db, principalId: string, now: number, newVisitAfterMs: number): VisitRow {
  db.prepare(
    `INSERT INTO visits (principal_id, visit_at, prev_visit_at, last_today_at) VALUES (?, ?, NULL, ?)
     ON CONFLICT (principal_id) DO UPDATE SET
       prev_visit_at = CASE WHEN visits.last_today_at < excluded.last_today_at - ? THEN visits.visit_at ELSE visits.prev_visit_at END,
       visit_at = CASE WHEN visits.last_today_at < excluded.last_today_at - ? THEN excluded.visit_at ELSE visits.visit_at END,
       last_today_at = excluded.last_today_at`,
  ).run(principalId, now, now, newVisitAfterMs, newVisitAfterMs);
  return getVisit(db, principalId)!;
}
