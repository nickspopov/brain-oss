// Search (spec §2.1 `/search?q=&space=`, §8: the phone's Search tab): as you type, the palette's list as a page (`jump`);
// for the submitted query one list of documents and conversations (`search` and the conversations `jump` found by
// subject, each once), with people, spaces and actions above it. Matches are highlighted from offsets; no HTML is built.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '../api/client';
import type { SearchHit, SessionPrincipal } from '../api/types';
import type { JumpConversation } from '../api/manage';
import { Select } from '../components/controls';
import { tx } from '../i18n';
import { formatTime } from '../lib/format';
import { segments } from '../lib/highlight';
import { PersonName, useDisplayOf, useSpaceNames } from '../lib/names';
import { plainSnippet } from '../lib/plaintext';
import { routes } from '../lib/routes';
import { guestSpaces, ResultList, subjectOf, useDebounced, usePaletteGroups } from '../palette/results';
import '../palette/palette.css';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Icon } from '../ui/Icon';
import { errorText, InlineError } from '../ui/InlineError';
import { PageHead } from '../ui/PageHead';
import { SectionHeader } from '../ui/SectionHeader';
import { Skeleton } from '../ui/Skeleton';
import { PHONE_QUERY, useMedia } from '../ui/useMedia';

const p = tx.manage.palette;
const t = tx.searchPage;
const FIELDS = ['title', 'headings', 'body', 'tags', 'path'];

/** One entry of the results: a document, or a conversation with every message of it that matched. */
export interface Entry {
  key: string;
  thread?: string;
  hits: SearchHit[];
  conversation?: JumpConversation;
}

/** Each document and each conversation once: the first page in its order, conversations found only by subject, later pages. */
export function entriesOf(pages: SearchHit[][], conversations: JumpConversation[]): Entry[] {
  const byThread = new Map(conversations.map((c) => [c.thread_id, c]));
  const out = new Map<string, Entry>();
  const add = (e: Entry) => {
    const same = out.get(e.key);
    if (same) same.hits.push(...e.hits);
    else out.set(e.key, e);
  };
  const conv = (thread: string, hits: SearchHit[]): Entry => ({ key: `conv:${thread}`, thread, hits, conversation: byThread.get(thread) });
  const page = (hits: SearchHit[]) => {
    for (const h of hits) {
      const thread = h.thread_id ?? (byThread.has(h.doc.id) ? h.doc.id : undefined);
      add(thread === undefined ? { key: `doc:${h.doc.id}`, hits: [h] } : conv(thread, [h]));
    }
  };
  page(pages[0] ?? []);
  for (const c of conversations) add(conv(c.thread_id, []));
  pages.slice(1).forEach(page);
  return [...out.values()];
}

export function SearchPage({ principal }: { principal: SessionPrincipal }) {
  const id = useId();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const phone = useMedia(PHONE_QUERY);
  const query = (params.get('q') ?? '').trim().slice(0, 256);
  const space = params.get('space') ?? '';
  const [draft, setDraft] = useState(query);
  useEffect(() => setDraft(query), [query]);
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const typed = useDebounced(draft.trim(), 150);
  const jumped = usePaletteGroups(typed, principal);

  const q = useInfiniteQuery({
    queryKey: ['search', query, space],
    queryFn: ({ pageParam }) => api.search({ query, ...(space ? { spaces: [space] } : {}), ...(pageParam ? { cursor: pageParam } : {}), limit: 20 }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor,
    enabled: query !== '',
  });
  const guest = guestSpaces(spaces.data?.spaces);
  const spaceName = useSpaceNames();
  // While the text differs from the submitted query the list follows the typing; then the results hold each find once.
  const submitted = query !== '' && draft.trim() === query;
  const groups = submitted ? jumped.groups.filter((g) => g.id === 'who' || g.id === 'actions') : jumped.groups;
  const conversations = (jumped.found?.conversations ?? []).filter((c) => !guest.has(c.space) && (!space || c.space === space));
  const entries = entriesOf((q.data?.pages ?? []).map((pg) => pg.results.filter((h) => !guest.has(h.doc.space))), conversations);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    navigate(routes.search(draft.trim(), space || undefined));
  };

  return (
    <div className="lpage search-page">
      <PageHead title={t.title} lede={phone ? undefined : tx.manage.search.lede} />
      <form role="search" onSubmit={submit} className="search-form">
        <label className="field" htmlFor="search-q">
          <span className="sr-only">{t.query}</span>
          <input
            id="search-q"
            type="search"
            value={draft}
            maxLength={256}
            autoFocus={phone}
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t.placeholder}
            aria-controls={groups.length > 0 ? `${id}-list` : undefined}
          />
        </label>
        <label htmlFor="search-space" className="sr-only">
          {tx.common.space}
        </label>
        <Select id="search-space" value={space} onChange={(e) => navigate(routes.search(draft.trim() || query, e.target.value || undefined))}>
          <option value="">{t.allSpaces}</option>
          {spaces.data?.spaces
            .filter((s) => (!s.archived || s.slug === space) && !guest.has(s.slug))
            .map((s) => (
              <option key={s.slug} value={s.slug}>
                {spaceName(s.slug)}
              </option>
            ))}
        </Select>
        <Button type="submit" variant="primary">
          {tx.common.find}
        </Button>
      </form>
      {groups.length > 0 && (
        <Card>
          <ResultList id={`${id}-list`} groups={groups} query={typed} active={-1} />
        </Card>
      )}
      {!submitted && typed !== '' && !jumped.pending && !jumped.failed && groups.every((g) => g.id === 'actions') && <p className="text-text-3">{p.nothing(typed)}</p>}
      {(submitted || query === '') && (
        <section aria-label={tx.manage.search.textTitle}>
          <SectionHeader label={tx.manage.search.textTitle} />
          {query === '' ? (
            <p className="text-text-3">{t.enterQuery}</p>
          ) : q.isPending ? (
            <Skeleton rows={3} label={t.searching} />
          ) : q.isError ? (
            <InlineError message={errorText(q.error)} onRetry={() => void q.refetch()} />
          ) : (
            <Results entries={entries} />
          )}
          {q.hasNextPage && (
            <Button className="mt-s3" busy={q.isFetchingNextPage} busyLabel={tx.common.loading} onClick={() => void q.fetchNextPage()}>
              {t.more}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}

function Results({ entries }: { entries: Entry[] }) {
  if (entries.length === 0) return <p className="text-text-3">{t.nothing}</p>;
  return (
    <Card as="ol" flush aria-label={t.results} className="hits">
      {entries.map((e) => (
        <EntryRow key={e.key} e={e} />
      ))}
    </Card>
  );
}

/** Title · place · the best match's text · where it matched, who wrote it and when. */
function EntryRow({ e }: { e: Entry }) {
  const display = useDisplayOf();
  const spaceName = useSpaceNames();
  const h = e.hits[0];
  const c = e.conversation;
  const space = h?.doc.space ?? c?.space ?? '';
  const folder = h && e.thread === undefined ? h.doc.path.split('/').slice(0, -1).join(' / ') : '';
  const place = [c && p.between(display(c.participants[0]), display(c.participants[1])), spaceName(space), folder].filter(Boolean).join(' · ');
  const labels = e.thread === undefined ? t.fields : t.mailFields;
  const matched = new Set([...e.hits.flatMap((x) => x.matched_in), ...(c ? ['title'] : [])]);
  const fields = [...new Set(FIELDS.flatMap((f) => (matched.has(f) && labels[f] ? [labels[f]] : [])))];
  const partial = h !== undefined && e.hits.every((x) => x.match === 'partial');
  const title = c?.title ?? (e.thread === undefined ? h!.doc.title || h!.doc.path : subjectOf(h!.doc.title));
  const snippet = plainSnippet(h?.snippet.text ?? '', h?.snippet.highlights, title);
  return (
    <li className="hit">
      <Icon name={e.thread === undefined ? 'doc' : 'mail'} />
      <div className="b">
        <Link to={e.thread === undefined ? routes.doc(space, h!.doc.path) : routes.thread(e.thread)} className="ti">
          {title}
        </Link>
        <div className="pth t1" title={h && e.thread === undefined ? `${space}/${h.doc.path}` : space}>
          {place}
        </div>
        {snippet.text && (
          <p className="sn">
            {segments(snippet.text, snippet.highlights).map((s, i) => (s.mark ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}
          </p>
        )}
        <div className="mt">
          {partial && <span className="warn-t">{t.partial(h.missing_words ?? [])}</span>}
          {fields.length > 0 && <span>{t.foundIn(fields)}</span>}
          {e.hits.length > 1 && <span>{t.messagesFound(e.hits.length)}</span>}
          {h && <PersonName handle={h.doc.author.name} display={display(h.doc.author.name)} />}
          {h && <span>{formatTime(h.doc.updated_at)}</span>}
        </div>
      </div>
    </li>
  );
}
