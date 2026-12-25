// The working rules of a space: the newest revision of its root AGENTS.md that a space admin wrote or approved. Anyone
// with `write` may still edit the file; until an admin approves, agents keep getting the revision in force and are told
// that a newer one waits. Everything that hands out rules reads them here, never the head of the document.
import { getLiveDocViewByPathKey, type DocumentView } from '../store/documents.js';
import { getPrincipalById } from '../store/principals.js';
import { getRevisionView, listRevisionViews, type RevisionKind, type RevisionView } from '../store/revisions.js';
import { clearRulesApprovals, putRulesApproval, rulesApprovals, rulesFilledAt, setRulesFilledAt, type RulesApprovalRow } from '../store/rules.js';
import type { Kind, SpaceRow, Trust } from '../store/types.js';
import type { Core } from './context.js';
import { OpError } from './errors.js';
import { atLeast, contextForRow, envelopeOf, forbiddenAt, isSpaceAdmin, readableAgentsMd, roleAt, type AccessContext } from './guard.js';
import { getMessage } from './inbox.js';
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
  /** In force only so that the space is not without rules: nobody who could approve it has. */
  unapproved?: true;
}

export interface SpaceRules {
  doc: DocumentView;
  /** Undefined: the file exists, but nobody who could make it the rules has. */
  inForce?: RulesInForce;
  /** The head revision, when an admin still has to approve it. */
  pending?: { rev: number; author: RulesAuthor };
}

function stateOf(core: Core, space: SpaceRow, doc: DocumentView): SpaceRules {
  const head = { rev: doc.head_rev, author: { name: doc.author_name, kind: doc.author_kind, trust: doc.author_trust } };
  const rows = rulesApprovals(core.db, doc.id);
  const holds = (a: RulesApprovalRow): boolean => a.basis === 'admin' && (space.executable !== 1 || a.strict === 1);
  const row = rows.find(holds) ?? rows[0];
  const r = row && getRevisionView(core.db, doc.id, row.rev);
  if (!row || !r) return { doc, pending: head };
  const approver = row.approver_name ?? r.approver_name;
  const inForce: RulesInForce = {
    id: doc.id,
    rev: r.rev,
    content_hash: r.content_hash,
    size: r.size,
    author: { name: r.author_name, kind: r.author_kind, trust: r.author_trust },
    ...(approver !== null && approver !== r.author_name ? { approved_by: approver } : {}),
    ...(holds(row) ? {} : { unapproved: true as const }),
  };
  // A later revision with the same text (a rename, an edit taken back) changes nothing.
  return r.content_hash === doc.content_hash && !inForce.unapproved ? { doc, inForce } : { doc, inForce, pending: head };
}

/** The rules of a space as this caller may see them; undefined without a text AGENTS.md the caller can read. */
export function spaceRules(ctx: AccessContext, space: SpaceRow): SpaceRules | undefined {
  const doc = readableAgentsMd(ctx, space);
  return doc && stateOf(ctx.core, space, doc);
}

/** Whether revision `rev` of the document has the text in force. */
export function isInForce(rules: SpaceRules, rev: number): boolean {
  const f = rules.inForce;
  return f !== undefined && (f.rev === rev || (rev === rules.doc.head_rev && f.content_hash === rules.doc.content_hash));
}

/** Role admin on the space itself and on the document: the caller makes the rules there. */
function decides(ctx: AccessContext, space: SpaceRow, docId: string): boolean {
  return isSpaceAdmin(ctx, space) && atLeast(roleAt(ctx, space, RULES_KEY, docId), 'admin');
}

const isPerson = (ctx: AccessContext): boolean => ctx.principal.kind === 'human';

/** Whether the caller can approve the pending revision; in an executable space only a person does. */
export function canApproveRules(ctx: AccessContext, space: SpaceRow, rules: SpaceRules): boolean {
  return rules.pending !== undefined && decides(ctx, space, rules.doc.id) && (space.executable !== 1 || isPerson(ctx));
}

/** Refuses a caller who may not approve the rules of this space. */
export function requireRulesApprover(ctx: AccessContext, space: SpaceRow, rules: SpaceRules): void {
  const doc = rules.doc;
  if (!isSpaceAdmin(ctx, space)) throw forbiddenAt(ctx, space, roleAt(ctx, space), 'admin');
  if (!decides(ctx, space, doc.id)) throw forbiddenAt(ctx, space, roleAt(ctx, space, doc.path_key, doc.id), 'admin', doc.path);
  if (space.executable === 1 && !isPerson(ctx)) {
    throw new OpError('forbidden', { required_role: 'admin', reason: 'human_required' }, 'Agents run the files of this space, so only a person can approve its rules.');
  }
}

export function approveHead(ctx: AccessContext, doc: DocumentView, strict: boolean): void {
  putRulesApproval(ctx.core.db, { doc_id: doc.id, rev: doc.head_rev, basis: 'admin', strict: strict ? 1 : 0, approved_by: ctx.principal.id, approved_at: ctx.core.now() });
}

/** The text AGENTS.md of a space, live; a message moved there is mail, not rules. */
const isRulesDoc = (ctx: AccessContext, d: DocumentView | undefined): d is DocumentView =>
  d !== undefined && d.deleted_at === null && d.path_key === RULES_KEY && d.kind === 'text' && envelopeOf(ctx, d.id) === undefined;

/** Where the text of a revision came from: what decides whether its author stands behind all of it. */
export interface RulesChange {
  kind: RevisionKind;
  authorTrust: Trust;
  /** An edit of the text before it. `reviewed`: the caller named the revision it edits. */
  edit?: { reviewed: boolean } | undefined;
  /** revert: the revision whose text came back. */
  refRev?: number | undefined;
}

/** Whether a change by the caller is approved by being made, and how strictly. */
function approvedByMaking(ctx: AccessContext, space: SpaceRow, before: DocumentView | undefined, after: DocumentView, change: RulesChange): { strict: boolean } | undefined {
  // The template of a new home space.
  if (ctx.principal.kind === 'system') return change.kind === 'create' ? { strict: true } : undefined;
  if (!decides(ctx, space, after.id)) return undefined;
  const own = isPerson(ctx) || change.authorTrust === 'admin';
  switch (change.kind) {
    case 'create':
    case 'update': {
      if (!change.edit || !before) return { strict: own };
      // An edit keeps the rest: text that no admin approved comes along only when the caller has said which revision it read.
      if (stateOf(ctx.core, space, before).pending) return change.edit.reviewed ? { strict: isPerson(ctx) } : undefined;
      return { strict: own && rulesApprovals(ctx.core.db, before.id)[0]?.strict === 1 };
    }
    case 'revert':
      return { strict: isPerson(ctx) || rulesApprovals(ctx.core.db, after.id).some((a) => a.rev === change.refRev && a.strict === 1) };
    default:
      // move, restore: a document from elsewhere or from before; nobody has said that its text is the rules.
      return undefined;
  }
}

/** After a revision, in its transaction: records an approval, or forgets the ones that no longer apply. */
export function trackRules(ctx: AccessContext, space: SpaceRow, before: DocumentView | undefined, after: DocumentView, change: RulesChange): void {
  if (after.path_key !== RULES_KEY) {
    if (before?.path_key === RULES_KEY) clearRulesApprovals(ctx.core.db, after.id);
    return;
  }
  // A deleted file keeps its approvals for an admin who restores it.
  if (!isRulesDoc(ctx, after)) return;
  if (change.kind === 'restore' && !decides(ctx, space, after.id)) clearRulesApprovals(ctx.core.db, after.id);
  const by = approvedByMaking(ctx, space, before, after, change);
  if (by && (by.strict || space.executable !== 1)) approveHead(ctx, after, by.strict);
}

/** An admin sent, whole, the text that is already there: that approves it. */
export function approveUnchanged(ctx: AccessContext, space: SpaceRow, doc: DocumentView): void {
  if (!isRulesDoc(ctx, doc)) return;
  const strict = isPerson(ctx) || ctx.principal.trust === 'admin';
  if (stateOf(ctx.core, space, doc).pending && decides(ctx, space, doc.id) && (strict || space.executable !== 1)) approveHead(ctx, doc, strict);
}

/** Rules in force are taken away (deleted, moved, erased) only by those who can make them. */
export function requireRulesRemovable(ctx: AccessContext, space: SpaceRow, doc: DocumentView): void {
  if (!isRulesDoc(ctx, doc) || decides(ctx, space, doc.id) || !stateOf(ctx.core, space, doc).inForce) return;
  throw new OpError(
    'forbidden',
    { required_role: 'admin', your_role: roleAt(ctx, space, doc.path_key, doc.id), reason: 'rules_in_force' },
    `${space.slug}/${RULES_PATH} is the rules of this space: only a space admin can delete, move or erase it.`,
  );
}

/**
 * A proposal shows its difference from the head. While the head itself is not in force, accepting would put in force a
 * change that the proposal does not show.
 */
export function requireRulesSettled(ctx: AccessContext, space: SpaceRow, doc: DocumentView): void {
  if (!isRulesDoc(ctx, doc)) return;
  const { inForce, pending } = stateOf(ctx.core, space, doc);
  if (!pending || inForce?.rev === pending.rev) return;
  throw new OpError(
    'conflict',
    { reason: 'rules_pending', pending_rev: pending.rev },
    `Rev ${pending.rev} of ${space.slug}/${RULES_PATH} by ${pending.author.name} is not approved yet. Approve or revert it first, then decide this proposal.`,
  );
}

/** What the author of a new revision of AGENTS.md has to know. */
export function rulesWarnings(ctx: AccessContext, space: SpaceRow, doc: DocumentView): string[] {
  if (!isRulesDoc(ctx, doc)) return [];
  const rules = stateOf(ctx.core, space, doc);
  if (!rules.pending) return [];
  const { rev } = rules.pending;
  const until = rules.inForce ? `agents get rev ${rules.inForce.rev}` : 'agents get no rules from it';
  const how = canApproveRules(ctx, space, rules) ? `read it whole, then space_rules_approve(id="${doc.id}", rev=${rev})` : `a space admin of ${space.slug} has to approve it`;
  return [`Rev ${rev} is not in force: ${how}. Until then ${until}.`];
}

/** The line that goes with rules when an approval is missing; `by` renders an author. */
export function pendingLine(space: SpaceRow, rules: SpaceRules, by: (a: RulesAuthor) => string): string | undefined {
  const p = rules.pending;
  if (!p) return undefined;
  const who = `rev ${p.rev} by ${by(p.author)}`;
  const f = rules.inForce;
  if (!f) return `${space.slug}/${RULES_PATH} (${who}) is not in force as the rules of this space: no space admin has approved it yet.`;
  if (f.rev === p.rev) return `No space admin has approved these rules yet (${who}); a space admin can approve them.`;
  const newer = `A newer, unapproved revision of these rules exists (${who}); a space admin can approve it.`;
  return f.unapproved ? `No space admin has approved these rules (rev ${f.rev}). ${newer}` : newer;
}

// --- The one-time fill ---------------------------------------------------------------------------------------------

export interface RulesFill {
  space: string;
  doc_id: string;
  head_rev: number;
  /** The revision that will be in force. */
  rev: number;
  basis: 'admin' | 'legacy';
  strict: boolean;
  author: string;
  head_author: string;
}

/** Revisions that brought a text; a delete, restore or move only carries one along. */
const TEXT_KINDS: ReadonlySet<RevisionKind> = new Set(['create', 'update', 'revert', 'undo']);

/** What the fill decides for a space: the newest AGENTS.md text by (or accepted by) someone who is a space admin now, else the head. */
export function planRulesFill(core: Core, space: SpaceRow): RulesFill | undefined {
  const doc = getLiveDocViewByPathKey(core.db, space.id, RULES_KEY);
  if (doc?.kind !== 'text' || getMessage(core.db, doc.id)) return undefined;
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
  const byAdmin = (r: RevisionView): boolean =>
    r.purged_at === null &&
    TEXT_KINDS.has(r.kind) &&
    isRulesPath(r.path) &&
    (isAdmin(r.author_id) || isAdmin(r.approved_by) || (r.author_kind === 'system' && r.kind === 'create'));
  const found = listRevisionViews(core.db, doc.id, doc.head_rev + 1, doc.head_rev).find(byAdmin);
  return {
    space: space.slug,
    doc_id: doc.id,
    head_rev: doc.head_rev,
    rev: found?.rev ?? doc.head_rev,
    basis: found ? 'admin' : 'legacy',
    strict: found !== undefined && (found.author_kind !== 'agent' || found.author_trust === 'admin' || found.approver_kind === 'human'),
    author: found?.author_name ?? doc.author_name,
    head_author: doc.author_name,
  };
}

/** Once per database, at the first start with migration 0015: every existing space keeps rules. */
export function ensureRulesFilled(core: Core): void {
  core.db
    .transaction(() => {
      if (rulesFilledAt(core.db, core.tenantId) !== null) return;
      for (const space of allSpaces(core)) {
        const plan = planRulesFill(core, space);
        if (!plan) continue;
        putRulesApproval(core.db, { doc_id: plan.doc_id, rev: plan.rev, basis: plan.basis, strict: plan.strict ? 1 : 0, approved_by: null, approved_at: core.now() });
      }
      setRulesFilledAt(core.db, core.tenantId, core.now());
    })
    .immediate();
}
