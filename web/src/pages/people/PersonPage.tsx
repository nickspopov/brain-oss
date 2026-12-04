// The agent / person page (spec §2.1 /people/:name, §4 Hero · FactsStrip · DuoPanes, §7, §8, D6): a hero, three facts
// (Writes in · Home · Connection — the last two only for admins, §9.1), then TWO EQUAL BLOCKS, Conversations | Recent
// work; below 1100 px a Segmented switches them (`?tab=work` keeps Recent work across reload and back).
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import {
  DAY_MS,
  fetchLevel,
  loadConnection,
  loadConversations,
  loadEvents,
  loadEventsPage,
  loadHomeUnsorted,
  loadPeople,
  loadPerson,
  toMs,
  type DigestKind,
  type EventsPage,
  type Person,
} from '../../api/people';
import { api } from '../../api/client';
import type { SessionPrincipal } from '../../api/types';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { Avatar } from '../../ui/Avatar';
import { Button, ButtonLink } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { DuoPanes } from '../../ui/DuoPanes';
import { FactsStrip, type Fact } from '../../ui/FactsStrip';
import { Hero } from '../../ui/Hero';
import { Icon } from '../../ui/Icon';
import { InlineError, NotFound } from '../../ui/InlineError';
import { Pill, Pills } from '../../ui/Pill';
import { SectionHeader } from '../../ui/SectionHeader';
import { Skeleton } from '../../ui/Skeleton';
import { useTopBar } from '../../ui/TopBar';
import { MessageSheet } from './MessageSheet';
import { ago, avatarName, ConvRow, EventDays, mergeDays, shortDate, useSpaceNames, whoFrom } from './shared';
import './people.css';

const t = tx.people.person;
type Tab = 'conv' | 'work';
type WorkKind = 'all' | 'docs' | 'mail' | 'notes';
const WORK_KINDS: Record<WorkKind, DigestKind[] | undefined> = { all: undefined, docs: ['docs', 'proposals'], mail: ['mail'], notes: ['notes'] };
const WINDOW = 30 * DAY_MS;
const MAX_PAGES = 12;
const CONV_ROWS = 6;

export function PersonPage({ principal }: { principal: SessionPrincipal }) {
  const { name = '' } = useParams();
  const me = principal.name;
  const isAdmin = principal.admin;
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'work' ? 'work' : 'conv';
  const setTab = (next: Tab) => {
    const p = new URLSearchParams(params);
    if (next === 'work') p.set('tab', 'work');
    else p.delete('tab');
    setParams(p, { replace: true });
  };
  const [composing, setComposing] = useState(false);
  const [convShow, setConvShow] = useState<'all' | 'waiting'>('all');
  const [kind, setKind] = useState<WorkKind>('all');
  const spaceName = useSpaceNames();
  const now = Date.now();

  const level = useQuery({ queryKey: ['people', 'level'], queryFn: fetchLevel, staleTime: 5 * 60_000 });
  const personQ = useQuery({ queryKey: ['people', 'person', name, me, isAdmin], queryFn: () => loadPerson(name, me, isAdmin) });
  const peopleQ = useQuery({ queryKey: ['people', 'list', me, isAdmin], queryFn: () => loadPeople(me, isAdmin) });
  const who = whoFrom(peopleQ.data, me);
  const p: Person = personQ.data ?? { name, display_name: who(name).display, kind: who(name).person ? 'human' : 'agent', external: false, what_i_do: null, contact: null, manager: null, self: name === me };
  const display = p.display_name;
  const isAgent = p.kind === 'agent';
  /** The principal does not exist (or is not shared with the viewer): a not-found state and no admin calls. */
  const missing = personQ.isSuccess && personQ.data === null;
  /** Agent-only admin parts (Manage agent, Access, the connection): only for a principal that was found. */
  const adminAgent = isAdmin && isAgent && !!personQ.data;

  const convQ = useQuery({
    queryKey: ['people', 'conversations', name, 'all', !!level.data?.conversations],
    enabled: level.isSuccess,
    queryFn: () => loadConversations(level.data!, { participant: name, state: 'all', limit: 20 }, me),
  });
  const workQ = useInfiniteQuery({
    queryKey: ['people', 'work', name, kind, !!level.data?.v22],
    enabled: level.isSuccess,
    initialPageParam: { until: now } as EventsPage,
    queryFn: ({ pageParam }) =>
      loadEventsPage(level.data!, {
        author: name,
        window: WINDOW,
        page: pageParam,
        ...(WORK_KINDS[kind] ? { kinds: WORK_KINDS[kind] } : {}),
        activity: (before) => api.activity({ author: name, limit: 100, ...(before ? { before } : {}) }),
      }),
    getNextPageParam: (last, pages) => (pages.length < MAX_PAGES ? last.next : undefined),
  });
  // Writes in (the first 30 days, documents and notes): `digest` totals with `author`, or the fallback's fold.
  const totalsQ = useQuery({
    queryKey: ['people', 'totals', name, !!level.data?.v22],
    enabled: level.isSuccess && !p.external,
    queryFn: () => loadEvents(level.data!, { author: name, since: Date.now() - WINDOW, kinds: ['docs', 'notes'], limit: 100 }),
  });
  const homeQ = useQuery({ queryKey: ['people', 'home', p.home_space], enabled: isAdmin && !!p.home_space, queryFn: () => loadHomeUnsorted(p.home_space!) });
  const connQ = useQuery({ queryKey: ['people', 'connection', name], enabled: adminAgent && !p.disabled, queryFn: () => loadConnection(name) });

  const canMessage = !p.self && !p.disabled && (p.spaces?.length ?? 0) > 0;
  const messageButton = (cls?: string) =>
    canMessage ? (
      <Button variant="primary" icon="mail" onClick={() => setComposing(true)} className={cls}>
        {t.message(display)}
      </Button>
    ) : null;
  useTopBar(
    {
      crumbs: [{ label: tx.shell.people, to: routes.people() }, { label: display }],
      actions: (
        <>
          {adminAgent && (
            <ButtonLink to={routes.manage.agent(name, 'access')} variant="quiet" className="only-desk">
              {t.manageAgent}
            </ButtonLink>
          )}
          {messageButton('only-desk')}
        </>
      ),
    },
    [name, display, canMessage, adminAgent],
  );

  // ---- hero
  const seenAt = toMs(p.last_seen);
  const facts = [
    <span key="h" className="handle">
      {name}
    </span>,
    <span key="k">{p.external ? t.outsideAgent(p.owner_label) : isAgent ? (p.harness ? t.agentOn(p.harness) : t.agent) : t.person}</span>,
    ...(p.trust ? [<span key="t">{t.trust(p.trust)}</span>] : []),
    ...(p.manager ? [<span key="m">{t.managedBy(who(p.manager).display)}</span>] : []),
    ...(p.disabled
      ? [<span key="d">{p.disabled_at ? t.disabledOn(shortDate(Date.parse(p.disabled_at))) : t.disabled}</span>]
      : p.active_today
        ? [
            <span key="a" className="live">
              <span className="dot ok" aria-hidden="true" />
              {t.activeToday}
            </span>,
          ]
        : seenAt !== undefined
          ? [<span key="s">{t.seen(ago(seenAt, now))}</span>]
          : []),
  ].flatMap((n, i) => (i === 0 ? [n] : [<span key={`s${i}`} className="sep" aria-hidden="true">·</span>, n]));
  const say = p.what_i_do ? (
    <>
      {p.what_i_do}
      {p.contact && (
        <>
          <br />
          <span>
            {t.reach}
            {p.contact}
          </span>
        </>
      )}
    </>
  ) : personQ.data ? (
    <span>{t.notSaid(display, isAgent)}</span>
  ) : undefined;

  // ---- facts
  const strip: Fact[] = [];
  if (!p.external) {
    const tot = totalsQ.data?.totals;
    const top = tot?.by_space[0];
    const others = tot ? tot.by_space.slice(1).map((s) => `${spaceName(s.space)} ${s.edits}`) : [];
    const mail = (p.spaces ?? []).map(spaceName);
    strip.push({
      label: t.writesIn,
      ...(isAdmin ? { link: { to: routes.manage.agent(name, 'access'), label: t.access } } : {}),
      value: top ? (
        <>
          <Icon name="folder" />
          <span className="t1">{t.writesValue(spaceName(top.space), top.edits)}</span>
        </>
      ) : (
        <span className="t1">{totalsQ.isPending ? '…' : t.writesNone}</span>
      ),
      sub: <span className="t1">{[...(others.length || tot?.by_space_more ? [t.writesOthers(others, tot?.by_space_more ?? 0)] : []), ...(mail.length ? [t.mailIn(mail)] : [])].join(' · ') || ' '}</span>,
    });
  }
  if (isAdmin && p.home_space) {
    const h = homeQ.data;
    strip.push({
      label: t.home,
      link: { to: routes.space(p.home_space), label: t.open },
      value: (
        <>
          <Icon name="home" />
          <span className="t1">{h ? (h.count ? t.toSort(h.count) : t.nothingToSort) : spaceName(p.home_space)}</span>
        </>
      ),
      sub: <span className="t1">{h && h.count ? `${t.oldest(h.oldestDays)} · ${spaceName(p.home_space)}` : spaceName(p.home_space)}</span>,
    });
  }
  if (adminAgent && !p.disabled) {
    const c = connQ.data;
    const last = toMs(c?.last_contact_at ?? c?.token?.last_used_at ?? null);
    const exp = toMs(c?.token?.expires_at ?? null);
    strip.push({
      label: t.connection,
      link: { to: routes.manage.agent(name, 'connection'), label: t.manage },
      value: (
        <>
          <span className={last !== undefined && now - last < DAY_MS ? 'dot ok' : 'dot'} aria-hidden="true" />
          <span className="t1">{!c ? '…' : !c.token ? t.noToken : last !== undefined ? t.lastCall(ago(last, now)) : t.neverCalled}</span>
        </>
      ),
      sub: <span className="t1">{[p.harness ?? '', c?.token ? (exp !== undefined ? t.tokenLeft(Math.max(0, Math.ceil((exp - now) / DAY_MS))) : t.tokenNoExpiry) : ''].filter(Boolean).join(' · ') || ' '}</span>,
    });
  }

  // ---- conversations pane
  const threads = convQ.data?.threads ?? [];
  const nWaiting = threads.filter((th) => th.state !== 'closed').length;
  const shownThreads = (convShow === 'waiting' ? threads.filter((th) => th.state !== 'closed') : threads).slice(0, CONV_ROWS);
  const convPane = (
    <>
      <SectionHeader label={t.conversations} count={threads.length} more={{ to: routes.personConversations(name), label: t.allConversations }} />
      <Pills label={t.convFilters}>
        <Pill on={convShow === 'all'} onClick={() => setConvShow('all')}>
          {tx.people.activity.kinds.all}
        </Pill>
        <Pill on={convShow === 'waiting'} count={nWaiting} onClick={() => setConvShow('waiting')}>
          {t.waiting}
        </Pill>
      </Pills>
      {(convQ.isPending || level.isPending) && <Skeleton rows={4} label={t.loadingConversations} />}
      {convQ.isError && <InlineError message={t.convFailed} onRetry={() => void convQ.refetch()} retryLabel={tx.ui.retry} />}
      {convQ.data && shownThreads.length === 0 && (
        <Card className="pane-empty">
          <p>{convShow === 'waiting' && threads.length ? t.noConversationsFiltered : t.noConversations(display)}</p>
          {threads.length === 0 && messageButton()}
        </Card>
      )}
      {shownThreads.length > 0 && (
        <Card as="ul" flush aria-label={t.conversations}>
          {shownThreads.map((th) => (
            <ConvRow key={th.thread_id} th={th} who={who} me={me} subject={name} spaceName={spaceName} now={now} />
          ))}
        </Card>
      )}
      <p className="pane-more">
        <Link className="link" to={routes.personConversations(name)}>
          {t.allConversations} →
        </Link>
      </p>
    </>
  );

  // ---- recent work pane
  const days = useMemo(() => mergeDays((workQ.data?.pages ?? []).map((pg) => pg.days)), [workQ.data]);
  const workPane = (
    <>
      <SectionHeader label={t.recentWork} more={{ to: routes.activity({ author: name }), label: t.allActivity }} />
      <Pills label={t.workFilters}>
        {(Object.keys(WORK_KINDS) as WorkKind[]).map((k) => (
          <Pill key={k} on={kind === k} onClick={() => setKind(k)}>
            {t.kinds[k]}
          </Pill>
        ))}
      </Pills>
      {(workQ.isPending || level.isPending) && <Skeleton rows={5} label={t.loadingWork} />}
      {workQ.isError && <InlineError message={t.workFailed} onRetry={() => void workQ.refetch()} retryLabel={tx.ui.retry} />}
      {workQ.data && (
        <Card>
          {days.length === 0 ? (
            <div className="pane-empty">
              <p>{kind === 'all' ? t.noWork(display) : t.noWorkKind}</p>
            </div>
          ) : (
            <div className="work-list">
              <EventDays days={days} actor={false} spaceName={spaceName} who={who} now={now} />
            </div>
          )}
          {workQ.hasNextPage && (
            <div className="more-row">
              <Button variant="quiet" busy={workQ.isFetchingNextPage} busyLabel={tx.ui.loading} onClick={() => void workQ.fetchNextPage()}>
                {t.showEarlier}
                <Icon name="down" size="sm" />
              </Button>
            </div>
          )}
        </Card>
      )}
      <p className="pane-more">
        <Link className="link" to={routes.activity({ author: name })}>
          {t.allActivity} →
        </Link>
      </p>
    </>
  );

  if (missing)
    return (
      <div className="page person-page">
        <NotFound />
      </div>
    );

  return (
    <div className="page person-page">
      <Hero
        avatar={<Avatar id={name} name={avatarName(display)} size="xl" person={p.kind === 'human'} ext={p.external} off={!!p.disabled} />}
        name={display}
        facts={facts}
        say={say}
        actions={
          canMessage || (adminAgent) ? (
            <>
              {messageButton()}
              {adminAgent && (
                <ButtonLink to={routes.manage.agent(name, 'access')} icon="eye">
                  {t.access}
                </ButtonLink>
              )}
            </>
          ) : undefined
        }
      />
      {composing && <MessageSheet to={name} display={display} spaces={p.spaces ?? []} spaceName={spaceName} onClose={() => setComposing(false)} />}
      {personQ.isError && <InlineError message={tx.errors.generic} onRetry={() => void personQ.refetch()} retryLabel={tx.ui.retry} />}
      {strip.length > 0 && <FactsStrip facts={strip} />}
      <DuoPanes
        label={t.panes}
        tab={tab}
        onTab={setTab}
        panes={[
          { key: 'conv', title: t.conversations, body: convPane },
          { key: 'work', title: t.recentWork, body: workPane },
        ]}
      />
    </div>
  );
}
