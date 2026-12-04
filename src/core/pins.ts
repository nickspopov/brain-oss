// Places (spec §9.2 `spaces` fields, §9.3.2 `space_pin`): the caller's private pins and the home rule.
// Pins are keyed only by the authenticated principal. Stored pins of spaces the caller can no longer see are kept
// but never listed or counted: positions are dense 1..n over the visible pins only.
import { deletePin, listPins, placePin } from '../store/pins.js';
import { adminPrincipalList } from './admin.js';
import { recordAudit } from './audit.js';
import type { WriteContext } from './documents.js';
import { invalidInput } from './errors.js';
import { hasAdminCapability, requireSpace, visibleSpaces, type AccessContext } from './guard.js';
import { homeSpaceOf } from './homespace.js';

/** Dense position (1..n) of each visible pinned space of the caller, by space id. */
export function visiblePinOrder(ctx: AccessContext, visibleIds?: ReadonlySet<string>): Map<string, number> {
  const visible = visibleIds ?? new Set(visibleSpaces(ctx).map((v) => v.space.id));
  const out = new Map<string, number>();
  for (const p of listPins(ctx.core.db, ctx.principal.id)) {
    if (visible.has(p.space_id)) out.set(p.space_id, out.size + 1);
  }
  return out;
}

export const NOT_PINNED_TEXT = 'not one of your pinned spaces';

/**
 * `space_pin`: pin (before a visible pinned neighbour, else last) or unpin a space the caller can see. The space is
 * checked first (`requireSpace` read: invisible ≡ missing); a supplied `before` only among the caller's currently
 * visible pins other than the space itself — missing, invisible, unpinned and stored-but-hidden all give the same
 * `invalid_input`, before any mutation (also on an unpin, where a valid anchor has no further effect).
 * The audit row carries neither the space nor the pin state (pins are personal data, §10.8).
 */
export function pinSpace(ctx: WriteContext, slug: string, pinned: boolean, before: string | undefined): { space: string; pinned: boolean } {
  const { space } = requireSpace(ctx, slug, 'read');
  let beforeId: string | null = null;
  // A supplied anchor is validated before anything is written, when pinning and when unpinning alike (an unpin with
  // a refused `before` is the same invalid_input and removes nothing).
  if (before !== undefined) {
    const anchor = ctx.snapshot.spaceBySlug.get(before);
    if (!anchor || anchor.id === space.id || !visiblePinOrder(ctx).has(anchor.id)) throw invalidInput('before', NOT_PINNED_TEXT);
    beforeId = anchor.id;
  }
  ctx.core.db
    .transaction(() => {
      if (pinned) placePin(ctx.core.db, ctx.principal.id, space.id, beforeId);
      else deletePin(ctx.core.db, ctx.principal.id, space.id);
      recordAudit(ctx.core, {
        principal_id: ctx.principal.id,
        token_id: ctx.tokenId,
        via: ctx.via,
        route: ctx.route,
        op: ctx.op,
        outcome: 'ok',
        request_id: ctx.requestId,
        ip: ctx.ip,
      });
    })
    .immediate();
  return { space: space.slug, pinned };
}

/**
 * The home rule (§9.2), used wherever a home is named: space id → the owner's name, only when (i) the space is the
 * caller's own home (`whoami.home_space`), or (ii) the caller has the admin capability and the assignment is in
 * `adminPrincipalList(ctx, true)` (`home_space`) — and in both cases the space is in the caller's `visibleSpaces`.
 * Nothing is inferred from slugs, `AGENTS.md` or curator access to `unsorted/`.
 */
export function homeOwners(ctx: AccessContext): Map<string, string> {
  const out = new Map<string, string>();
  const own = homeSpaceOf(ctx);
  if (own) out.set(own.id, ctx.principal.name);
  if (!hasAdminCapability(ctx.principal)) return out;
  const visible = new Set(visibleSpaces(ctx).map((v) => v.space.id));
  const assigned = adminPrincipalList(ctx, true)
    .filter((p) => p.home_space !== null)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const p of assigned) {
    const space = ctx.snapshot.spaceBySlug.get(p.home_space!);
    if (space && visible.has(space.id) && !out.has(space.id)) out.set(space.id, p.name);
  }
  return out;
}
