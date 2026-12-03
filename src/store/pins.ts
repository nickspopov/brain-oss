// Private space pins of a person (migration 0014, table space_pins), SQL only, no access checks.
// Keyed only by the authenticated principal; which pins are visible (and their dense positions) is decided in core.
import type { Db } from '../db/open.js';

export interface PinRow {
  space_id: string;
  ord: number;
}

/** Every stored pin of the principal, including pins of spaces it can no longer see, in pin order. */
export function listPins(db: Db, principalId: string): PinRow[] {
  return db.prepare('SELECT space_id, ord FROM space_pins WHERE principal_id = ? ORDER BY ord, space_id').all(principalId) as PinRow[];
}

/**
 * Pins `spaceId` for the principal, placed directly before `beforeSpaceId` (one of its stored pins), or last when
 * `beforeSpaceId` is null or not pinned. Re-pinning moves the pin. The stored ordinals are rewritten 1..n.
 */
export function placePin(db: Db, principalId: string, spaceId: string, beforeSpaceId: string | null): void {
  db.transaction(() => {
    const order = listPins(db, principalId)
      .map((p) => p.space_id)
      .filter((id) => id !== spaceId);
    const at = beforeSpaceId === null ? -1 : order.indexOf(beforeSpaceId);
    order.splice(at < 0 ? order.length : at, 0, spaceId);
    const upsert = db.prepare(
      'INSERT INTO space_pins (principal_id, space_id, ord) VALUES (?, ?, ?) ON CONFLICT (principal_id, space_id) DO UPDATE SET ord = excluded.ord',
    );
    order.forEach((id, i) => upsert.run(principalId, id, i + 1));
  })();
}

/** Removes the principal's pin of `spaceId`; true when there was one. */
export function deletePin(db: Db, principalId: string, spaceId: string): boolean {
  return db.prepare('DELETE FROM space_pins WHERE principal_id = ? AND space_id = ?').run(principalId, spaceId).changes > 0;
}
