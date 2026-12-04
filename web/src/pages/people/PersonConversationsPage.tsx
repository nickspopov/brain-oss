// All conversations of one principal (spec §2.1 /people/:name/conversations): `conversations({participant})` with
// the state filter and a subject filter, newest first, paged by the server's cursor.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { fetchLevel, loadConversations, loadPeople } from '../../api/people';
import type { SessionPrincipal } from '../../api/types';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Field } from '../../ui/Field';
import { InlineError } from '../../ui/InlineError';
import { PageHead } from '../../ui/PageHead';
import { Pill, Pills } from '../../ui/Pill';
import { Skeleton } from '../../ui/Skeleton';
import { useTopBar } from '../../ui/TopBar';
import { ConvRow, useSpaceNames, whoFrom } from './shared';
import './people.css';

const t = tx.people.person;
type State = 'all' | 'open' | 'closed';

export function PersonConversationsPage({ principal }: { principal: SessionPrincipal }) {
  const { name = '' } = useParams();
  const me = principal.name;
  const [params, setParams] = useSearchParams();
  const state = (['open', 'closed'].includes(params.get('state') ?? '') ? params.get('state') : 'all') as State;
  const [match, setMatch] = useState('');
  const spaceName = useSpaceNames();
  const level = useQuery({ queryKey: ['people', 'level'], queryFn: fetchLevel, staleTime: 5 * 60_000 });
  const peopleQ = useQuery({ queryKey: ['people', 'list', me, principal.admin], queryFn: () => loadPeople(me, principal.admin) });
  const who = whoFrom(peopleQ.data, me);
  const display = who(name).display;
  useTopBar({ crumbs: [{ label: tx.shell.people, to: routes.people() }, { label: display, to: routes.person(name) }, { label: tx.shell.conversations }], title: t.conversationsOf(display) }, [name, display]);

  const q = useInfiniteQuery({
    queryKey: ['people', 'conversations-all', name, state, match.trim(), !!level.data?.conversations],
    enabled: level.isSuccess,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => loadConversations(level.data!, { participant: name, state, ...(match.trim() ? { match: match.trim() } : {}), limit: 20, ...(pageParam ? { cursor: pageParam } : {}) }, me),
    getNextPageParam: (last) => last.next_cursor,
  });
  const threads = q.data?.pages.flatMap((p) => p.threads) ?? [];
  const setState = (s: State) => {
    const p = new URLSearchParams(params);
    if (s === 'all') p.delete('state');
    else p.set('state', s);
    setParams(p, { replace: true });
  };
  return (
    <div className="page person-page">
      <PageHead title={t.conversationsOf(display)} lede={t.conversationsLede(display)} />
      <div className="people-filters">
        <Field icon="search" label={t.filterSubjects} placeholder={t.filterSubjects} value={match} onChange={(e) => setMatch(e.target.value)} wrapClassName="people-find" type="search" />
        <Pills label={t.convFilters}>
          <Pill on={state === 'all'} onClick={() => setState('all')}>
            {t.kinds.all}
          </Pill>
          <Pill on={state === 'open'} onClick={() => setState('open')}>
            {t.openState}
          </Pill>
          <Pill on={state === 'closed'} onClick={() => setState('closed')}>
            {t.closed}
          </Pill>
        </Pills>
      </div>
      <div style={{ marginTop: 'var(--s5)' }}>
        {(q.isPending || level.isPending) && <Skeleton rows={5} label={t.loadingConversations} />}
        {q.isError && <InlineError message={t.convFailed} onRetry={() => void q.refetch()} retryLabel={tx.ui.retry} />}
        {q.data && threads.length === 0 && <p className="people-empty">{state === 'all' && !match.trim() ? t.noConversations(display) : t.noConversationsFiltered}</p>}
        {threads.length > 0 && (
          <Card as="ul" flush aria-label={t.conversations}>
            {threads.map((th) => (
              <ConvRow key={th.thread_id} th={th} who={who} me={me} subject={name} spaceName={spaceName} />
            ))}
          </Card>
        )}
        {q.hasNextPage && (
          <div style={{ marginTop: 'var(--s3)' }}>
            <Button busy={q.isFetchingNextPage} busyLabel={tx.ui.loading} onClick={() => void q.fetchNextPage()}>
              {t.moreConversations}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
