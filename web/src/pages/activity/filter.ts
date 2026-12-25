// All activity's address and filters (spec §2.1 `/activity?author=&space=&kind=&before=`; §2.2 `/feed?attention=1` →
// `kind=flagged`). Ported from the v0.4.1 feed helpers (lib/feed.ts): the filters live in the URL so a link can be
// shared; "flagged" (the old "needs attention") is a client filter that reads on by itself within a page budget.

export type ActivityKind = 'docs' | 'proposals' | 'mail' | 'notes' | 'flagged';
export const ACTIVITY_KINDS: ActivityKind[] = ['docs', 'proposals', 'mail', 'notes', 'flagged'];

export interface ActivityFilter {
  space?: string;
  author?: string;
  kind?: ActivityKind;
  /** The end of the newest window shown (local day "YYYY-MM-DD", exclusive of later days); absent = now. */
  before?: string;
}

export function activityFilterFromParams(p: URLSearchParams): ActivityFilter {
  const space = p.get('space')?.trim();
  const author = p.get('author')?.trim();
  const raw = p.get('kind')?.trim();
  // The v0.4.1 address `attention=1` is the same filter as kind=flagged (an old link may still carry it).
  const kind = raw && (ACTIVITY_KINDS as string[]).includes(raw) ? (raw as ActivityKind) : p.get('attention') === '1' ? 'flagged' : undefined;
  const before = p.get('before')?.trim();
  return { ...(space ? { space } : {}), ...(author ? { author } : {}), ...(kind ? { kind } : {}), ...(before && /^\d{4}-\d{2}-\d{2}$/.test(before) ? { before } : {}) };
}

export function activityParams(f: ActivityFilter): URLSearchParams {
  const p = new URLSearchParams();
  if (f.space) p.set('space', f.space);
  if (f.author) p.set('author', f.author);
  if (f.kind) p.set('kind', f.kind);
  if (f.before) p.set('before', f.before);
  return p;
}

/** The handle for what was typed in "Person or agent": a handle, or the display name of exactly one of `people`; else as typed. */
export function authorOf(text: string, people: { name: string; display_name: string }[] | undefined): string | undefined {
  const s = text.trim();
  if (!s) return undefined;
  if (people?.some((p) => p.name === s)) return s;
  const named = (people ?? []).filter((p) => p.display_name.toLowerCase() === s.toLowerCase());
  return named.length === 1 ? named[0]!.name : s;
}

/** `activity` input of the fallback for a filter: only set fields; "flagged" is a client filter. */
export function activityInput(f: ActivityFilter, before?: string, limit = 50): { space?: string; author?: string; before?: string; limit: number } {
  return { ...(f.space ? { space: f.space } : {}), ...(f.author ? { author: f.author } : {}), ...(before ? { before } : {}), limit };
}

/** The digest `kinds` of a filter (flagged reads every kind and filters on `flagged`). */
export function digestKinds(f: ActivityFilter): ('docs' | 'proposals' | 'mail' | 'notes')[] | undefined {
  return f.kind && f.kind !== 'flagged' ? [f.kind] : undefined;
}

/** Events shown for a filter: with kind=flagged only flagged ones. */
export function visibleEvents<T extends { flagged: boolean }>(events: T[], f: ActivityFilter): T[] {
  return f.kind === 'flagged' ? events.filter((e) => e.flagged) : events;
}

/**
 * Whether to read the next window on its own: with the flagged filter a window may hold no matching event at all. We
 * keep reading while there are fewer matches than `want` and the per-click budget of windows is not used up (so as not
 * to silently read the whole history).
 */
export function shouldAutoLoad(s: { attention: boolean; shown: number; want: number; hasNext: boolean; fetching: boolean; pagesThisRound: number; budget: number }): boolean {
  return s.attention && s.hasNext && !s.fetching && s.shown < s.want && s.pagesThisRound < s.budget;
}

/** Groups consecutive items by local day (`at` = epoch ms or ISO), newest first as given. */
export function groupByDay<T>(items: T[], at: (x: T) => number | string, fmt: (d: Date) => string): { day: string; items: T[] }[] {
  const out: { day: string; items: T[] }[] = [];
  for (const it of items) {
    const v = at(it);
    const d = new Date(v);
    const day = Number.isNaN(d.getTime()) ? String(v).slice(0, 10) : fmt(d);
    const last = out[out.length - 1];
    if (last && last.day === day) last.items.push(it);
    else out.push({ day, items: [it] });
  }
  return out;
}

/** Epoch ms of the end of a `before` day (its local midnight), or now. */
export function untilOf(before: string | undefined, now = Date.now()): number {
  if (!before) return now;
  const [y, m, d] = before.split('-').map(Number);
  return new Date(y!, m! - 1, d!).getTime();
}
