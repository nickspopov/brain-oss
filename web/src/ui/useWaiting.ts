import { useInfiniteQuery, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api } from '../api/client';
import { fetchLevel, loadToday } from '../api/today';

export interface Waiting {
  /** Messages to the viewer not acted on yet. */
  messages: number;
  /** Open proposals waiting for the viewer. */
  proposals: number;
  /** The old unsorted notes (one row on Today, `today.counts.unsorted`); 0 on the 1.20 ops. */
  unsorted: number;
  /** proposal_list had a further page: the count is a lower bound ("50+"; 1.20 ops only). */
  more: boolean;
  total: number;
}

/** The server's level (`whoami.contract_version`), asked once: today/recents at ≥ 1.21, digest/conversations at ≥ 1.22. */
export function useTodayLevel() {
  return useQuery({ queryKey: ['today', 'level'], queryFn: fetchLevel, staleTime: Infinity });
}

export const todayListKey = (me: string) => ['today', 'list', me] as const;

/** Visit marks asked for and not sent yet, per query client and person (Today asks for one per mount, §6.5). */
const pendingMarks = new WeakMap<QueryClient, Set<string>>();
function marks(qc: QueryClient): Set<string> {
  let s = pendingMarks.get(qc);
  if (!s) pendingMarks.set(qc, (s = new Set()));
  return s;
}

/**
 * Today's waiting list (`today`, or the fallback over the 1.20 ops): ONE query, read by Today's list and header and by
 * the Today count of the sidebar and the tab bar, so the two numbers come from the same answer and cannot differ.
 * `markVisit` (Today itself): the first load after the screen opened sends `mark_visit`; refreshes do not move the
 * visit, whichever observer starts them. `refetchInterval` only for Today (the shell's count does not poll).
 */
export function useTodayList(me: string, opts: { markVisit?: boolean; enabled?: boolean; refetchInterval?: number } = {}) {
  const qc = useQueryClient();
  const level = useTodayLevel();
  const asked = useRef(false);
  if (opts.markVisit && !asked.current) {
    asked.current = true;
    marks(qc).add(me);
  }
  const list = useInfiniteQuery({
    queryKey: todayListKey(me),
    enabled: level.isSuccess && opts.enabled !== false,
    queryFn: ({ pageParam }) => {
      const markVisit = !pageParam && marks(qc).delete(me);
      return loadToday({ level: level.data!, me, markVisit, ...(pageParam ? { cursor: pageParam } : {}) });
    },
    initialPageParam: '',
    getNextPageParam: (last) => last.next_cursor,
    // The shell and Today mount together: the second observer reuses the first answer instead of loading again.
    staleTime: 5_000,
    ...(opts.refetchInterval ? { refetchInterval: opts.refetchInterval } : {}),
  });
  // Today opened over an answer the shell loaded (still fresh, or still under way) without the mark: load again, with it.
  const { refetch, isFetching } = list;
  const enabled = level.isSuccess && opts.enabled !== false;
  useEffect(() => {
    if (opts.markVisit && enabled && marks(qc).has(me)) void refetch();
  }, [opts.markVisit, enabled, isFetching, refetch, qc, me]);
  return { level, list };
}

/** Old ops whose invalidation means the waiting list changed (the Inbox, a proposal decided elsewhere). */
const WAITING_SOURCES = new Set(['handoff', 'proposals', 'proposal']);

/**
 * The "waiting for you" count of the Today item (sidebar, tab bar). With `today` (contract ≥ 1.21) it is
 * `today.counts` of the very query Today's header shows (`useTodayList`), so both say the same number. Older
 * servers keep the count from the 1.20 ops (`handoff_inbox` + `proposal_list`, the v0.4.1 query keys, so the screens'
 * invalidations refresh it).
 */
export function useWaiting(me: string): Waiting {
  const qc = useQueryClient();
  const level = useTodayLevel();
  const viaToday = level.isSuccess && level.data.today;
  const legacy = level.isSuccess && !level.data.today;
  const { list } = useTodayList(me, { enabled: viaToday });
  const inbox = useQuery({ queryKey: ['handoff', 'in', false], queryFn: () => api.handoffInbox({ box: 'in' }), enabled: legacy });
  const props = useQuery({ queryKey: ['proposals', 'open', null, false, 'count'], queryFn: () => api.proposalList({ status: 'open', limit: 50 }), enabled: legacy });

  // Screens outside Today invalidate the old keys after an act (Inbox: ['handoff']); the waiting list follows them.
  useEffect(() => {
    if (!viaToday) return;
    let queued = false;
    return qc.getQueryCache().subscribe((e) => {
      if (e.type !== 'updated' || e.action.type !== 'invalidate' || !WAITING_SOURCES.has(String(e.query.queryKey[0])) || queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        void qc.invalidateQueries({ queryKey: todayListKey(me) }, { cancelRefetch: false });
      });
    });
  }, [qc, me, viaToday]);

  if (viaToday) {
    const c = list.data?.pages[0]?.counts;
    return { messages: c?.messages ?? 0, proposals: c?.proposals ?? 0, unsorted: c?.unsorted ?? 0, more: false, total: c?.total ?? 0 };
  }
  const messages = (inbox.data?.counts.new ?? 0) + (inbox.data?.counts.updated ?? 0);
  const proposals = props.data?.proposals.length ?? 0;
  return { messages, proposals, unsorted: 0, more: !!props.data?.next_cursor, total: messages + proposals };
}
