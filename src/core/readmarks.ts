// Read marks of a person (spec §9.2 `read`, §10.8): the revision of a document the person last read completely
// from a UI session, and the two `read` output fields built from it. Persons only: agents never read or write marks
// (the fields are absent for them). Rows are keyed by the authenticated principal; no other principal ever sees them.
//
// A mark is written only when all hold: a human caller with a UI session, a complete read (format full, no section,
// offset 0, not truncated, utf8) of the live head, and the document is not a handoff message and its space is not
// message-only for the caller. The same two exclusions and the 180-day horizon apply again on retrieval, so a stored
// mark of a message document, of a space that became message-only, or an old one (e.g. after restoring an old backup)
// is treated as absent. Separate from the credential-keyed partial-read state (readstate.ts).
import { getReadMark, setReadMark } from '../store/readmarks.js';
import { isMessageOnly, requireDoc, revisionsOf, type AccessContext, type DocAccess } from './guard.js';
import { getMessage } from './inbox.js';

export interface ReadMarkFields {
  /** The caller's own mark, as it was before this call. */
  you_read_rev?: number;
  /** Revisions after `you_read_rev` in the document's public history (count only). */
  new_since_you_read?: number;
}

/** Whether marks exist at all for this caller and document (person; not a message; space not message-only for the caller). */
function markable(ctx: AccessContext, access: DocAccess): boolean {
  return ctx.principal.kind === 'human' && getMessage(ctx.core.db, access.doc.id) === undefined && !isMessageOnly(ctx, access.space);
}

/** The caller's current mark of a document it can read, with the retrieval exclusions; undefined when absent. */
export function currentMark(ctx: AccessContext, access: DocAccess): number | undefined {
  if (!markable(ctx, access)) return undefined;
  return getReadMark(ctx.core.db, ctx.principal.id, access.doc.id, ctx.core.now())?.rev;
}

/** Revisions with a number above `rev` in the public history projection (`revisionsOf`/`filterRevisions`). */
export function revisionsSince(ctx: AccessContext, access: DocAccess, rev: number): number {
  const head = access.doc.head_rev;
  if (rev >= head) return 0;
  return revisionsOf(ctx, access, head + 1, head - rev).filter((r) => r.rev > rev).length;
}

/**
 * After a successful `read` of `docId`: the two output fields (captured before this call advances the mark) and,
 * when `complete` and the caller reads from a UI session, the new mark at the live head.
 */
export function readMarkStep(ctx: AccessContext, docId: string, complete: boolean, sessionId: string | undefined): ReadMarkFields {
  if (ctx.principal.kind !== 'human') return {};
  const access = requireDoc(ctx, { id: docId }, 'read', { includeDeleted: true });
  if (!markable(ctx, access)) return {};
  const prior = currentMark(ctx, access);
  if (complete && sessionId !== undefined && access.doc.deleted_at === null) {
    setReadMark(ctx.core.db, ctx.principal.id, access.doc.id, access.doc.head_rev, ctx.core.now());
  }
  return prior === undefined ? {} : { you_read_rev: prior, new_since_you_read: revisionsSince(ctx, access, prior) };
}
