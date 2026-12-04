// The related resolver (spec §9.2): the one function that turns a stored or requested link ({kind, id}) into what this
// caller may see of its target, used by handoff_send (validation), handoff_inbox, read, today, conversations and
// conversation_get. A target that fails is treated exactly like a missing one: on send the same `invalid_input`, for a
// reader the link is dropped with no remnant (never counted, never a placeholder).
//
// Order of checks (binding, §9.0.2g):
// 1. The target's space: any target — message or plain document — in a space where the caller is message-only (Guest,
//    external; `isMessageOnly`) fails, before `visibleMessage` or `requireDoc`. Neither excludes those spaces by itself:
//    `visibleMessage` admits them, and `requireDoc({id})` admits a Guest's addressed read of her own folder there, which
//    is not a discovery right.
// 2. A document backed by a handoff message resolves as `message` (whatever the requested kind) and must pass the exact
//    row check `visibleMessage`; a `message` link to a document without an envelope fails (wrong kind).
// 3. A plain document passes `requireDoc(ctx, {id}, 'read')`, live only.
// Title: the subject of that visible message, or the current title of that readable document.
import { getDocLocation } from '../store/documents.js';
import { OpError } from './errors.js';
import { isMessageOnly, requireDoc, type AccessContext } from './guard.js';
import { getMessage, visibleMessage, type MessageListRow } from './inbox.js';

export type RelatedKind = 'message' | 'doc';

export interface RelatedLink {
  kind: RelatedKind;
  id: string;
}

/** A target the caller may see. `row` is the visible message (kind message); `space`/`path` for a document. */
export type ResolvedTarget =
  | { kind: 'message'; id: string; title: string; row: MessageListRow }
  | { kind: 'doc'; id: string; title: string; space: string; path: string };

/** What the caller may see of one link target, or undefined (missing, invisible, trashed, wrong kind, message-only space). */
export function resolveRelated(ctx: AccessContext, link: RelatedLink): ResolvedTarget | undefined {
  const loc = getDocLocation(ctx.core.db, link.id);
  if (!loc) return undefined;
  const space = ctx.snapshot.spaceById.get(loc.space_id);
  // Step 1: the target's space, first, for every caller and every kind.
  if (!space || isMessageOnly(ctx, space)) return undefined;
  if (getMessage(ctx.core.db, link.id)) {
    const row = visibleMessage(ctx, link.id);
    return row ? { kind: 'message', id: row.doc_id, title: row.title, row } : undefined;
  }
  if (link.kind === 'message') return undefined;
  try {
    const access = requireDoc(ctx, { id: link.id }, 'read');
    if (access.doc.deleted_at !== null) return undefined;
    return { kind: 'doc', id: access.doc.id, title: access.doc.title, space: access.space.slug, path: access.doc.path };
  } catch (err) {
    if (err instanceof OpError) return undefined;
    throw err;
  }
}

/** The reader's view of stored links, in stored order: failed targets dropped silently. */
export function resolveAll(ctx: AccessContext, links: readonly RelatedLink[]): ResolvedTarget[] {
  const out: ResolvedTarget[] = [];
  for (const l of links) {
    const t = resolveRelated(ctx, l);
    if (t) out.push(t);
  }
  return out;
}

/** `related` of a message as `handoff_inbox` and `read.handoff` (and `today`) show it: kind, id, title. */
export interface RelatedOut {
  kind: RelatedKind;
  id: string;
  title: string;
}

export const relatedOut = (t: ResolvedTarget): RelatedOut => ({ kind: t.kind, id: t.id, title: t.title });
