// Read marks of a person (migration 0014, table read_marks), SQL only, no access checks.
// A mark = the revision of a document the principal last read completely, and when. Retention: marks with read_at
// older than READ_MARK_TTL_MS are deleted by the janitor, and every getter here ignores them before that (e.g.
// after restoring an old backup). A mark goes with its document by ON DELETE CASCADE.
import type { Db } from '../db/open.js';

/** 180 days: the read-mark horizon (the same as the audit-read horizon). */
export const READ_MARK_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export interface ReadMarkRow {
  doc_id: string;
  rev: number;
  read_at: number;
}

/** Oldest `read_at` a getter still returns at `now`. */
export const readMarkHorizon = (now: number): number => now - READ_MARK_TTL_MS;

/** The principal's mark of one document, absent when there is none or it is past the horizon. */
export function getReadMark(db: Db, principalId: string, docId: string, now: number): ReadMarkRow | undefined {
  return db
    .prepare('SELECT doc_id, rev, read_at FROM read_marks WHERE principal_id = ? AND doc_id = ? AND read_at >= ?')
    .get(principalId, docId, readMarkHorizon(now)) as ReadMarkRow | undefined;
}

/** The principal's marks within the horizon, newest read first, then doc id. */
export function readMarksOf(db: Db, principalId: string, now: number): ReadMarkRow[] {
  return db
    .prepare('SELECT doc_id, rev, read_at FROM read_marks WHERE principal_id = ? AND read_at >= ? ORDER BY read_at DESC, doc_id')
    .all(principalId, readMarkHorizon(now)) as ReadMarkRow[];
}

/** Records a complete read of `docId` at `rev` by the principal (overwrites its previous mark). */
export function setReadMark(db: Db, principalId: string, docId: string, rev: number, now: number): void {
  db.prepare(
    `INSERT INTO read_marks (principal_id, doc_id, rev, read_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (principal_id, doc_id) DO UPDATE SET rev = excluded.rev, read_at = excluded.read_at`,
  ).run(principalId, docId, rev, now);
}

/** Retention (janitor): deletes every mark with `read_at` before `before`; returns the number deleted. */
export function deleteReadMarksBefore(db: Db, before: number): number {
  return db.prepare('DELETE FROM read_marks WHERE read_at < ?').run(before).changes;
}
