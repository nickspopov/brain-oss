// Home space (principals.home_space_id) and the path of a path-less `write`:
// <space>/unsorted/YYYY-MM-DD-<slug>.md. Nothing ever falls back to another space.
import { atLeast } from './access/resolve.js';
import { invalidInput } from './errors.js';
import { parseText } from './frontmatter.js';
import { visibleSpaces, type AccessContext } from './guard.js';
import { pathKey } from './paths.js';
import type { SpaceRow } from '../store/types.js';

export const UNSORTED = 'unsorted';
const SLUG_MAX = 50;

/** The caller's home space, if set and visible to it. */
export function homeSpaceOf(ctx: AccessContext): SpaceRow | undefined {
  const row = ctx.core.db.prepare('SELECT home_space_id FROM principals WHERE id = ?').get(ctx.principal.id) as { home_space_id: string | null } | undefined;
  const id = row?.home_space_id;
  if (!id) return undefined;
  const space = ctx.snapshot.spaceById.get(id);
  if (!space) return undefined;
  return visibleSpaces(ctx).some((v) => v.space.id === space.id) ? space : undefined;
}

/** Slug of the caller's home space, or null. */
export function homeSpaceSlug(ctx: AccessContext): string | null {
  return homeSpaceOf(ctx)?.slug ?? null;
}

/** Kebab-case ASCII from the title or first line of the content, at most 50 characters. */
export function slugFromContent(content: string): string {
  const parsed = parseText(content, 'note.md');
  const fmTitle = typeof parsed.meta.title === 'string' ? parsed.meta.title : '';
  const first = parsed.body.split('\n').find((l) => l.trim() !== '') ?? '';
  const source = fmTitle.trim() || first.replace(/^\s{0,3}#{1,6}\s*/, '');
  const slug = source
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  return slug || 'note';
}

/**
 * Space for a path-less write: the given slug, else the home space. Without either, invalid_input
 * naming the spaces the caller can write to.
 */
export function pathlessSpace(ctx: AccessContext, given: string | undefined): string {
  if (given !== undefined) return given;
  const home = homeSpaceOf(ctx);
  if (home) return home.slug;
  const writable = visibleSpaces(ctx)
    .filter((v) => atLeast(v.role, 'write') && v.space.archived_at === null)
    .map((v) => v.space.slug)
    .sort();
  throw invalidInput('space', `no home space, so a write without path needs \`space\`. Use the space the note is about; you can write to: ${writable.length ? writable.join(', ') : '(none: you cannot write anywhere)'}`);
}

/** `unsorted/YYYY-MM-DD-<slug>.md` (UTC date), with -2, -3… if a live document already has the path. */
export function unsortedPath(ctx: AccessContext, spaceSlug: string, content: string): string {
  const date = new Date(ctx.core.now()).toISOString().slice(0, 10);
  const base = `${UNSORTED}/${date}-${slugFromContent(content)}`;
  const space = ctx.snapshot.spaceBySlug.get(spaceSlug);
  if (!space) return `${base}.md`;
  const taken = ctx.core.db.prepare('SELECT 1 FROM documents WHERE space_id = ? AND path_key = ? AND deleted_at IS NULL');
  for (let n = 1; ; n++) {
    const path = n === 1 ? `${base}.md` : `${base}-${n}.md`;
    if (!taken.get(space.id, pathKey(path))) return path;
  }
}
