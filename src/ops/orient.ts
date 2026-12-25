// Orientation nudges, never blocking: after a successful call over MCP, at most a soft
// gate ("not oriented yet") once per session, and "read <space>/AGENTS.md" once per space.
import { hasAdminCapability, hasGuestGrant, highestRole, rank, visibleSpaces } from '../core/guard.js';
import { guestSpacesOf, inboxSpacesOf } from '../core/inbox.js';
import type { AnyOp, Caller, OpContext } from './define.js';
import { orientKey } from './agent/start_here.js';
import { presentationOf, visibleOps } from './registry.js';
import { isCuratorMember } from '../core/access/snapshot.js';
import type { DocAtRev } from '../core/orient.js';
import { canApproveRules, isInForce, pendingLine, spaceRules, type SpaceRules } from '../core/rules.js';
import type { SpaceRow } from '../core/types.js';
import { orientationText, RULES_MAX, readWhole, rulesBlock, rulesReminder, type AttachedRules, type RulesBlock } from './orientation.js';
import { authorText } from './agent/llmtext.js';
import { DEFAULT_MAX, MAX_READ_BYTES } from './agent/read.js';

export const NOT_ORIENTED_NOTE = 'Not oriented yet: call start_here once.';
export const agentsMdNote = (slug: string) => `Note: read ${slug}/AGENTS.md before working here.`;

const AGENTS_MD = 'agents.md';
/** Operations that touch a space (read, write, list, search hits); the rest get no AGENTS.md note. */
const SPACE_OPS = new Set(['read', 'write', 'edit', 'move', 'delete', 'restore', 'revert', 'list', 'search', 'propose', 'history', 'diff']);

interface DocLike {
  space?: unknown;
  path?: unknown;
}

interface Touched {
  touched: string[];
  /** Spaces whose AGENTS.md is in this very payload, in any form. */
  agentsRead: string[];
  /** The AGENTS.md whose text is whole in this payload, by space, and the revision read. */
  agentsWhole: Map<string, DocAtRev>;
}

function slugsTouched(op: AnyOp, input: unknown, result: unknown): Touched {
  const touched = new Set<string>();
  const agentsRead = new Set<string>();
  const agentsWhole: Touched['agentsWhole'] = new Map();
  const i = (input ?? {}) as { space?: unknown };
  const r = (result ?? {}) as {
    doc?: DocLike & { id?: unknown; rev?: unknown };
    results?: { doc?: DocLike }[];
    spaces?: { slug?: unknown; agents_md?: unknown }[];
    proposal?: DocLike;
    revision?: { rev?: unknown };
    content?: unknown;
    truncated?: unknown;
    partial?: unknown;
  };
  if (op.name === 'spaces') {
    // `spaces` carries AGENTS.md of every space the caller can read it in.
    // Its text form leaves them out, so they do not count as delivered.
    for (const s of r.spaces ?? []) if (typeof s.slug === 'string' && s.agents_md) agentsRead.add(s.slug);
    return { touched: [], agentsRead: [...agentsRead], agentsWhole };
  }
  if (!SPACE_OPS.has(op.name)) return { touched: [], agentsRead: [], agentsWhole };
  if (typeof i.space === 'string') touched.add(i.space);
  const docs: DocLike[] = [r.doc, r.proposal, ...(r.results ?? []).map((h) => h.doc)].filter((d): d is DocLike => !!d);
  for (const d of docs) if (typeof d.space === 'string') touched.add(d.space);
  if (op.name === 'read' && r.doc && typeof r.doc.space === 'string' && typeof r.doc.path === 'string' && r.doc.path.toLowerCase() === AGENTS_MD) {
    agentsRead.add(r.doc.space);
    if (r.content !== undefined && r.truncated === false && r.partial === undefined && typeof r.doc.id === 'string' && typeof r.revision?.rev === 'number') {
      agentsWhole.set(r.doc.space, { id: r.doc.id, rev: r.revision.rev });
    }
  }
  return { touched: [...touched], agentsRead: [...agentsRead], agentsWhole };
}

/** Notes to append to an MCP tool result; updates the session state. */
export function orientNotes(ctx: OpContext, op: AnyOp, input: unknown, result: unknown): string[] {
  const a = presentationOf(ctx.caller);
  if (a !== 'mcp' && a !== 'mcpl') return [];
  if (op.name === 'start_here') return [];
  const key = orientKey(ctx);
  if (key === undefined) return [];
  const st = ctx.core.orient.touch(key);
  const notes: string[] = [];
  if (!st.oriented && !st.gateShown) {
    st.gateShown = true;
    notes.push(NOT_ORIENTED_NOTE);
  }
  const { touched, agentsRead } = slugsTouched(op, input, result);
  for (const slug of agentsRead) {
    const s = ctx.snapshot.spaceBySlug.get(slug);
    if (s) st.agentsRead.add(s.id);
  }
  for (const slug of touched) {
    const s = ctx.snapshot.spaceBySlug.get(slug);
    if (!s || st.agentsRead.has(s.id) || st.agentsHinted.has(s.id)) continue;
    // Only when the caller can read that AGENTS.md (otherwise the hint would reveal it) and it holds rules in force.
    if (!spaceRules(ctx, s)?.inForce) continue;
    st.agentsHinted.add(s.id);
    notes.push(agentsMdNote(s.slug));
  }
  return notes;
}

/**
 * The agent core: the tool set of an agent without the admin capability (intersected with usableBy; see
 * callerOps). 1.18: the 11 of 1.15 plus move, delete, history, revert; 1.19: profile_get, profile_update;
 * 1.20: whoami, handoff_recipients (REST only).
 */
export const CORE_TOOLS: ReadonlySet<string> = new Set([
  'start_here',
  'list',
  'read',
  'search',
  'write',
  'edit',
  'handoff_send',
  'handoff_inbox',
  'handoff_ack',
  'handoff_wait',
  'activity',
  'move',
  'delete',
  'history',
  'revert',
  'profile_get',
  'profile_update',
  'whoami',
  'handoff_recipients',
]);

/**
 * Added to the core for members of the group `curators` (1.20): the unsorted/ view and proposal review. Plain
 * agents that are admin of a space (their home, say) do not get proposal review: a space with review on is
 * reviewed by curators or people.
 */
export const CURATOR_TOOLS: ReadonlySet<string> = new Set(['curation_unsorted_list', 'proposal_list', 'proposal_get', 'proposal_decide', 'space_rules_approve']);

export interface Attachments {
  /**
   * The rules of the touched spaces and lines about them (1.28): text blocks that go before the payload, so that a client
   * that cuts a long result at its end does not cut the rules.
   */
  before: string[];
  /** The same for the structured result: the rules, and the lines that go with none of them. */
  attached: { rules_notes?: string[]; attached_rules?: AttachedRules[] };
  /** Extra MCP content blocks, after the payload and the notes. */
  blocks: string[];
  /** AGENTS.md revisions attached whole (audit `rules_rev_delivered`). */
  rules: { space: string; rev: number }[];
}

export const NO_ATTACHMENTS: Attachments = { before: [], attached: {}, blocks: [], rules: [] };

const isAt = (got: DocAtRev | undefined, want: DocAtRev): boolean => got?.id === want.id && got.rev === want.rev;

/** The line about a missing approval, with the calls for a caller who can give it. */
function approvalLine(ctx: OpContext, space: SpaceRow, rules: SpaceRules): string | undefined {
  const line = pendingLine(space, rules, authorText);
  if (!line || !canApproveRules(ctx, space, rules) || !callerOps(ctx).some((o) => o.name === 'space_rules_approve')) return line;
  const { id, head_rev: rev, size } = rules.doc;
  return `${line} You can: read(id="${id}", rev=${rev}${size > DEFAULT_MAX ? `, max_bytes=${MAX_READ_BYTES}` : ''}) to its end, then space_rules_approve(id="${id}", rev=${rev}).`;
}

/**
 * Contract 1.14 attachments to an MCP result: the orientation block once per session, each touched
 * space's rules (its AGENTS.md at the revision in force, core/rules.ts) once per session (again when that changed), and
 * one `Next:` line when the next step is unambiguous. The rules go whole (1.27): up to RULES_MAX bytes per result, a
 * space that does not fit waits for a later one. A text larger than that is attached cut, marked PARTIAL, once per
 * session and rev; it does not count as delivered, and a reminder line follows until it is read whole. The payload is
 * never cut. The v1 note lines (`Not oriented yet`, `Note: read <slug>/AGENTS.md`) are frozen and stay as they were.
 */
export function orientAttachments(ctx: OpContext, op: AnyOp, input: unknown, result: unknown): Attachments {
  const a = presentationOf(ctx.caller);
  if (a !== 'mcp' && a !== 'mcpl') return NO_ATTACHMENTS;
  if (op.name === 'start_here' || ctx.principal.external === true) return NO_ATTACHMENTS;
  const key = orientKey(ctx);
  if (key === undefined) return NO_ATTACHMENTS;
  const st = ctx.core.orient.touch(key);
  const out: Attachments = { before: [], attached: {}, blocks: [], rules: [] };
  if (!st.orientationShown && !st.oriented) {
    st.orientationShown = true;
    out.blocks.push(orientationText(ctx, { owner: ctx.core.config.owner, firstResult: true }));
  }
  const { touched, agentsWhole } = slugsTouched(op, input, result);
  let left = RULES_MAX;
  let cut: { space: SpaceRow; block: RulesBlock; noted: () => void; later: () => void } | undefined;
  const attached: AttachedRules[] = [];
  const lines: string[] = [];
  const attach = (block: RulesBlock) => {
    out.before.push(block.text);
    attached.push(block.structured);
  };
  // By space, not by the slug used: an old name and the present one are the same rules.
  const spaces = new Map<string, SpaceRow>();
  for (const slug of touched) {
    const s = ctx.snapshot.spaceBySlug.get(slug);
    if (s) spaces.set(s.id, s);
  }
  for (const s of spaces.values()) {
    const rules = spaceRules(ctx, s);
    const inForce = rules?.inForce;
    const had = st.rulesDelivered.get(s.id);
    const seen = st.rulesPartial.get(s.id);
    if (!inForce && (had || seen)) {
      // Deleted or no longer readable: the same words for both.
      lines.push(`The rules of ${s.slug} that you got earlier in this session (AGENTS.md rev ${(seen ?? had)!.rev}) no longer apply.`);
      st.rulesDelivered.delete(s.id);
      st.rulesPartial.delete(s.id);
      st.rulesPendingShown.delete(s.id);
    }
    if (!inForce) st.rulesOwed.delete(s.id);
    if (!rules) continue;
    // A missing approval is told once per state, with the rules or on its own.
    const waits = rules.pending ? `${rules.doc.id} ${rules.pending.rev} ${inForce?.rev ?? 0} ${inForce?.unapproved ?? false}` : '';
    const line = st.rulesPendingShown.get(s.id) === waits ? undefined : approvalLine(ctx, s, rules);
    const noted = () => void st.rulesPendingShown.set(s.id, waits);
    const alone = () => {
      // The line about a missing file names the space itself.
      if (line) lines.push(inForce ? `${s.slug}/AGENTS.md: ${line}` : line);
      noted();
    };
    if (!inForce) {
      alone();
      continue;
    }
    // The rules read whole in this very payload count as delivered.
    const got = agentsWhole.get(s.slug);
    if (got?.id === inForce.id && isInForce(rules, got.rev)) {
      st.rulesDelivered.set(s.id, { id: inForce.id, rev: inForce.rev });
      st.rulesPartial.delete(s.id);
      st.rulesOwed.delete(s.id);
      alone();
      continue;
    }
    const known = { ...rules, inForce };
    if (isAt(seen, inForce)) {
      lines.push(rulesReminder(s, known));
      alone();
      continue;
    }
    if (isAt(had, inForce)) {
      alone();
      continue;
    }
    const old = seen ?? had ?? st.rulesOwed.get(s.id);
    // Announced as out of date before it was replaced, and in force again.
    const back = isAt(old, inForce);
    const block = rulesBlock(ctx, s, known, back ? undefined : old, line);
    if (!block) continue;
    // No room for it now. What this session follows meanwhile is out of date, and that is said until the new text is here.
    const later = () => {
      if (!old) return;
      // Should the old one come back into force, it has to be given again.
      st.rulesOwed.set(s.id, old);
      st.rulesDelivered.delete(s.id);
      st.rulesPartial.delete(s.id);
      const what = back ? `${s.slug}/AGENTS.md: rev ${old.rev} applies again.` : `${s.slug}/AGENTS.md changed: rev ${old.rev}, which you got earlier, no longer applies.`;
      lines.push(`${what} Before you act in ${s.slug}, read it: ${readWhole(s.slug, known)}.${line ? ` ${line}` : ''}`);
    };
    if (block.partial) {
      if (cut) later();
      else cut = { space: s, block, noted, later };
      continue;
    }
    if (block.bytes > left) {
      later();
      continue;
    }
    st.rulesDelivered.set(s.id, block.doc);
    st.rulesPartial.delete(s.id);
    st.rulesOwed.delete(s.id);
    noted();
    attach(block);
    out.rules.push({ space: s.slug, rev: block.doc.rev });
    left -= block.bytes;
  }
  if (cut && out.rules.length === 0) {
    // It replaces what this session had before.
    st.rulesDelivered.delete(cut.space.id);
    st.rulesOwed.delete(cut.space.id);
    st.rulesPartial.set(cut.space.id, cut.block.doc);
    cut.noted();
    attach(cut.block);
  } else cut?.later();
  out.before.push(...lines);
  out.attached = { ...(lines.length ? { rules_notes: lines } : {}), ...(attached.length ? { attached_rules: attached } : {}) };
  const next = nextLine(op, result);
  if (next) out.blocks.push(next);
  return out;
}

/** The v1 instructions line: externals keep it, and it is the fallback. */
export const LEGACY_INSTRUCTIONS = 'Call start_here once before using other Brain tools.';

/** MCP `initialize.instructions`: the orientation block for internal callers (≤ 2 KB). */
export function connectInstructions(ctx: OpContext): string {
  if (ctx.principal.external === true) return LEGACY_INSTRUCTIONS;
  return orientationText(ctx, {
    owner: ctx.core.config.owner,
    firstResult: false,
    trailer: 'start_here adds your mail and what changed; call it once when you start, again only if you lose context.',
  });
}

/** One `Next:` line when the next step is unambiguous. */
function nextLine(op: AnyOp, result: unknown): string | undefined {
  if (op.name === 'search') {
    const top = (result as { results?: { doc?: { id?: unknown; space?: unknown; path?: unknown } }[] }).results?.[0]?.doc;
    if (top && typeof top.id === 'string') return `Next: read(id="${top.id}") opens the top hit.`;
  }
  return undefined;
}

/** What a message-only member (Guest, external) with no grant outside inbox spaces is offered. */
const EXTERNAL_SURFACE = new Set(['start_here', 'whoami', 'read', 'profile_get', 'profile_update']);
/** Operations on the caller's own record: offered to everyone (start_here asks each agent to fill its profile). */
const OWN_RECORD = new Set(['profile_get', 'profile_update', 'space_pin']);

/**
 * Tool list hygiene: write operations are hidden from callers with no propose/write role anywhere;
  * handoff_* tools from callers who have no inbox space (they stay listed for members, read
 * only or not). An external principal without other grants sees only the handoff tools, read,
 * start_here and whoami.
 */
/** A message-only caller (external, or Guest with no grant outside inbox spaces): sees EXTERNAL_SURFACE. */
export function messageOnly(ctx: OpContext): boolean {
  return (ctx.principal.external === true || guestSpacesOf(ctx).length > 0) && visibleSpaces(ctx).length === 0;
}

/**
 * A Guest-only caller, for the people-only UI ops (`OpDef.peopleOnlyUi`): message-only, or — with no visible space —
 * external or holding a personal Guest membership in any space, active or archived (inbox or not any more). Unlike
 * `messageOnly` (legacy tool hygiene, unchanged), losing the last usable Guest inbox, e.g. by archiving it, never
 * turns a Guest into an ordinary member: the new UI ops stay unknown to it (§9.4.1 T4).
 */
export function guestOnly(ctx: OpContext): boolean {
  if (messageOnly(ctx)) return true;
  if (visibleSpaces(ctx).length > 0) return false;
  return ctx.principal.external === true || ctx.snapshot.spaces.some((s) => hasGuestGrant(ctx.snapshot, s.id, ctx.principal.id));
}

export function usableBy(ctx: OpContext, ops: AnyOp[]): AnyOp[] {
  const canWrite = rank(highestRole(ctx)) >= rank('propose');
  const handoff = inboxSpacesOf(ctx).length > 0;
  const onlyInbox = messageOnly(ctx);
  let guestOnlyCaller: boolean | undefined;
  return ops.filter((op) => {
    // Secret channels are for every principal (externals and Guests included): the pair rule decides each call.
    if (op.ephemeral) return true;
    if (op.name.startsWith('handoff_')) return handoff;
    if (onlyInbox && !EXTERNAL_SURFACE.has(op.name)) return false;
    if (op.peopleOnlyUi && (guestOnlyCaller ??= guestOnly(ctx))) return false;
    return canWrite || op.effect !== 'write' || OWN_RECORD.has(op.name);
  });
}

/**
 * The caller's tool set (contract 1.20): the one place that decides which operations a caller may list and call.
 * MCP tools/list and OpenAPI show it; execute answers anything outside it like an unknown operation (not_found).
 * Agents without the admin capability get the agent core; admin-capable principals and people everything usable;
 * message-only callers (external, Guest) their own narrow surface. Always within `requires`/`expose`.
 */
export function callerOps(ctx: OpContext): AnyOp[] {
  const usable = usableBy(ctx, visibleOps(ctx.caller));
  const p = ctx.caller.principal;
  if (p.kind !== 'agent' || hasAdminCapability(p) || messageOnly(ctx)) return usable;
  const curator = isCuratorMember(ctx.snapshot, p.id);
  return usable.filter((op) => CORE_TOOLS.has(op.name) || op.ephemeral === true || (curator && CURATOR_TOOLS.has(op.name)));
}

export type { Caller };
