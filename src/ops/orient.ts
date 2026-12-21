// Orientation nudges, never blocking: after a successful call over MCP, at most a soft
// gate ("not oriented yet") once per session, and "read <space>/AGENTS.md" once per space.
import { hasAdminCapability, hasGuestGrant, highestRole, rank, readableAgentsMd, visibleSpaces } from '../core/guard.js';
import { guestSpacesOf, inboxSpacesOf } from '../core/inbox.js';
import type { AnyOp, Caller, OpContext } from './define.js';
import { orientKey } from './agent/start_here.js';
import { presentationOf, visibleOps } from './registry.js';
import { isCuratorMember } from '../core/access/snapshot.js';
import { ATTACH_MAX, orientationText, rulesBlock } from './orientation.js';

export const NOT_ORIENTED_NOTE = 'Not oriented yet: call start_here once.';
export const agentsMdNote = (slug: string) => `Note: read ${slug}/AGENTS.md before working here.`;

const AGENTS_MD = 'agents.md';
/** Operations that touch a space (read, write, list, search hits); the rest get no AGENTS.md note. */
const SPACE_OPS = new Set(['read', 'write', 'edit', 'move', 'delete', 'restore', 'revert', 'list', 'search', 'propose', 'history', 'diff']);

interface DocLike {
  space?: unknown;
  path?: unknown;
}

function slugsTouched(op: AnyOp, input: unknown, result: unknown): { touched: string[]; agentsRead: string[] } {
  const touched = new Set<string>();
  const agentsRead = new Set<string>();
  const i = (input ?? {}) as { space?: unknown };
  const r = (result ?? {}) as { doc?: DocLike; results?: { doc?: DocLike }[]; spaces?: { slug?: unknown; agents_md?: unknown }[]; proposal?: DocLike };
  if (op.name === 'spaces') {
    // `spaces` carries AGENTS.md of every space the caller can read it in.
    for (const s of r.spaces ?? []) if (typeof s.slug === 'string' && s.agents_md) agentsRead.add(s.slug);
    return { touched: [], agentsRead: [...agentsRead] };
  }
  if (!SPACE_OPS.has(op.name)) return { touched: [], agentsRead: [] };
  if (typeof i.space === 'string') touched.add(i.space);
  const docs: DocLike[] = [r.doc, r.proposal, ...(r.results ?? []).map((h) => h.doc)].filter((d): d is DocLike => !!d);
  for (const d of docs) if (typeof d.space === 'string') touched.add(d.space);
  if (op.name === 'read' && r.doc && typeof r.doc.space === 'string' && typeof r.doc.path === 'string' && r.doc.path.toLowerCase() === AGENTS_MD) {
    agentsRead.add(r.doc.space);
  }
  return { touched: [...touched], agentsRead: [...agentsRead] };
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
    // Only when the caller can read that AGENTS.md (otherwise the hint would reveal it).
    if (!readableAgentsMd(ctx, s)) continue;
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
export const CURATOR_TOOLS: ReadonlySet<string> = new Set(['curation_unsorted_list', 'proposal_list', 'proposal_get', 'proposal_decide']);

export interface Attachments {
  /** Extra MCP content blocks, after the payload and the notes. */
  blocks: string[];
  /** AGENTS.md revisions attached (audit `rules_rev_delivered`). */
  rules: { space: string; rev: number }[];
}

const NONE: Attachments = { blocks: [], rules: [] };

/**
 * Contract 1.14 attachments to an MCP result: the orientation block once per session, each touched
 * space's AGENTS.md once per session (again when its rev changed), and one `Next:` line when the next
 * step is unambiguous. Together at most ATTACH_MAX bytes; the payload is never cut. The v1 note lines
 * (`Not oriented yet`, `Note: read <slug>/AGENTS.md`) are frozen and stay as they were.
 */
export function orientAttachments(ctx: OpContext, op: AnyOp, input: unknown, result: unknown): Attachments {
  const a = presentationOf(ctx.caller);
  if (a !== 'mcp' && a !== 'mcpl') return NONE;
  if (op.name === 'start_here' || ctx.principal.external === true) return NONE;
  const key = orientKey(ctx);
  if (key === undefined) return NONE;
  const st = ctx.core.orient.touch(key);
  const out: Attachments = { blocks: [], rules: [] };
  let left = ATTACH_MAX;
  if (!st.orientationShown && !st.oriented) {
    st.orientationShown = true;
    const text = orientationText(ctx, { owner: ctx.core.config.owner, firstResult: true });
    out.blocks.push(text);
    left -= Buffer.byteLength(text, 'utf8');
  }
  const { touched, agentsRead } = slugsTouched(op, input, result);
  // AGENTS.md in this very payload (read of it, or `spaces`): counts as delivered at its current rev.
  for (const slug of agentsRead) {
    const s = ctx.snapshot.spaceBySlug.get(slug);
    const doc = s ? readableAgentsMd(ctx, s) : undefined;
    if (s && doc) st.rulesDelivered.set(s.id, doc.head_rev);
  }
  for (const slug of touched) {
    const s = ctx.snapshot.spaceBySlug.get(slug);
    if (!s || left < 1024) continue;
    const had = st.rulesDelivered.get(s.id);
    const current = readableAgentsMd(ctx, s);
    if (!current || had === current.head_rev) continue;
    const r = rulesBlock(ctx, s, left, had);
    if (!r) continue;
    st.rulesDelivered.set(s.id, r.rev);
    out.blocks.push(r.text);
    out.rules.push({ space: s.slug, rev: r.rev });
    left -= Buffer.byteLength(r.text, 'utf8');
  }
  const next = nextLine(op, result);
  if (next && left >= Buffer.byteLength(next, 'utf8')) out.blocks.push(next);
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
