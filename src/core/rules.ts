// The working rules of a space: the newest revision of its root AGENTS.md that a space admin wrote or approved. Anyone
// with `write` may still edit the file; until an admin approves, agents keep getting the revision in force and are told
// that a newer one waits. Everything that hands out rules reads them here, never the head of the document.
import { getLiveDocViewByPathKey, type DocumentView } from '../store/documents.js';
import { getPrincipalById } from '../store/principals.js';
import { getRevisionView, listRevisionViews, type RevisionView } from '../store/revisions.js';
import { clearRulesApprovals, newestRulesApproval, putRulesApproval, rulesFilledAt, setRulesFilledAt } from '../store/rules.js';
import type { Kind, SpaceRow, Trust } from '../store/types.js';
import type { Core } from './context.js';
import { forbidden, OpError } from './errors.js';
import { atLeast, contextForRow, isSpaceAdmin, readableAgentsMd, roleAt, type AccessContext } from './guard.js';
import { pathKey } from './paths.js';
import { allSpaces } from './spaces.js';

export const RULES_PATH = 'AGENTS.md';
const RULES_KEY = 'agents.md';

export const isRulesPath = (path: string): boolean => pathKey(path) === RULES_KEY;

export interface RulesAuthor {
  name: string;
  kind: Kind;
  trust: Trust;
}

/** The revision agents follow. */
export interface RulesInForce {
  id: string;
  rev: number;
  content_hash: string;
  size: number;
  author: RulesAuthor;
  /** The admin who approved it, if not its author. */
  approved_by?: string;
  /** In force since before approvals existed; no admin wrote or approved it. */
  legacy?: true;
}

export interface SpaceRules {
  doc: DocumentView;
  /** Undefined: the file exists, but nobody who could make it the rules has. */
  inForce?: RulesInForce;
  /** The head revision, when an admin still has to approve it. */
  pending?: { rev: number; author: RulesAuthor };
}

function stateOf(core: Core, doc: DocumentView): SpaceRules {
  const head = { rev: doc.head_rev, author: { name: doc.author_name, kind: doc.author_kind, trust: doc.author_trust } };
  const row = newestRulesApproval(core.db, doc.id);
  const r = row && getRevisionView(core.db, doc.id, row.rev);
  if (!row || !r) return { doc, pending: head };
  const approver = row.approver_name ?? r.approver_name;
  const legacy = row.basis === 'legacy';
  const inForce: RulesInForce = {
    id: doc.id,
    rev: r.rev,
    content_hash: r.content_hash,
    size: r.size,
    author: { name: r.author_name, kind: r.author_kind, trust: r.author_trust },
    ...(approver !== null && approver !== r.author_name ? { approved_by: approver } : {}),
    ...(legacy ? { legacy: true as const } : {}),
  };
  // A later revision with the same text (a rename, an edit taken back) changes nothing.
  return r.content_hash === doc.content_hash && !legacy ? { doc, inForce } : { doc, inForce, pending: head };
}

/** The rules of a space as this caller may see them; undefined without a text AGENTS.md the caller can read. */
export function spaceRules(ctx: AccessContext, space: SpaceRow): SpaceRules | undefined {
  const doc = readableAgentsMd(ctx, space);
  return doc && stateOf(ctx.core, doc);
}

/** Whether revision `rev` of the document has the text in force. */
export function isInForce(rules: SpaceRules, rev: number): boolean {
  const f = rules.inForce;
  return f !== undefined && (f.rev === rev || (rev === rules.doc.head_rev && f.content_hash === rules.doc.content_hash));
}

/** Whether what the caller writes there is the space's rules: role admin on the space itself and on the document. */
function decides(ctx: AccessContext, space: SpaceRow, docId: string): boolean {
  return ctx.principal.kind === 'system' || (isSpaceAdmin(ctx, space) && atLeast(roleAt(ctx, space, RULES_KEY, docId), 'admin'));
}

/** In an executable space only a person approves text of an author whose trust is not admin (as for proposals). */
function needsPerson(ctx: AccessContext, space: SpaceRow, rules: SpaceRules): boolean {
  if (space.executable !== 1 || ctx.principal.kind === 'human') return false;
  const from = rules.inForce && !rules.inForce.legacy ? rules.inForce.rev : 0;
  const n = rules.doc.head_rev - from;
  return listRevisionViews(ctx.core.db, rules.doc.id, rules.doc.head_rev + 1, n).some((r) => r.author_trust !== 'admin');
}

/** Whether the caller can approve the pending revision now. */
export function canApproveRules(ctx: AccessContext, space: SpaceRow, rules: SpaceRules): boolean {
  return rules.pending !== undefined && decides(ctx, space, rules.doc.id) && !needsPerson(ctx, space, rules);
}

/** Refuses a caller who may not approve the pending revision. */
export function requireRulesApprover(ctx: AccessContext, space: SpaceRow, rules: SpaceRules): void {
  if (!decides(ctx, space, rules.doc.id)) throw forbidden('admin');
  if (needsPerson(ctx, space, rules)) throw new OpError('forbidden', { required_role: 'admin', reason: 'human_required' });
}

export function approveHead(ctx: AccessContext, doc: DocumentView): void {
  putRulesApproval(ctx.core.db, { doc_id: doc.id, rev: doc.head_rev, basis: 'admin', approved_by: ctx.principal.id, approved_at: ctx.core.now() });
}

/** An admin sent the text that is already there: that approves it. */
export function approveUnchanged(ctx: AccessContext, space: SpaceRow, doc: DocumentView): void {
  if (doc.path_key !== RULES_KEY || doc.kind !== 'text') return;
  if (canApproveRules(ctx, space, stateOf(ctx.core, doc))) approveHead(ctx, doc);
}

const isLiveRules = (d: DocumentView | undefined): boolean => d !== undefined && d.deleted_at === null && d.path_key === RULES_KEY && d.kind === 'text';

/**
 * After a revision, in its transaction: one by a space admin is approved; a file that stopped being the rules forgets its
 * approvals. `partial` = an edit: it keeps the rest of the text, so it approves that only if its author could.
 */
export function trackRules(ctx: AccessContext, space: SpaceRow, before: DocumentView | undefined, after: DocumentView, partial: boolean): void {
  if (!isLiveRules(after)) {
    if (isLiveRules(before)) clearRulesApprovals(ctx.core.db, after.id);
    return;
  }
  // A change of letter case in the path says nothing about the text.
  if (isLiveRules(before) && before!.content_hash === after.content_hash) return;
  if (!decides(ctx, space, after.id) || (partial && before && needsPerson(ctx, space, stateOf(ctx.core, before)))) return;
  approveHead(ctx, after);
}

/** Rules in force are taken away (deleted, moved) only by those who can make them. */
export function requireRulesRemovable(ctx: AccessContext, space: SpaceRow, doc: DocumentView): void {
  if (!isLiveRules(doc) || decides(ctx, space, doc.id) || !stateOf(ctx.core, doc).inForce) return;
  throw new OpError(
    'forbidden',
    { required_role: 'admin', your_role: roleAt(ctx, space, doc.path_key, doc.id), reason: 'rules_in_force' },
    `${space.slug}/${RULES_PATH} is the rules of this space: only a space admin can delete or move it.`,
  );
}

/** The pending revision before an edit: its text stays in what the edit writes. */
export function pendingRules(core: Core, doc: DocumentView): SpaceRules['pending'] {
  return isLiveRules(doc) ? stateOf(core, doc).pending : undefined;
}

/** What the author of a new revision of AGENTS.md has to know. `kept` = pending text that the edit was made on. */
export function rulesWarnings(core: Core, space: SpaceRow, doc: DocumentView, kept?: SpaceRules['pending']): string[] {
  if (!isLiveRules(doc)) return [];
  const { inForce, pending } = stateOf(core, doc);
  if (pending) {
    const until = inForce ? `agents get rev ${inForce.rev}` : 'agents get no rules from it';
    return [`Rev ${pending.rev} is not in force: a space admin of ${space.slug} has to approve it. Until then ${until}.`];
  }
  return kept ? [`This also put in force the changes of rev ${kept.rev} by ${kept.author.name}, which no space admin had approved.`] : [];
}

/** The line that goes with rules when an admin's approval is missing; `by` renders an author. */
export function pendingLine(space: SpaceRow, rules: SpaceRules, by: (a: RulesAuthor) => string): string | undefined {
  const p = rules.pending;
  if (!p) return undefined;
  const who = `rev ${p.rev} by ${by(p.author)}`;
  if (!rules.inForce) return `${space.slug}/${RULES_PATH} (${who}) is not in force as the rules of this space: no space admin has approved it yet.`;
  if (rules.inForce.rev === p.rev) return `No space admin has approved these rules yet (${who}); a space admin can approve them.`;
  return `A newer, unapproved revision of these rules exists (${who}); a space admin can approve it.`;
}

// --- The one-time fill ---------------------------------------------------------------------------------------------

export interface RulesFill {
  space: string;
  doc_id: string;
  head_rev: number;
  /** The revision that will be in force. */
  rev: number;
  basis: 'admin' | 'legacy';
  author: string;
  head_author: string;
}

/** What the fill decides for a space: the newest AGENTS.md revision by (or accepted by) someone who is a space admin now, else the head. */
export function planRulesFill(core: Core, space: SpaceRow): RulesFill | undefined {
  const doc = getLiveDocViewByPathKey(core.db, space.id, RULES_KEY);
  if (doc?.kind !== 'text') return undefined;
  // An archived space has no roles; its rules are judged as if it were open, so that unarchiving finds them right.
  const open = { ...space, archived_at: null };
  const admins = new Map<string, boolean>();
  const isAdmin = (id: string | null): boolean => {
    if (id === null) return false;
    let v = admins.get(id);
    if (v === undefined) {
      const row = getPrincipalById(core.db, id);
      v = row !== undefined && decides(contextForRow(core, row), open, doc.id);
      admins.set(id, v);
    }
    return v;
  };
  const found = listRevisionViews(core.db, doc.id, doc.head_rev + 1, doc.head_rev).find(
    (r: RevisionView) => r.purged_at === null && isRulesPath(r.path) && (isAdmin(r.author_id) || isAdmin(r.approved_by)),
  );
  return {
    space: space.slug,
    doc_id: doc.id,
    head_rev: doc.head_rev,
    rev: found?.rev ?? doc.head_rev,
    basis: found ? 'admin' : 'legacy',
    author: found?.author_name ?? doc.author_name,
    head_author: doc.author_name,
  };
}

/** Fills one space (an imported one starts like this too). */
export function fillRules(core: Core, space: SpaceRow): void {
  const plan = planRulesFill(core, space);
  if (plan) putRulesApproval(core.db, { doc_id: plan.doc_id, rev: plan.rev, basis: plan.basis, approved_by: null, approved_at: core.now() });
}

/** Once per database, at the first start with migration 0015: every existing space keeps rules. */
export function ensureRulesFilled(core: Core): void {
  core.db
    .transaction(() => {
      if (rulesFilledAt(core.db, core.tenantId) !== null) return;
      for (const space of allSpaces(core)) fillRules(core, space);
      setRulesFilledAt(core.db, core.tenantId, core.now());
    })
    .immediate();
}
