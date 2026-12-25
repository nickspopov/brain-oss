// Search. Candidates are selected by a single SQL query that already carries the permission
// condition, up to a cap. Ranking (BM25F with column weights) is computed in the application over
// the accessible set only: N, df and average lengths come from visible documents, so hidden documents
// change neither the results nor their order. `score` is never exposed.
import { readTextBlob } from '../blobs.js';
import { openCursor, sealCursor } from '../cursor.js';
import { docInfo, type DocInfoOut } from '../docview.js';
import { bodyWithoutFrontmatter } from '../frontmatter.js';
import {
  candidateSizes,
  candidateTermCounts,
  candidateTermInstances,
  countReadableDocs,
  readableDocViews,
  searchCandidateKeys,
  visibleSpaceIdsBySlug,
  visibleSpaces,
  type AccessContext,
  type SearchKeyRow,
  type TermKey,
} from '../guard.js';
import { visibleMessages } from '../inbox.js';
import { matchExpr, matchingTokens, parseQuery, type QueryTerm, type Token } from './tokenize.js';

export const COLUMNS = ['title', 'tags', 'path', 'headings', 'body'] as const;
export type Column = (typeof COLUMNS)[number];
const WEIGHTS: Record<Column, number> = { title: 8, tags: 5, path: 4, headings: 3, body: 1 };

/** Maximum candidates per query (after the permission condition). */
const CANDIDATE_CAP = 2000;
/** Result depth: at most 200 results. */
export const MAX_DEPTH = 200;
const K1 = 1.2;
const B = 0.75;
/** Snippet window, in characters. */
const SNIPPET_CHARS = 240;
/** The matches of one passage lie within this many characters: the rest of the snippet is context. */
const PASSAGE_CHARS = 200;

export interface SearchInput {
  query: string;
  spaces?: string[] | undefined;
  pathPrefix?: string | undefined;
  tags?: string[] | undefined;
  limit: number;
  cursor?: string | undefined;
}

export interface Snippet {
  text: string;
  highlights: [number, number][];
}

export interface SearchHit {
  doc: DocInfoOut;
  snippet: Snippet;
  matched_in: Column[];
  /** `partial`: only some of the query's words occur in the document. */
  match: 'all' | 'partial';
  /** The query's words that do not occur in it, as typed. */
  missing_words?: string[];
  /** The document is a message: its thread, as `read` gives it. */
  thread_id?: string;
}

/** What to do about an empty first page: only the caller's own query and spaces it can read. */
export interface NoResults {
  searched_spaces: string[];
  /** Spaces searched beyond the ones listed. */
  searched_more?: number;
  suggestion: string;
}

/** Candidate: keys and statistics (stem columns are not read, to save memory). */
interface Candidate {
  num: number;
  id: string;
  updated_at: number;
  /** Column length in tokens. */
  lens: Record<Column, number>;
  /** counts[term][column]: number of occurrences. */
  counts: number[][];
}

interface Scored {
  row: Candidate;
  score: number;
  matched: Column[];
  missing: string[];
}

/** Column order in the fts_docs table (fts_docs_docsize stores lengths in this order). */
const TABLE_COLUMNS: readonly Column[] = ['title', 'path', 'tags', 'headings', 'body'];

/**
 * Index term for a stem: unicode61 (remove_diacritics) strips diacritics from Latin, so the FTS5
 * vocabulary stores "café" as "cafe". Cyrillic is unchanged (stems already have yo folded into ye).
 */
export function indexTerm(stem: string): string {
  if (/^[a-z0-9\p{Script=Cyrillic}]*$/u.test(stem)) return stem;
  return [...stem].map((ch) => (/\p{Script=Latin}/u.test(ch) ? ch.normalize('NFD').replace(/\p{M}/gu, '') : ch)).join('');
}

function termKey(stem: string, prefix: boolean): TermKey {
  const t = indexTerm(stem);
  return prefix ? { from: t, to: `${t}\u{10FFFF}` } : { exact: t };
}

/**
 * Term occurrences per candidate and column from the FTS5 vocabulary (fts5vocab): a word or prefix is
 * counted from the index; a phrase by positions (each next word at the next position of the same column).
 */
function termCountsByDoc(ctx: AccessContext, term: QueryTerm, nums: ReadonlySet<number>): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const add = (doc: number, col: string, n: number): void => {
    const ci = COLUMNS.indexOf(col as Column);
    if (ci === -1) return;
    let row = out.get(doc);
    if (!row) out.set(doc, (row = COLUMNS.map(() => 0)));
    row[ci]! += n;
  };
  const last = term.stems.length - 1;
  if (last === 0) {
    for (const r of candidateTermCounts(ctx, termKey(term.stems[0]!, term.prefix), nums)) add(r.doc, r.col, r.n);
    return out;
  }
  const positions = term.stems.map((stem, j) => {
    const set = new Set<string>();
    for (const r of candidateTermInstances(ctx, termKey(stem, term.prefix && j === last), nums)) set.add(`${r.doc}:${r.col}:${r.offset}`);
    return set;
  });
  for (const key of positions[0]!) {
    const [doc, col, off] = key.split(':') as [string, string, string];
    let ok = true;
    for (let j = 1; j <= last && ok; j++) ok = positions[j]!.has(`${doc}:${col}:${Number(off) + j}`);
    if (ok) add(Number(doc), col, 1);
  }
  return out;
}

function tagsOfMeta(meta: string): string[] {
  try {
    const t = (JSON.parse(meta) as { tags?: unknown }).tags;
    if (typeof t === 'string') return [t.trim().toLowerCase()];
    if (Array.isArray(t)) return t.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => String(x).trim().toLowerCase());
  } catch {
    // meta is valid JSON (CHECK); tags are optional.
  }
  return [];
}

function prefixKeyOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const k = raw.normalize('NFC').toLowerCase().replace(/^\/+/, '');
  return k === '' ? undefined : k;
}

/** BM25F over the accessible set: idf from visible documents, column lengths from candidates. */
function rank(ctx: AccessContext, terms: QueryTerm[], rows: Candidate[], idfSource: Map<string, number>): Scored[] {
  const avg = {} as Record<Column, number>;
  for (const c of COLUMNS) {
    const total = rows.reduce((n, r) => n + r.lens[c], 0);
    avg[c] = rows.length > 0 && total > 0 ? total / rows.length : 1;
  }
  const n = countReadableDocs(ctx);
  return rows.map((row) => {
    let score = 0;
    const matched = new Set<Column>();
    terms.forEach((t, ti) => {
      const key = matchExpr([t], 'AND');
      const df = idfSource.get(key) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      let tf = 0;
      COLUMNS.forEach((c, ci) => {
        const k = row.counts[ti]![ci]!;
        if (k === 0) return;
        matched.add(c);
        tf += (WEIGHTS[c] * k) / (1 - B + (B * row.lens[c]) / avg[c]);
      });
      if (tf > 0) score += (idf * tf * (K1 + 1)) / (tf + K1);
    });
    const missing = terms.filter((_, ti) => row.counts[ti]!.every((k) => k === 0)).map((t) => t.text);
    return { row, score, matched: COLUMNS.filter((c) => matched.has(c)), missing };
  });
}

function byScore(a: Scored, b: Scored): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.row.updated_at !== a.row.updated_at) return b.row.updated_at - a.row.updated_at;
  return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
}

interface Occurrence {
  term: number;
  tokens: Token[];
  start: number;
  end: number;
}

/** Where the query's words and whole phrases occur in the text, by the same rules as the index. */
function occurrencesOf(text: string, terms: readonly QueryTerm[]): Occurrence[] {
  const wanted = terms.map((t) => ({ stems: t.stems.map(indexTerm), prefix: t.prefix }));
  const matches = (t: (typeof wanted)[number], j: number, stem: string) =>
    stem === t.stems[j] || (t.prefix && j === t.stems.length - 1 && stem.startsWith(t.stems[j]!));
  // Only matched tokens: the whole text is not turned into a token array (search memory).
  const hits = matchingTokens(text, (raw) => {
    const stem = indexTerm(raw);
    return wanted.some((t) => t.stems.some((_, j) => matches(t, j, stem)));
  }).map((h) => ({ ...h, stem: indexTerm(h.stem) }));
  const out: Occurrence[] = [];
  hits.forEach((h, i) => {
    wanted.forEach((t, term) => {
      const tokens = hits.slice(i, i + t.stems.length);
      if (tokens.length < t.stems.length || !tokens.every((x, j) => x.index === h.index + j && matches(t, j, x.stem))) return;
      out.push({ term, tokens, start: h.start, end: tokens[tokens.length - 1]!.end });
    });
  });
  return out;
}

/** The densest passage: most distinct query words, then most occurrences, then the first. */
function densest(occ: readonly Occurrence[]): { start: number; end: number } | undefined {
  let best: { start: number; end: number } | undefined;
  let bestWords = 0;
  let bestCount = 0;
  const inWindow = new Map<number, number>();
  let hi = 0;
  const add = (term: number, n: number) => {
    const count = (inWindow.get(term) ?? 0) + n;
    if (count === 0) inWindow.delete(term);
    else inWindow.set(term, count);
  };
  occ.forEach((o, lo) => {
    while (hi < occ.length && (hi <= lo || occ[hi]!.end <= o.start + PASSAGE_CHARS)) add(occ[hi++]!.term, 1);
    if (inWindow.size > bestWords || (inWindow.size === bestWords && hi - lo > bestCount)) {
      best = { start: o.start, end: occ[hi - 1]!.end };
      bestWords = inWindow.size;
      bestCount = hi - lo;
    }
    add(o.term, -1);
  });
  return best;
}

/**
 * Snippet from the source text (the index holds stems, which cannot be shown): about 240 characters around the
 * densest passage of the body, from the start of its line where that fits. The leading `# title` line is left out
 * (every result carries the title); without a match in the rest, the first body lines. Whitespace runs are
 * collapsed; `highlights` are half-open intervals in the `text` string (JS indices).
 */
export function buildSnippet(source: string, terms: readonly QueryTerm[]): Snippet {
  const text = source.replace(/^\s*#[ \t][^\n]*/, '').trim() || source.trim();
  const occ = occurrencesOf(text, terms);
  const hits = [...new Map(occ.flatMap((o) => o.tokens).map((t) => [t.start, t])).values()].sort((a, b) => a.start - b.start);
  const passage = densest(occ);
  let from = 0;
  if (passage) {
    const line = text.lastIndexOf('\n', passage.start) + 1;
    from = passage.end - line <= SNIPPET_CHARS ? line : Math.max(0, passage.start - 40);
    // Near the end of the text: start on an earlier line instead of returning a short snippet.
    const latest = text.length - SNIPPET_CHARS;
    if (latest <= 0) from = 0;
    else if (from > latest) {
      const earlier = text.indexOf('\n', latest - 1) + 1;
      if (earlier > 0 && earlier < from) from = earlier;
    }
  }
  let to = Math.min(text.length, from + SNIPPET_CHARS);
  // Do not cut a word or a surrogate pair at the boundaries.
  if (from > 0 && text[from - 1] !== '\n') {
    const ws = text.slice(from, from + 40).search(/\s/);
    if (ws >= 0 && !hits.some((h) => h.start >= from && h.start < from + ws)) from += ws + 1;
    else if (/[\uDC00-\uDFFF]/.test(text[from] ?? '')) from++;
  }
  if (to < text.length) {
    const tail = text.slice(Math.max(from, to - 40), to);
    const ws = tail.search(/\s\S*$/);
    if (ws >= 0) {
      const cut = Math.max(from, to - 40) + ws;
      if (!hits.some((h) => h.start < to && h.end > cut)) to = cut;
    }
    if (/[\uD800-\uDBFF]/.test(text[to - 1] ?? '')) to--;
  }
  // Collapse whitespace while keeping an index map.
  let out = '';
  const map: number[] = [];
  let space = false;
  for (let i = from; i < to; i++) {
    const ch = text[i]!;
    map[i - from] = out.length;
    if (/\s/.test(ch)) {
      if (!space && out.length > 0) out += ' ';
      space = true;
    } else {
      out += ch;
      space = false;
    }
  }
  map[to - from] = out.length;
  const trimmed = out.trimEnd();
  const highlights: [number, number][] = hits
    .filter((h) => h.start >= from && h.end <= to)
    .map((h): [number, number] => [map[h.start - from]!, Math.min(map[h.end - from]!, trimmed.length)])
    .filter(([a, b]) => b > a);
  return { text: trimmed, highlights };
}

function snippetFor(ctx: AccessContext, view: { kind: 'text' | 'file'; content_hash: string; path: string }, terms: QueryTerm[]): Snippet {
  if (view.kind !== 'text') return { text: '', highlights: [] };
  const text = readTextBlob(ctx.core, view.content_hash);
  if (text === undefined) return { text: '', highlights: [] };
  return buildSnippet(bodyWithoutFrontmatter(text), terms);
}

interface Scope {
  spaceIds?: string[] | undefined;
  pathPrefixKey?: string | undefined;
  tags?: string[] | undefined;
}

function scopeOf(ctx: AccessContext, input: Pick<SearchInput, 'spaces' | 'pathPrefix' | 'tags'>): Scope {
  return {
    spaceIds: input.spaces ? visibleSpaceIdsBySlug(ctx, input.spaces) : undefined,
    pathPrefixKey: prefixKeyOf(input.pathPrefix),
    tags: input.tags?.map((t) => t.trim().toLowerCase()).filter((t) => t !== ''),
  };
}

function candidateKeys(ctx: AccessContext, terms: QueryTerm[], op: 'AND' | 'OR', scope: Scope): SearchKeyRow[] {
  if (terms.length === 0 || scope.spaceIds?.length === 0) return [];
  const rows = searchCandidateKeys(ctx, { match: matchExpr(terms, op), spaceIds: scope.spaceIds, pathPrefixKey: scope.pathPrefixKey, cap: CANDIDATE_CAP });
  const { tags } = scope;
  if (!tags || tags.length === 0) return rows;
  return rows.filter((r) => {
    const own = tagsOfMeta(r.meta);
    return tags.every((t) => own.includes(t));
  });
}

/** Order of the results; part of the cursor, so a cursor issued under another order is refused. */
const ORDER = 'all-docs,all-mail,partial-docs,partial-mail';

/** `search`. */
export function search(ctx: AccessContext, input: SearchInput): { results: SearchHit[]; next_cursor?: string } {
  const terms = parseQuery(input.query);
  const scope = scopeOf(ctx, input);
  const params = { q: input.query, s: input.spaces ?? null, p: scope.pathPrefixKey ?? null, t: scope.tags ?? null, l: input.limit, o: ORDER };
  const offset = input.cursor ? openCursor(ctx, 'search', input.cursor, params) : 0;
  const keys = candidateKeys(ctx, terms, terms.length > 1 ? 'OR' : 'AND', scope);
  if (keys.length === 0) return { results: [] };
  const nums = new Set(keys.map((k) => k.num));
  const sizes = candidateSizes(ctx, keys.map((k) => k.num));
  const perTerm = terms.map((t) => termCountsByDoc(ctx, t, nums));
  const all: Candidate[] = keys.map((k) => {
    const sz = sizes.get(k.num) ?? [];
    const lens = {} as Record<Column, number>;
    TABLE_COLUMNS.forEach((c, i) => (lens[c] = sz[i] ?? 0));
    return { num: k.num, id: k.id, updated_at: k.updated_at, lens, counts: perTerm.map((m) => m.get(k.num) ?? COLUMNS.map(() => 0)) };
  });
  const andIds = new Set((terms.length > 1 ? candidateKeys(ctx, terms, 'AND', scope) : keys).map((r) => r.id));
  const mail = visibleMessages(ctx, keys.map((k) => k.id));
  const df = new Map<string, number>();
  for (const t of terms) {
    const key = matchExpr([t], 'AND');
    df.set(key, countReadableDocs(ctx, key));
  }
  const scored = rank(ctx, terms, all, df).sort(byScore);
  /** One match class: documents first, then mail. */
  const inClass = (every: boolean): Scored[] => {
    const rows = scored.filter((s) => andIds.has(s.row.id) === every);
    return [...rows.filter((s) => !mail.has(s.row.id)), ...rows.filter((s) => mail.has(s.row.id))];
  };
  const head = inClass(true);
  // "All words" first; then, if there are fewer than limit, an "any word" tail without duplicates.
  const ordered = head.length < input.limit ? [...head, ...inClass(false)] : head;
  const depth = ordered.slice(0, MAX_DEPTH);
  const page = depth.slice(offset, offset + input.limit);
  const views = new Map(readableDocViews(ctx, page.map((s) => s.row.id)).map((v) => [v.id, v]));
  const results: SearchHit[] = [];
  for (const s of page) {
    const v = views.get(s.row.id);
    if (!v) continue;
    const message = mail.get(v.id);
    results.push({
      doc: docInfo(ctx, v),
      snippet: snippetFor(ctx, v, terms),
      matched_in: s.matched,
      ...(andIds.has(v.id) ? { match: 'all' as const } : { match: 'partial' as const, missing_words: s.missing }),
      ...(message ? { thread_id: message.thread_id } : {}),
    });
  }
  const next = offset + input.limit < depth.length ? sealCursor(ctx, 'search', offset + input.limit, params) : undefined;
  return { results, ...(next ? { next_cursor: next } : {}) };
}

/** Spaces named in an empty result. */
const SEARCHED_SHOWN = 20;

/**
 * Help for a search without results: the spaces searched (readable ones only; a hidden and an unknown space are
 * both just absent) and one suggestion. Every probe goes through the caller's own access filter.
 */
export function explainNoResults(ctx: AccessContext, input: Omit<SearchInput, 'limit' | 'cursor'>): NoResults {
  const scope = scopeOf(ctx, input);
  const slugs = visibleSpaces(ctx)
    .filter((v) => scope.spaceIds?.includes(v.space.id) ?? true)
    .map((v) => v.space.slug);
  return {
    searched_spaces: slugs.slice(0, SEARCHED_SHOWN),
    ...(slugs.length > SEARCHED_SHOWN ? { searched_more: slugs.length - SEARCHED_SHOWN } : {}),
    suggestion: suggestionFor(ctx, parseQuery(input.query), scope, slugs[0]),
  };
}

function suggestionFor(ctx: AccessContext, terms: QueryTerm[], scope: Scope, firstSlug: string | undefined): string {
  if (terms.length === 0) return 'The query has no searchable word: use words of two or more letters, or numbers.';
  if (firstSlug === undefined) {
    return scope.spaceIds ? 'None of the spaces you named is one you can read: drop spaces to search all of yours.' : 'There is no space you can read yet.';
  }
  const found = (t: QueryTerm[], s: Scope) => candidateKeys(ctx, t, 'OR', s).length > 0;
  const filters = [
    ...(scope.tags?.length ? [{ name: 'tags', off: { tags: undefined } }] : []),
    ...(scope.pathPrefixKey !== undefined ? [{ name: 'path_prefix', off: { pathPrefixKey: undefined } }] : []),
    ...(scope.spaceIds ? [{ name: 'spaces', off: { spaceIds: undefined } }] : []),
  ];
  const one = filters.find((f) => found(terms, { ...scope, ...f.off }));
  if (one) return `There are matches without ${one.name}: drop that filter.`;
  if (filters.length > 1 && found(terms, {})) return `There are matches without ${filters.map((f) => f.name).join(' and ')}: drop these filters.`;
  const words = terms.flatMap((t) => (t.stems.length > 1 ? t.stems.map((stem) => ({ stems: [stem], prefix: false, text: stem })) : []));
  if (words.length > 0 && found(words, scope)) return 'The exact phrase does not occur, but words of it do: search them without quotes or punctuation.';
  return `Try other words (a synonym, or the other language), or browse with list(space="${firstSlug}").`;
}
