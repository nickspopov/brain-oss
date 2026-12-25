// Write routing: a write or a proposal.
// A role below propose is cut off by guard (not_found / forbidden) before this step.
import type { Role, SpaceRow, Trust } from '../store/types.js';
import { atLeast } from './access/resolve.js';
import { OpError } from './errors.js';
import { requireDoc, type AccessContext } from './guard.js';
import { parseProtectedPaths } from './spaces.js';
import { pathKey } from './paths.js';

export type Route = 'commit' | 'propose';

export function isProtectedPath(space: SpaceRow, path: string): boolean {
  const key = pathKey(path);
  return parseProtectedPaths(space).some((p) => pathKey(p) === key);
}

/** The routing table, in order. */
export function routeWrite(space: SpaceRow, path: string, role: Role, trust: Trust): Route {
  const admin = atLeast(role, 'admin');
  if (isProtectedPath(space, path) && !admin) return 'propose';
  if (role === 'propose') return 'propose';
  if (space.review_mode === 'all' && !admin) return 'propose';
  if (space.review_mode === 'limited' && trust === 'limited' && !admin) return 'propose';
  return 'commit';
}

/**
 * 1.24 `read.write_route`, people only: what a `write` of this live text document by the caller would do now
 * (`commit` or `propose`); undefined when the caller cannot write it (role below propose), for agents, and for
 * deleted or binary documents. The same guard and routing as `writeDocument`, so the UI can offer an in-place edit
 * (task-list checkboxes) only where it would commit.
 */
export function writeRouteFor(ctx: AccessContext, docId: string): Route | undefined {
  if (ctx.principal.kind !== 'human') return undefined;
  const access = requireDoc(ctx, { id: docId }, 'read', { includeDeleted: true });
  if (access.doc.deleted_at !== null || access.doc.kind !== 'text' || !atLeast(access.role, 'propose')) return undefined;
  return routeWrite(access.space, access.doc.path, access.role, ctx.principal.trust);
}

/** Refusal for a write that would become a proposal. */
export function reviewRequired(space: SpaceRow, role: Role): OpError {
  return new OpError(
    'forbidden',
    { required_role: 'admin', your_role: role, reason: 'review_required' },
    `Your changes here need review (your role in ${space.slug}: ${role}), and this one cannot become a proposal. Ask an admin of this space to make it.`,
  );
}

/**
 * A write that requires review, for operations without proposals: `delete`, `move`, `restore`.
 * `write`, `edit`, `revert` in this situation create a proposal (core/documents, proposeInTx).
 */
export function requireDirectWrite(space: SpaceRow, path: string, role: Role, trust: Trust): void {
  if (routeWrite(space, path, role, trust) === 'propose') throw reviewRequired(space, role);
}

/** A revision needs a curator's attention: executable space and the author is not admin. */
export function needsAttention(space: SpaceRow, trust: Trust): boolean {
  return space.executable === 1 && trust !== 'admin';
}
