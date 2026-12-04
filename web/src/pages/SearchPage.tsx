// Search (spec §2.1 `/search?q=&space=`, §8: the phone's Search tab): the palette's list as a page — documents,
// conversations, people, spaces and actions by name as you type (`jump`), then the document text (`search`, with match
// highlighting from offsets; no HTML is built) for the submitted query, in all spaces or one.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '../api/client';
import type { SearchHit, SessionPrincipal } from '../api/types';
import { Select } from '../components/controls';
import { tx } from '../i18n';
import { formatTime } from '../lib/format';
import { segments } from '../lib/highlight';
import { routes } from '../lib/routes';
import { guestSpaces, ResultList, useDebounced, usePaletteGroups } from '../palette/results';
import '../palette/palette.css';
import { AuthorLine } from '../ui/AuthorLine';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { errorText, InlineError } from '../ui/InlineError';
import { PageHead } from '../ui/PageHead';
import { SectionHeader } from '../ui/SectionHeader';
import { Skeleton } from '../ui/Skeleton';
import { PHONE_QUERY, useMedia } from '../ui/useMedia';

const p = tx.manage.palette;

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

  const submit = (e: FormEvent) => {
    e.preventDefault();
    navigate(routes.search(draft.trim(), space || undefined));
  };

  return (
    <div className="lpage search-page">
      <PageHead title={tx.searchPage.title} lede={phone ? undefined : tx.manage.search.lede} />
      <form role="search" onSubmit={submit} className="flex flex-wrap items-center gap-2">
        <label className="field min-w-0 flex-1" htmlFor="search-q">
          <span className="sr-only">{tx.searchPage.query}</span>
          <input
            id="search-q"
            type="search"
            value={draft}
            maxLength={256}
            autoFocus={phone}
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
            placeholder={tx.searchPage.placeholder}
            aria-controls={jumped.groups.length > 0 ? `${id}-list` : undefined}
          />
        </label>
        <label htmlFor="search-space" className="sr-only">
          {tx.common.space}
        </label>
        <Select id="search-space" value={space} onChange={(e) => navigate(routes.search(draft.trim() || query, e.target.value || undefined))}>
          <option value="">{tx.searchPage.allSpaces}</option>
          {spaces.data?.spaces
            .filter((s) => (!s.archived || s.slug === space) && !guest.has(s.slug))
            .map((s) => (
              <option key={s.slug} value={s.slug}>
                {s.name}
              </option>
            ))}
        </Select>
        <Button type="submit" variant="primary">
          {tx.common.find}
        </Button>
      </form>
      {jumped.groups.length > 0 && (
        <Card>
          <ResultList id={`${id}-list`} groups={jumped.groups} query={typed} active={-1} />
        </Card>
      )}
      {typed !== '' && !jumped.pending && !jumped.failed && jumped.groups.every((g) => g.id === 'actions') && <p className="text-text-3">{p.nothing(typed)}</p>}
      <section aria-label={tx.manage.search.textTitle}>
        <SectionHeader label={tx.manage.search.textTitle} />
        {query === '' ? (
          <p className="text-text-3">{tx.searchPage.enterQuery}</p>
        ) : q.isPending ? (
          <Skeleton rows={3} label={tx.searchPage.searching} />
        ) : q.isError ? (
          <InlineError message={errorText(q.error)} onRetry={() => void q.refetch()} />
        ) : (
          <Results hits={q.data.pages.flatMap((pg) => pg.results).filter((h) => !guest.has(h.doc.space))} />
        )}
        {q.hasNextPage && (
          <Button className="mt-s3" busy={q.isFetchingNextPage} busyLabel={tx.common.loading} onClick={() => void q.fetchNextPage()}>
            {tx.searchPage.more}
          </Button>
        )}
      </section>
    </div>
  );
}

export function Results({ hits }: { hits: SearchHit[] }) {
  if (hits.length === 0) return <p className="text-text-3">{tx.searchPage.nothing}</p>;
  return (
    <Card as="ol" flush aria-label={tx.searchPage.results} className="hits">
      {hits.map((h) => (
        <li key={h.doc.id} className="hit">
          <Link to={routes.doc(h.doc.space, h.doc.path)} className="ti">
            {h.doc.title || h.doc.path}
          </Link>
          <div className="pth t1" title={`${h.doc.space}/${h.doc.path}`}>
            {h.doc.space}/{h.doc.path}
          </div>
          {h.snippet.text && (
            <p className="sn">
              {segments(h.snippet.text, h.snippet.highlights).map((s, i) => (s.mark ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}
            </p>
          )}
          <div className="mt">
            <AuthorLine author={h.doc.author} />
            <span>{formatTime(h.doc.updated_at)}</span>
          </div>
        </li>
      ))}
    </Card>
  );
}
