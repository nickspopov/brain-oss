// All activity (spec §2.1 /activity, §4 DigestDay/DigestEvent, §6.5 sentences, §7): what happened in everything the
// viewer can read, by day, routine folded, from `digest` (or the 1.20 ops grouped the same way). Replaces the v0.4.1
// feed (/feed redirects here; `attention=1` is `kind=flagged`).
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../../api/client';
import { DAY_MS, fetchLevel, loadEvents, loadPeople, type DigestDayOut } from '../../api/people';
import type { SessionPrincipal } from '../../api/types';
import { tx } from '../../i18n';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Field } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { InlineError } from '../../ui/InlineError';
import { PageHead } from '../../ui/PageHead';
import { Pill, Pills } from '../../ui/Pill';
import { Select } from '../../ui/Select';
import { Skeleton } from '../../ui/Skeleton';
import { EventDays, mergeDays, useSpaceNames, whoFrom } from '../people/shared';
import { activityFilterFromParams, activityParams, ACTIVITY_KINDS, digestKinds, shouldAutoLoad, untilOf, visibleEvents, type ActivityFilter, type ActivityKind } from './filter';
import './activity.css';

const t = tx.people.activity;
/** One page = one window of days (digest allows ≤ 31). */
const WINDOW = 7 * DAY_MS;
const MAX_WINDOWS = 52;
/** With kind=flagged: matches to show per "Show earlier" click, and windows read in a row without a click. */
const WANT_STEP = 20;
const BUDGET = 10;

export function ActivityPage({ principal }: { principal: SessionPrincipal }) {
  const [params, setParams] = useSearchParams();
  const filter = useMemo(() => activityFilterFromParams(params), [params]);
  const apply = (f: ActivityFilter) => setParams(activityParams(f), { replace: true });
  return (
    <div className="page activity-page">
      <PageHead title={t.title} lede={t.lede} />
      <ActivityFilters key={params.toString()} filter={filter} onApply={apply} />
      <ActivityList key={`${filter.space ?? ''}|${filter.author ?? ''}|${filter.kind ?? ''}|${filter.before ?? ''}`} filter={filter} principal={principal} />
    </div>
  );
}

function ActivityFilters({ filter, onApply }: { filter: ActivityFilter; onApply: (f: ActivityFilter) => void }) {
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  // Kept locally too: address changes go through router navigation, and a field bound only to the address would
  // briefly show the previous value.
  const [local, setLocal] = useState(filter);
  const [author, setAuthor] = useState(filter.author ?? '');
  const change = (patch: Partial<ActivityFilter>) => {
    const next = { ...local, ...patch };
    for (const k of Object.keys(next) as (keyof ActivityFilter)[]) if (next[k] === undefined) delete next[k];
    setLocal(next);
    onApply(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    change({ author: author.trim() || undefined });
  };
  return (
    <form className="act-filters" aria-label={t.filters} onSubmit={submit}>
      <Pills label={t.filters}>
        <Pill on={!local.kind} onClick={() => change({ kind: undefined })}>
          {t.kinds.all}
        </Pill>
        {ACTIVITY_KINDS.map((k: ActivityKind) => (
          <Pill key={k} on={local.kind === k} onClick={() => change({ kind: k })}>
            {t.kinds[k]}
          </Pill>
        ))}
      </Pills>
      <div className="act-row">
        <label className="act-space">
          <span className="sr-only">{t.space}</span>
          <Select aria-label={t.space} value={local.space ?? ''} onChange={(e) => change({ space: e.target.value || undefined })}>
            <option value="">{t.anySpace}</option>
            {spaces.data?.spaces
              .filter((s) => !s.archived || s.slug === local.space)
              .map((s) => (
                <option key={s.slug} value={s.slug}>
                  {s.name}
                </option>
              ))}
          </Select>
        </label>
        <Field icon="people" label={t.who} placeholder={t.whoPlaceholder} value={author} onChange={(e) => setAuthor(e.target.value)} maxLength={64} autoCapitalize="off" autoCorrect="off" spellCheck={false} wrapClassName="act-who" />
        <Button type="submit">{t.show}</Button>
        {(filter.space || filter.author || filter.kind || filter.before) && (
          <Button variant="quiet" onClick={() => onApply({})}>
            {t.reset}
          </Button>
        )}
      </div>
    </form>
  );
}

function ActivityList({ filter, principal }: { filter: ActivityFilter; principal: SessionPrincipal }) {
  const me = principal.name;
  const spaceName = useSpaceNames();
  const level = useQuery({ queryKey: ['people', 'level'], queryFn: fetchLevel, staleTime: 5 * 60_000 });
  const peopleQ = useQuery({ queryKey: ['people', 'list', me, principal.admin], queryFn: () => loadPeople(me, principal.admin) });
  const who = whoFrom(peopleQ.data, me);
  // The newest window ends now (or at `before`), fixed for this list: the list remounts when the filter changes.
  const [start] = useState(() => untilOf(filter.before));
  const q = useInfiniteQuery({
    queryKey: ['activity', filter.space ?? null, filter.author ?? null, filter.kind ?? null, start, !!level.data?.v22],
    enabled: level.isSuccess,
    initialPageParam: { until: start, cursor: undefined as string | undefined },
    queryFn: ({ pageParam }) =>
      loadEvents(level.data!, {
        since: pageParam.until - WINDOW,
        until: pageParam.until,
        limit: 100,
        ...(filter.author ? { author: filter.author } : {}),
        ...(filter.space ? { space: filter.space } : {}),
        ...(digestKinds(filter) ? { kinds: digestKinds(filter) } : {}),
        ...(pageParam.cursor ? { cursor: pageParam.cursor } : {}),
      }).then((out) => ({ ...out, until: pageParam.until })),
    getNextPageParam: (last, pages) => (last.next_cursor ? { until: last.until, cursor: last.next_cursor } : pages.length < MAX_WINDOWS ? { until: last.until - WINDOW, cursor: undefined } : undefined),
  });
  const all = useMemo(() => mergeDays((q.data?.pages ?? []).map((p) => p.days)), [q.data]);
  const days: DigestDayOut[] = useMemo(() => all.map((d) => ({ date: d.date, events: visibleEvents(d.events, filter) })).filter((d) => d.events.length > 0), [all, filter]);
  const looked = all.reduce((n, d) => n + d.events.length, 0);
  const shown = days.reduce((n, d) => n + d.events.length, 0);
  const flagged = filter.kind === 'flagged';
  const [want, setWant] = useState(WANT_STEP);
  const pagesAtRound = useRef(0);
  const pages = q.data?.pages.length ?? 0;
  const { hasNextPage, isFetching, fetchNextPage } = q;

  // With kind=flagged a window may hold no flagged event: read on by itself, within the budget of windows per click.
  useEffect(() => {
    if (shouldAutoLoad({ attention: flagged, shown, want, hasNext: hasNextPage, fetching: isFetching, pagesThisRound: pages - pagesAtRound.current, budget: BUDGET })) void fetchNextPage();
  }, [flagged, shown, want, hasNextPage, isFetching, pages, fetchNextPage]);
  const more = () => {
    pagesAtRound.current = pages;
    if (flagged) setWant(shown + WANT_STEP);
    else void fetchNextPage();
  };

  if (level.isPending || q.isPending) return <Skeleton rows={6} label={t.loading} />;
  if (q.isError) return <InlineError message={t.failed} onRetry={() => void q.refetch()} retryLabel={tx.ui.retry} />;
  return (
    <section aria-label={t.days} className="act-days">
      {flagged && <p className="act-hint">{t.flaggedHint(looked)}</p>}
      {days.length === 0 && !isFetching && <p className="act-empty">{flagged ? t.emptyFlagged : t.empty}</p>}
      {days.length > 0 && (
        <Card className="act-card">
          <EventDays days={days} actor spaceName={spaceName} who={who} />
        </Card>
      )}
      {isFetching && !q.isPending && <Skeleton rows={2} label={t.loading} />}
      {hasNextPage && !isFetching && (
        <div className="act-more">
          <Button onClick={more}>
            {t.showEarlier}
            <Icon name="down" size="sm" />
          </Button>
        </div>
      )}
    </section>
  );
}
