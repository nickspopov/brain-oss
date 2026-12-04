// The Library, Read and History area client (W8, spec §2.1, §9.2, §9.3.2): built on the shared `call`, so headers,
// errors and reachability are the same everywhere. Parts that need ops or fields of a later contract (pins and the
// read mark of 1.21, the history summary of 1.22) are feature-checked: absent → the UI hides them.
import { useQuery } from '@tanstack/react-query';
import { admin, api, ApiError, call, type DocRef } from './client';
import type { AdminPrincipal, HistoryOut, ReadOut, RevInfo, SpaceInfo, WhoamiOut } from './types';

// ------------------------------------------------------------------ feature checks

/**
 * Whether the server has an operation: it is called with an input its schema refuses, so nothing runs; an unknown
 * operation answers `not_found`, a known one `invalid_input` (or anything else).
 */
async function hasOp(op: string): Promise<boolean> {
  try {
    await call(op, {});
    return true;
  } catch (e) {
    return !(e instanceof ApiError && (e.code === 'not_found' || e.code === 'network'));
  }
}

/** `space_pin` (contract 1.21): pins in Library and the sidebar. */
export function usePinsAvailable(): boolean {
  const q = useQuery({ queryKey: ['feature', 'space_pin'], queryFn: () => hasOp('space_pin'), staleTime: Infinity, retry: false });
  return q.data === true;
}

export const pinSpace = (input: { space: string; pinned: boolean; before?: string }) => call<{ space: string; pinned: boolean }>('space_pin', input);

// ------------------------------------------------------------------ spaces, homes, unsorted notes

/** A principal as `admin_principal_list` returns it, with the home assignment (contract 1.16). */
type PrincipalWithHome = AdminPrincipal & { home_space?: string | null };

export interface Home {
  /** The handle of the agent the home belongs to. */
  of: string;
  /** Its display name. */
  name: string;
}

/**
 * Agent homes by space slug — the one helper for Library and the sidebar (spec §9.2 home rule, as amended for the UI):
 * a caller with the admin capability names every home from `admin_principal_list[].home_space`; anyone else only their
 * own home, from `whoami.home_space`. The `spaces` fields `kind:'home'` + `home_of` (contract 1.21) are taken when
 * present. Never inferred from a slug.
 */
export function useHomes(isAdmin: boolean, spaces: SpaceInfo[] | undefined): Map<string, Home> {
  const q = useQuery({
    queryKey: ['library', 'homes'],
    queryFn: async () => (await admin.principalList(true)).principals as PrincipalWithHome[],
    enabled: isAdmin,
    retry: false,
    staleTime: 60_000,
  });
  const own = useQuery({
    queryKey: ['library', 'own-home'],
    queryFn: async () => (await api.whoami()) as WhoamiOut & { home_space?: string | null },
    enabled: !isAdmin,
    retry: false,
    staleTime: 300_000,
  });
  const homes = new Map<string, Home>();
  const byName = new Map((q.data ?? []).map((p) => [p.name, p]));
  if (isAdmin) for (const p of q.data ?? []) if (p.home_space) homes.set(p.home_space, { of: p.name, name: p.display_name || p.name });
  if (!isAdmin && own.data?.home_space) homes.set(own.data.home_space, { of: own.data.principal.name, name: own.data.principal.name });
  // Only spaces the caller sees are homes in its lists.
  const visible = spaces ? new Set(spaces.map((s) => s.slug)) : null;
  for (const slug of [...homes.keys()]) if (visible && !visible.has(slug)) homes.delete(slug);
  for (const s of spaces ?? []) {
    if (s.kind === 'home' && s.home_of && !homes.has(s.slug)) {
      const p = byName.get(s.home_of);
      homes.set(s.slug, { of: s.home_of, name: p?.display_name || s.home_of });
    }
  }
  return homes;
}

export interface UnsortedItem {
  space: string;
  path: string;
  id: string;
  title: string;
  summary: string | null;
  author: string | null;
  last_author: string;
  created_at: string;
  age_days: number;
}
export interface UnsortedOut {
  items: UnsortedItem[];
  spaces: { space: string; count: number; oldest: { path: string; id: string; created_at: string; age_days: number } }[];
  totals: { items: number; older_than_14d: number };
  next_offset?: number;
}

/** `curation_unsorted_list` (curators and the superadmin; for everyone else an unknown op → no data, nothing shown). */
export function useUnsorted(enabled: boolean) {
  return useQuery({
    queryKey: ['library', 'unsorted'],
    queryFn: () => call<UnsortedOut>('curation_unsorted_list', { limit: 500 }),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
}

// ------------------------------------------------------------------ read with the read mark

/** `read` with the 1.21 read-mark fields (present only for a person; absent before 1.21). */
export type ReadMarked = ReadOut & { you_read_rev?: number; new_since_you_read?: number };

export const readDoc = (input: DocRef & { rev?: number; format?: 'full' | 'meta'; max_bytes?: number }) => call<ReadMarked>('read', input);

// ------------------------------------------------------------------ history and its summary

export interface HistorySummary {
  total: number;
  first_at: string | null;
  by_author: { name: string; count: number }[];
  authors_more?: number;
  by_week: { week_start: string; count: number; authors: string[]; authors_more?: number }[];
  weeks_more?: number;
  partial?: boolean;
}

/** Monday 00:00 (local) of the week of `iso`, as an ISO date (yyyy-mm-dd). */
export function weekStart(iso: string): string {
  const d = new Date(iso);
  const day = (d.getDay() + 6) % 7;
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${m.getFullYear()}-${pad(m.getMonth() + 1)}-${pad(m.getDate())}`;
}

/** The summary folded from loaded revisions (newest first), as `history({summary})` (contract 1.22) defines it. */
export function foldSummary(revs: RevInfo[], partial: boolean): HistorySummary {
  const authors = new Map<string, number>();
  const weeks = new Map<string, { count: number; authors: Map<string, number> }>();
  for (const r of revs) {
    authors.set(r.author.name, (authors.get(r.author.name) ?? 0) + 1);
    const w = weekStart(r.created_at);
    const cur = weeks.get(w) ?? { count: 0, authors: new Map<string, number>() };
    cur.count++;
    cur.authors.set(r.author.name, (cur.authors.get(r.author.name) ?? 0) + 1);
    weeks.set(w, cur);
  }
  const rank = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  return {
    total: revs.length,
    first_at: revs.length ? revs[revs.length - 1]!.created_at : null,
    by_author: rank(authors).map(([name, count]) => ({ name, count })),
    by_week: [...weeks]
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .map(([week_start, w]) => ({ week_start, count: w.count, authors: rank(w.authors).map(([n]) => n) })),
    ...(partial ? { partial: true } : {}),
  };
}

/** Whether `history` accepts `summary` (contract 1.22); learnt from the first call of the session. */
let summaryKnown: boolean | null = null;

/** How many revisions the panel loads at most (4 pages of the op's maximum). */
export const HISTORY_CAP = 800;

/**
 * Every revision (up to HISTORY_CAP, newest first) and the summary: the server's when it has `history.summary`,
 * else folded here over the loaded revisions.
 */
export async function historyAll(ref: { space: string; path: string }): Promise<{ revisions: RevInfo[]; summary: HistorySummary; more: boolean }> {
  let first: HistoryOut & { summary?: HistorySummary };
  if (summaryKnown !== false) {
    try {
      first = await call<HistoryOut & { summary?: HistorySummary }>('history', { ...ref, limit: 200, summary: true });
      summaryKnown = true;
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'invalid_input')) throw e;
      summaryKnown = false;
      first = await api.history({ ...ref, limit: 200 });
    }
  } else first = await api.history({ ...ref, limit: 200 });
  const revisions = [...first.revisions];
  let cursor = first.next_cursor;
  while (cursor && revisions.length < HISTORY_CAP) {
    const page = await api.history({ ...ref, limit: 200, cursor });
    revisions.push(...page.revisions);
    cursor = page.next_cursor;
  }
  return { revisions, summary: first.summary ?? foldSummary(revisions, cursor !== undefined), more: cursor !== undefined };
}
