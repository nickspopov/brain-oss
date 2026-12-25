// All activity (spec §2.1 /activity, §4 DigestDay/DigestEvent, §6.5 sentences, §7): what happened in everything the
// viewer can read, by day, routine folded, from `digest` (or the 1.20 ops grouped the same way). Replaces the v0.4.1
// feed (/feed redirects here; `attention=1` is `kind=flagged`).
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../../api/client';
import { DAY_MS, fetchLevel, loadEventsPage, loadPeople, type DigestDayOut, type EventsPage } from '../../api/people';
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
import { displayOf } from '../../lib/names';
import { activityFilterFromParams, activityInput, activityParams, authorOf, ACTIVITY_KINDS, digestKinds, shouldAutoLoad, untilOf, visibleEvents, type ActivityFilter, type ActivityKind } from './filter';
import './activity.css';

const t = tx.people.activity;
/** With digest one page = one window of days (digest allows ≤ 31); without it one `activity` page of 100. */
const WINDOW = 7 * DAY_MS;
const MAX_PAGES = 60;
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
      <ActivityFilters key={params.toString()} filter={filter} principal={principal} onApply={apply} />
      <ActivityList key={`${filter.space ?? ''}|${filter.author ?? ''}|${filter.kind ?? ''}|${filter.before ?? ''}`} filter={filter} principal={principal} />
    </div>
  );
}

function ActivityFilters({ filter, principal, onApply }: { filter: ActivityFilter; principal: SessionPrincipal; onApply: (f: ActivityFilter) => void }) {
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const spaceName = useSpaceNames();
  const people = useQuery({ queryKey: ['people', 'list', principal.name, principal.admin], queryFn: () => loadPeople(principal.name, principal.admin) }).data;
  // Kept locally too: address changes go through router navigation, and a field bound only to the address would
  // briefly show the previous value.
  const [local, setLocal] = useState(filter);
  const [typed, setTyped] = useState<string | null>(null);
  const author = typed ?? (filter.author ? displayOf(people)(filter.author) : '');
  const change = (patch: Partial<ActivityFilter>) => {
    const next = { ...local, ...patch };
    for (const k of Object.keys(next) as (keyof ActivityFilter)[]) if (next[k] === undefined) delete next[k];
    setLocal(next);
    onApply(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    change({ author: authorOf(author, people) });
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
                  {spaceName(s.slug)}
                </option>
              ))}
          </Select>
        </label>
        <Field icon="people" label={t.who} placeholder={t.whoPlaceholder} value={author} title={filter.author} onChange={(e) => setTyped(e.target.value)} maxLength={64} autoCapitalize="off" autoCorrect="off" spellCheck={false} wrapClassName="act-who" />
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
    initialPageParam: { until: start } as EventsPage,
    queryFn: ({ pageParam }) =>
      loadEventsPage(level.data!, {
        window: WINDOW,
        page: pageParam,
        ...(filter.author ? { author: filter.author } : {}),
        ...(filter.space ? { space: filter.space } : {}),
        ...(digestKinds(filter) ? { kinds: digestKinds(filter) } : {}),
        activity: (before) => api.activity(activityInput(filter, before, 100)),
      }),
    getNextPageParam: (last, pages) => (pages.length < MAX_PAGES ? last.next : undefined),
  });
  const all = useMemo(() => mergeDays((q.data?.pages ?? []).map((p) => p.days)), [q.data]);
  const days: DigestDayOut[] = useMemo(() => all.map((d) => ({ date: d.date, events: visibleEvents(d.events, filter) })).filter((d) => d.events.length > 0), [all, filter]);
  const looked = (q.data?.pages ?? []).reduce((n, p) => n + p.looked, 0);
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
          <EventDays days={days} actor spaceName={spaceName} who={who} openRoutine={days.every((d) => d.events.every((e) => e.routine))} />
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
