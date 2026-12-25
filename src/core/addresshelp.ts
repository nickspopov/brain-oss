// The text of `not_found` for a document address: what the caller probably meant. Everything here is computed from the
// input and from what the caller can read, so an address of something hidden and an address of nothing give the same
// bytes. The work does not depend on the address either: capped scans of the readable paths of one visible space.
import { getLiveDocViewByPathKey, type DocumentView } from '../store/documents.js';
import type { SpaceRow } from '../store/types.js';
import { iso } from './docview.js';
import { ERROR_MESSAGES, OpError } from './errors.js';
import {
  atLeast,
  filterDocs,
  hasAdminCapability,
  readableDocsFilter,
  readableDocViews,
  roleAt,
  visibleSpaces,
  type AccessContext,
  type DocRefInput,
} from './guard.js';
import { normalizePath, pathKey, shownPath } from './paths.js';
import { routeWrite } from './review.js';

/** Readable paths of a space considered for a suggestion. */
const SCAN_MAX = 5000;
const CLOSE_MAX = 3;
const SPACES_MAX = 8;

const UNKNOWN_ID = 'No document with this id that you can read.';

/** A path the caller can read. The address that was not found is never repeated: it may be the name of something hidden. */
const name = (path: string): string => {
  const shown = shownPath(path);
  return shown === path ? `\`${path}\`` : shown;
};
const arg = (s: string): string => {
  const shown = shownPath(s);
  return shown === s ? JSON.stringify(s) : shown;
};

export interface AddressHelp {
  ref: DocRefInput;
  /** `list`: the address is a folder. */
  folder?: { includeDeleted: boolean };
  /** `write`, `propose`: the document need not exist; the name of the revision parameter. */
  create?: 'expected_rev' | 'base_rev';
  /** `move`: the refusal may be about the target path. */
  moves?: true;
  /** `restore`, `revert`: a deleted document is a valid address. */
  restores?: true;
}

/** Runs `run`; a bare `not_found` (or a write at a revision of a missing document) gets a text with the next step. */
export function withAddressHelp<T>(ctx: AccessContext, help: AddressHelp, run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (!(err instanceof OpError) || messageOnlyCaller(ctx)) throw err;
    if (err.code === 'not_found' && err.message === ERROR_MESSAGES.not_found) throw new OpError('not_found', undefined, explain(ctx, help));
    if (help.create && err.code === 'conflict' && err.details?.reason === 'not_found_at_rev') {
      const space = findVisible(ctx, help.ref.space!)!;
      throw new OpError('conflict', err.details, `${explainPath(ctx, space, help.ref.path!)} To create a document, omit ${help.create}.`);
    }
    throw err;
  }
}

/** External principals and callers who see no space (Guests) work through messages: they get the bare text. */
function messageOnlyCaller(ctx: AccessContext): boolean {
  return ctx.principal.external === true || visibleSpaces(ctx).length === 0;
}

function explain(ctx: AccessContext, help: AddressHelp): string {
  const { ref, folder, create, moves } = help;
  if (ref.id !== undefined) return explainId(ctx, ref.id, help);
  const space = findVisible(ctx, ref.space!);
  if (!space) return unknownSpace(ctx, ref.space!);
  if (folder) return explainFolder(ctx, space, ref.path!, folder.includeDeleted);
  if (create) return unavailable(space);
  if (moves && liveAt(ctx, space, pathKey(normalizePath(ref.path!)))) return unavailable(space);
  return explainPath(ctx, space, ref.path!);
}

function explainId(ctx: AccessContext, id: string, { moves, restores }: AddressHelp): string {
  // `restore` takes only an id: for `space/path` name the id of what was deleted there.
  const slash = id.indexOf('/');
  if (slash > 0) {
    const space = findVisible(ctx, id.slice(0, slash));
    const deleted = space && deletedAt(ctx, space, pathKey(id.slice(slash + 1)));
    return deleted ? deletedText(ctx, space, deleted) : UNKNOWN_ID;
  }
  const doc = readableDocViews(ctx, [id])[0];
  if (!doc) return UNKNOWN_ID;
  const space = ctx.snapshot.spaceById.get(doc.space_id)!;
  if (doc.deleted_at !== null && !restores) return deletedText(ctx, space, doc);
  return moves || restores ? unavailable(space) : ERROR_MESSAGES.not_found;
}

// --- Spaces --------------------------------------------------------------------------------------

function findVisible(ctx: AccessContext, slug: string): SpaceRow | undefined {
  const id = ctx.snapshot.spaceBySlug.get(slug)?.id;
  return visibleSpaces(ctx).find((v) => v.space.id === id)?.space;
}

function unknownSpace(ctx: AccessContext, slug: string): string {
  const wanted = plain(slug.toLowerCase());
  const rankOf = (s: string): number => {
    const have = plain(s);
    if (have === wanted) return 0;
    if (wanted !== '' && (have.includes(wanted) || wanted.includes(have))) return 1;
    return distance(have, wanted, typosIn(wanted)) !== undefined ? 2 : 3;
  };
  const slugs = visibleSpaces(ctx)
    .map((v) => ({ slug: v.space.slug, rank: rankOf(v.space.slug) }))
    .sort((a, b) => a.rank - b.rank || (a.slug < b.slug ? -1 : 1))
    .map((s) => s.slug);
  const more = slugs.length > SPACES_MAX ? ` and ${slugs.length - SPACES_MAX} more (list without arguments shows all)` : '';
  return `No space with this name that you can see (path without space starts with the space). Your spaces: ${slugs.slice(0, SPACES_MAX).join(', ')}${more}.`;
}

// --- Paths ---------------------------------------------------------------------------------------

interface PathRow {
  doc_id: string;
  space_id: string;
  path: string;
  path_key: string;
}

/** Documents of a visible space the caller can read, live or deleted: the permission filter comes before the cap. */
function readablePaths(ctx: AccessContext, space: SpaceRow, deleted = false): PathRow[] {
  const filter = readableDocsFilter(ctx, [space.id]);
  const rows = ctx.core.db
    .prepare(
      `SELECT d.id AS doc_id, d.space_id, d.path, d.path_key FROM documents d
       WHERE d.space_id = ? AND d.deleted_at IS ${deleted ? 'NOT NULL' : 'NULL'} AND (${filter.sql}) ORDER BY d.path_key LIMIT ?`,
    )
    .all(space.id, ...filter.params, SCAN_MAX) as PathRow[];
  return filterDocs(ctx, rows);
}

function liveAt(ctx: AccessContext, space: SpaceRow, key: string): DocumentView | undefined {
  const doc = getLiveDocViewByPathKey(ctx.core.db, space.id, key);
  return doc && atLeast(roleAt(ctx, space, key, doc.id), 'read') ? doc : undefined;
}

/**
 * The last deleted document at a path, under the condition `list include_deleted` shows it. The query does not know the
 * path: searched by path, one with a long hidden history of deletions would take more work than one never used.
 */
function deletedAt(ctx: AccessContext, space: SpaceRow, key: string): DocumentView | undefined {
  const filter = readableDocsFilter(ctx, [space.id]);
  const rows = ctx.core.db
    .prepare(
      `SELECT d.id, d.path_key FROM documents d
       WHERE d.space_id = ? AND d.deleted_at IS NOT NULL AND (${filter.sql}) ORDER BY d.deleted_at DESC, d.num DESC LIMIT ?`,
    )
    .all(space.id, ...filter.params, SCAN_MAX) as { id: string; path_key: string }[];
  const last = rows.find((r) => r.path_key === key);
  return last && readableDocViews(ctx, [last.id])[0];
}

function deletedText(ctx: AccessContext, space: SpaceRow, doc: DocumentView): string {
  const role = roleAt(ctx, space, doc.path_key, doc.id);
  const mayRestore = atLeast(role, 'write') && routeWrite(space, doc.path, role, ctx.principal.trust) === 'commit';
  // `restore` is outside the tool set of a plain agent; `revert` does the same there.
  const plainAgent = ctx.principal.kind === 'agent' && !hasAdminCapability(ctx.principal);
  const call = plainAgent ? `revert(id=${arg(doc.id)}, to_rev=${doc.head_rev - 1}, message="…")` : `restore(id=${arg(doc.id)})`;
  return `${name(doc.path)} was deleted at ${iso(doc.deleted_at!)}; read(id=${arg(doc.id)}) still shows it${mayRestore ? `, ${call} brings it back` : ''}.`;
}

/** The same for a folder closed to the caller and for a path taken by a document it cannot read. */
const unavailable = (space: SpaceRow): string => `The target path is not available to you in ${space.slug}; use another one.`;

function explainPath(ctx: AccessContext, space: SpaceRow, rawPath: string): string {
  const key = pathKey(normalizePath(rawPath));
  const rows = readablePaths(ctx, space);
  if (rows.some((r) => r.path_key.startsWith(`${key}/`))) {
    return `${name(rawPath)} is a folder; use list(space=${arg(space.slug)}, path=${arg(rawPath)}).`;
  }
  const deleted = deletedAt(ctx, space, key);
  if (deleted) return deletedText(ctx, space, deleted);
  const head = `No document at this path in ${space.slug} that you can read.`;
  const close = closest(rows.map((r) => r.path), key, space.slug);
  if (close.length) return `${head} Did you mean ${close.map(arg).join(' or ')}?`;
  const elsewhere = visibleSpaces(ctx)
    .filter((v) => v.space.id !== space.id && liveAt(ctx, v.space, key))
    .map((v) => v.space.slug)
    .sort();
  if (elsewhere.length) return `${head} The same path exists in ${elsewhere.slice(0, CLOSE_MAX).join(', ')}.`;
  return `${head} list(space=${arg(space.slug)}) or search shows what is there.`;
}

function explainFolder(ctx: AccessContext, space: SpaceRow, rawPath: string, includeDeleted: boolean): string {
  const path = normalizePath(rawPath.replace(/\/+$/, ''));
  const key = pathKey(path);
  const rows = readablePaths(ctx, space);
  const call = `list(space=${arg(space.slug)}, path=${arg(path)}`;
  if (rows.some((r) => r.path_key.startsWith(`${key}/`))) return `${name(path)} holds only messages; use handoff_inbox, or list with include_messages: true.`;
  if (rows.some((r) => r.path_key === key)) return `${name(path)} is a document; use read(space=${arg(space.slug)}, path=${arg(path)}).`;
  if (!includeDeleted && readablePaths(ctx, space, true).some((r) => r.path_key.startsWith(`${key}/`))) {
    return `Everything you can read in ${name(path)} was deleted; ${call}, include_deleted=true) shows it.`;
  }
  const folders = new Map<string, string>();
  for (const { path: p } of rows) {
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) folders.set(pathKey(p.slice(0, i)), p.slice(0, i));
  }
  const close = closest([...folders.values()], key, space.slug);
  return `No folder at this path in ${space.slug} that you can see. ${close.length ? `Did you mean ${close.map(arg).join(' or ')}?` : `list(space=${arg(space.slug)}) shows the top level.`}`;
}

// --- Closeness -----------------------------------------------------------------------------------

/** Without separators inside names: `kitchen-sink`, `Kitchen_Sink` and `kitchensink` are the same. */
const plain = (key: string): string => key.replace(/[\s_-]+/g, '');
const plainPath = (path: string): string => plain(pathKey(path).replace(/\.[a-z0-9]{1,8}$/, ''));
const baseOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
/** Typos allowed in a name: none in a short one. */
const typosIn = (name: string): number => (name.length < 5 ? 0 : name.length < 9 ? 1 : 2);

/** Up to three paths that differ in extension, case, separators or a typo, or have the same name in another folder. */
function closest(paths: readonly string[], key: string, slug: string): string[] {
  // `space/path` given together with `space`.
  const wanted = [key, ...(key.startsWith(`${slug}/`) ? [key.slice(slug.length + 1)] : [])].map(plainPath);
  const scored: { path: string; score: number }[] = [];
  for (const path of paths) {
    const have = plainPath(path);
    const score = Math.min(...wanted.map((w) => closeness(have, w)));
    if (score < Infinity) scored.push({ path, score });
  }
  return scored
    .sort((a, b) => a.score - b.score || (a.path < b.path ? -1 : 1))
    .slice(0, CLOSE_MAX)
    .map((s) => s.path);
}

function closeness(have: string, wanted: string): number {
  if (have === wanted) return 0;
  const base = baseOf(wanted);
  if (base === '') return Infinity;
  const typos = distance(have, wanted, typosIn(base));
  if (typos !== undefined) return typos;
  if (baseOf(have) === base) return 10;
  const inName = distance(baseOf(have), base, typosIn(base));
  return inName !== undefined ? 10 + inName : Infinity;
}

/** Edit distance (insert, delete, replace, swap of neighbours) up to `max`, undefined beyond; only the diagonal band is computed. */
function distance(a: string, b: string, max: number): number | undefined {
  if (Math.abs(a.length - b.length) > max) return undefined;
  if (max === 0) return a === b ? 0 : undefined;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row: number[] = [];
    row[0] = i;
    let best = i;
    for (let j = Math.max(1, i - max); j <= Math.min(b.length, i + max); j++) {
      const same = a[i - 1] === b[j - 1];
      let d = Math.min((prev[j - 1] ?? Infinity) + (same ? 0 : 1), (prev[j] ?? Infinity) + 1, (row[j - 1] ?? Infinity) + 1);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, (before[j - 2] ?? Infinity) + 1);
      row[j] = d;
      best = Math.min(best, d);
    }
    if (best > max) return undefined;
    before = prev;
    prev = row;
  }
  const d = prev[b.length]!;
  return d <= max ? d : undefined;
}
