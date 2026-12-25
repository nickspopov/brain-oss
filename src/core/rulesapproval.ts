// `space_rules_approve`: a space admin puts the pending revision of AGENTS.md in force without changing it.
import { auditWrite, inWriteTx, type WriteContext } from './documents.js';
import { invalidInput, OpError } from './errors.js';
import { requireDoc } from './guard.js';
import { approveHead, requireRulesApprover, RULES_PATH, spaceRules } from './rules.js';

export interface ApproveRulesOut {
  id: string;
  space: string;
  rev: number;
  /** It was approved already. */
  unchanged?: true;
}

/**
 * `id` and `rev` are what the caller has read: a newer revision, or another file at the same path, is never approved
 * unseen. `contentHash` also covers an id that an archive brought back with another text.
 */
export function approveRules(ctx: WriteContext, id: string, rev: number, contentHash?: string): ApproveRulesOut {
  return inWriteTx(ctx, () => {
    const { space, doc } = requireDoc(ctx, { id }, 'read');
    const rules = spaceRules(ctx, space);
    if (rules?.doc.id !== id) throw invalidInput('id', `This document is not the ${RULES_PATH} of a space.`);
    requireRulesApprover(ctx, space, rules);
    if (rev !== doc.head_rev || (contentHash !== undefined && contentHash !== doc.content_hash)) {
      const text = `${space.slug}/${RULES_PATH} is at rev ${doc.head_rev}, not the revision you read; read rev ${doc.head_rev}, then approve it. To go back to an older text, use revert.`;
      throw new OpError('conflict', { reason: 'stale', current_rev: doc.head_rev }, text);
    }
    const unchanged = rules.pending ? {} : { unchanged: true as const };
    if (rules.pending) approveHead(ctx, doc, ctx.principal.kind === 'human');
    auditWrite(ctx, { space_id: space.id, doc_id: id, rev }, rules.pending ? undefined : unchanged);
    return { id, space: space.slug, rev, ...unchanged };
  });
}
