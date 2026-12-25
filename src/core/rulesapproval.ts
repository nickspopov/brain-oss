// `space_rules_approve`: a space admin puts the pending revision of AGENTS.md in force without changing it.
import { auditWrite, inWriteTx, type WriteContext } from './documents.js';
import { conflict, notFound, OpError } from './errors.js';
import { requireSpace } from './guard.js';
import { approveHead, requireRulesApprover, RULES_PATH, spaceRules } from './rules.js';

export interface ApproveRulesOut {
  space: string;
  rev: number;
  /** It was in force and approved already. */
  unchanged?: true;
}

/** `rev` is the revision the caller has read: a newer one is never approved unseen. */
export function approveRules(ctx: WriteContext, slug: string, rev: number): ApproveRulesOut {
  return inWriteTx(ctx, () => {
    const { space } = requireSpace(ctx, slug, 'admin');
    const rules = spaceRules(ctx, space);
    if (!rules) throw notFound();
    requireRulesApprover(ctx, space, rules);
    const head = rules.doc.head_rev;
    if (rev > head) throw new OpError('invalid_input', { issues: [{ path: 'rev', message: `${RULES_PATH} is at rev ${head}.` }] });
    const where = { space_id: space.id, doc_id: rules.doc.id, rev };
    if (!rules.pending && (rev === rules.inForce!.rev || rev === head)) {
      auditWrite(ctx, where, { unchanged: true });
      return { space: space.slug, rev, unchanged: true };
    }
    if (rev !== head) {
      const text = `${space.slug}/${RULES_PATH} is at rev ${head}, you passed ${rev}; read rev ${head}, then approve it. To go back to an older text, use revert.`;
      throw new OpError('conflict', conflict('stale', { current_rev: head }).details, text);
    }
    approveHead(ctx, rules.doc);
    auditWrite(ctx, where);
    return { space: space.slug, rev };
  });
}
