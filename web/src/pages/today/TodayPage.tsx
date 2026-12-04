// Today (spec §6, §7, §8; mocks today, today-dark, today-quiet, today-reply): what waits for you, ranked by the
// server, with acts in place; "Since your last visit" in sentences; the rail (Changed documents, Agent activity); the
// quiet state when nothing waits and the first-run card when there is nothing at all. `?only=proposals` (the old
// /proposals) shows only the proposals waiting for you.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo, useRef, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../../api/client';
import type { SessionPrincipal } from '../../api/types';
import {
  browserTz,
  changedDocs,
  continueReading,
  conversations,
  DAY_MS,
  digest,
  eventsFromActivity,
  fetchLevel,
  isUnknownOp,
  loadToday,
  openBetween,
  recentActivity,
  recents,
  type DigestEvent,
  type DigestOut,
} from '../../api/today';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { InlineError } from '../../ui/InlineError';
import { PageHead } from '../../ui/PageHead';
import { SectionHeader } from '../../ui/SectionHeader';
import { Skeleton } from '../../ui/Skeleton';
import { useTopBar } from '../../ui/TopBar';
import { FirstRun, ContinueReading, Handled, OpenBetween } from './Quiet';
import { AgentActivity, ChangedDocuments } from './Rail';
import { notableOf, SinceDays } from './Since';
import { WaitingList } from './WaitingList';
import { changedBy, dayPart, eyebrowDate, firstName, lede, quietLede, sincePhrase, visitLabel } from './words';
import './today.css';

const t = tx.today;

/** A new-op query: null when the server does not know the op (then the fallback applies). */
async function orNull<T>(p: () => Promise<T>): Promise<T | null> {
  try {
    return await p();
  } catch (err) {
    if (isUnknownOp(err)) return null;
    throw err;
  }
}

export function TodayPage({ principal }: { principal: SessionPrincipal }) {
  const me = principal.name;
  const [params] = useSearchParams();
  const only = params.get('only') === 'proposals';
  const onlySpace = params.get('space');

  const level = useQuery({ queryKey: ['today', 'level'], queryFn: fetchLevel, staleTime: Infinity });
  // mark_visit only on the first load of the screen (§6.5); refreshes do not move the visit.
  const marked = useRef(false);
  const list = useInfiniteQuery({
    queryKey: ['today', 'list', me],
    enabled: level.isSuccess,
    queryFn: ({ pageParam }) => {
      const markVisit = !marked.current && !pageParam;
      marked.current = true;
      return loadToday({ level: level.data!, me, markVisit, ...(pageParam ? { cursor: pageParam } : {}) });
    },
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor,
    refetchInterval: 60_000,
  });
  const first = list.data?.pages[0];
  const now = first?.now ?? Date.now();
  const items = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const waitingIds = useMemo(() => new Set(items.flatMap((i) => [i.id, ...(i.proposal?.doc_id ? [i.proposal.doc_id] : [])])), [items]);
  const quiet = first !== undefined && first.counts.total === 0 && !only;

  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const names = useMemo(() => new Map((spaces.data?.spaces ?? []).map((s) => [s.slug, s.name])), [spaces.data]);
  const spaceName = (slug: string) => names.get(slug) ?? slug;

  // Events: digest (1.22) or the existing activity, grouped here. The rail's Changed documents always use activity.
  const sinceT = Math.max(first?.visit.prev_visit_at ?? 0, now - 7 * DAY_MS);
  const digestOn = !!level.data?.digest;
  const activity = useQuery({ queryKey: ['activity', 'today', me], queryFn: () => recentActivity(14), enabled: !!first });
  const sinceQ = useQuery({
    queryKey: ['today', 'since', sinceT],
    queryFn: () => orNull(() => digest({ since: sinceT, tz: browserTz(), limit: 50 })),
    enabled: !!first && digestOn,
  });
  const agentsQ = useQuery({
    queryKey: ['today', 'agents'],
    queryFn: () => orNull(() => digest({ per_actor: 1, notable_only: true, since: now - 7 * DAY_MS, tz: browserTz(), limit: 50 })),
    enabled: !!first && digestOn,
  });
  const useDigest = digestOn && sinceQ.data !== null;
  const since: DigestOut | undefined = useDigest ? (sinceQ.data ?? undefined) : activity.data ? eventsFromActivity(activity.data, sinceT, waitingIds) : undefined;
  const sinceError = useDigest ? sinceQ.isError : activity.isError;
  const agents: DigestEvent[] | undefined = useMemo(() => {
    if (digestOn && agentsQ.data) return agentsQ.data.days.flatMap((d) => d.events);
    if (!activity.data) return undefined;
    const seen = new Set<string>();
    return eventsFromActivity(activity.data, now - 7 * DAY_MS)
      .days.flatMap((d) => d.events)
      .filter((e) => e.actor.kind === 'agent' && !e.routine)
      .sort((a, b) => b.last_at - a.last_at)
      .filter((e) => (seen.has(e.actor.name) ? false : (seen.add(e.actor.name), true)));
  }, [digestOn, agentsQ.data, activity.data, now]);
  const changed = activity.data ? changedDocs(activity.data, me, now) : undefined;

  const readsQ = useQuery({ queryKey: ['today', 'recents'], queryFn: () => orNull(() => recents({ limit: 8 })), enabled: quiet && !!level.data?.today });
  const betweenQ = useQuery({
    queryKey: ['today', 'between'],
    queryFn: () => orNull(() => conversations({ state: 'waiting', exclude_waiting_on_me: true, limit: 20 })),
    enabled: quiet && digestOn,
  });
  const reading = continueReading(readsQ.data ?? undefined);
  const between = openBetween(betweenQ.data ?? undefined, now);

  const prev = first?.visit.prev_visit_at ?? null;
  useTopBar(
    {
      crumbs: [{ label: t.title }],
      actions: prev !== null ? <span className="only-desk eyebrow">{t.lastVisit(visitLabel(prev))}</span> : undefined,
    },
    [prev],
  );

  const phrase = sincePhrase(prev, now);
  const notable = notableOf(since);
  const routineN = (since?.days ?? []).flatMap((d) => d.events).filter((e) => e.routine).length;
  const counts = changedBy(notable);
  const title = t.greet(t.greeting[dayPart(now)], firstName(me));

  // First run (§7): nothing waits and there is nothing to show in any block.
  const blocksLoaded = since !== undefined && agents !== undefined && changed !== undefined && (!level.data?.today || readsQ.data !== undefined) && (!digestOn || betweenQ.data !== undefined);
  const firstRun = quiet && blocksLoaded && notable.length === 0 && routineN === 0 && agents!.length === 0 && changed!.length === 0 && reading.length === 0 && between.length === 0;

  let ledeNode: ReactNode = undefined;
  if (first && !only && !firstRun) {
    if (quiet) {
      const q = quietLede(first, { notable: notable.length, routine: routineN }, counts);
      ledeNode = (
        <>
          {q.lead}
          <b>{q.bold}</b>
          {q.rest}
        </>
      );
    } else {
      const l = lede(first, since ? counts : undefined);
      ledeNode = (
        <>
          <b>{l.bold}</b>
          {l.rest}
          {l.desk && <span className="only-desk">{l.desk}</span>}
        </>
      );
    }
  }

  const shownItems = only ? items.filter((i) => i.kind === 'proposal' && (!onlySpace || i.space === onlySpace)) : items;
  const c = first?.counts;

  return (
    <div className="page today">
      <div className="cols">
        <div className="today-main">
          <PageHead eyebrow={eyebrowDate(now)} title={title} lede={ledeNode} />
          {(level.isPending || list.isPending) && !list.isError && <Skeleton rows={1} label={tx.common.loading} />}
          {firstRun ? (
            <div className="today-block">
              <FirstRun admin={principal.admin} />
            </div>
          ) : (
            <>
              <section aria-labelledby="today-waiting" className="today-block">
                <SectionHeader
                  id="today-waiting"
                  label={only ? t.waitingProposals : t.waiting}
                  count={only ? shownItems.length : (c?.total ?? 0)}
                  showZero={!!first}
                  more={
                    only ? (
                      { to: routes.today(), label: t.showEverything }
                    ) : c && c.total > 0 ? (
                      <span className="more dim only-desk">{t.breakdown(c.messages, c.proposals, c.unsorted > 0 ? 1 : 0)}</span>
                    ) : undefined
                  }
                />
                {list.isError ? (
                  <InlineError message={t.loadFailed} onRetry={() => void list.refetch()} retryLabel={tx.ui.retry} />
                ) : !first ? (
                  <Skeleton rows={3} label={t.waiting} />
                ) : quiet ? (
                  <Handled week={first.handled_week} now={now} />
                ) : shownItems.length === 0 ? (
                  <p className="today-empty">{t.noProposals}</p>
                ) : (
                  <WaitingList
                    items={shownItems}
                    now={now}
                    spaceName={spaceName}
                    hasMore={!!list.hasNextPage}
                    loadingMore={list.isFetchingNextPage}
                    onMore={() => void list.fetchNextPage()}
                    refresh={() => void list.refetch()}
                  />
                )}
              </section>
              {!only && first && (
                <section aria-labelledby="today-since" className="today-block">
                  <SectionHeader id="today-since" label={t.sinceHeading(phrase)} more={{ to: routes.activity(), label: t.allActivity }} />
                  {sinceError ? (
                    <InlineError message={t.sinceFailed} onRetry={() => void (useDigest ? sinceQ.refetch() : activity.refetch())} retryLabel={tx.ui.retry} />
                  ) : !since ? (
                    <Skeleton rows={2} label={t.sinceHeading(phrase)} />
                  ) : (
                    <SinceDays data={since} now={now} spaceName={spaceName} waitingIds={waitingIds} />
                  )}
                </section>
              )}
              {quiet && (
                <>
                  <ContinueReading items={reading} now={now} spaceName={spaceName} />
                  <OpenBetween threads={between} me={me} now={now} spaceName={spaceName} />
                </>
              )}
            </>
          )}
        </div>
        {!firstRun && !only && (
          <aside className="rail" aria-label={t.railLabel}>
            <ChangedDocuments block={{ data: changed, error: activity.isError, retry: () => void activity.refetch() }} now={now} spaceName={spaceName} />
            <AgentActivity block={{ data: agents, error: digestOn ? agentsQ.isError : activity.isError, retry: () => void (digestOn ? agentsQ.refetch() : activity.refetch()) }} now={now} spaceName={spaceName} />
          </aside>
        )}
      </div>
    </div>
  );
}
