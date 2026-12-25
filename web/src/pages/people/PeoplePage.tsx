// People & agents (spec §2.1 /people, §4 PersonRow, §7, §8): everyone the viewer can message or administer, grouped
// Agents · Outside agents · People · Disabled, with a filter field and pills (All · Waiting for you · Active today).
// Admins see everyone (admin_principal_list, incl. disabled, last seen); others see the people and agents they can
// message (handoff_recipients + profile_get) and themselves — never disabled state or last seen (§9.1).
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { fetchLevel, loadEvents, loadPeople, toMs, waitingBySender, DAY_MS, type DigestEvent, type Person } from '../../api/people';
import type { SessionPrincipal } from '../../api/types';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { Card } from '../../ui/Card';
import { Field } from '../../ui/Field';
import { InlineError, errorText } from '../../ui/InlineError';
import { PageHead } from '../../ui/PageHead';
import { PersonRow } from '../../ui/PersonRow';
import { Pill, Pills } from '../../ui/Pill';
import { SectionHeader } from '../../ui/SectionHeader';
import { Skeleton } from '../../ui/Skeleton';
import { Tag } from '../../ui/Tag';
import { useTopBar } from '../../ui/TopBar';
import { Icon } from '../../ui/Icon';
import { Link } from 'react-router';
import { age, ago, EventSentence, longDate, shortDate, useSpaceNames, whoFrom, WhoAvatar } from './shared';
import './people.css';

const t = tx.people.list;
type Show = 'all' | 'waiting' | 'active';
type Group = 'agents' | 'outside' | 'people' | 'disabled';

export function groupOf(p: Person): Group {
  if (p.disabled) return 'disabled';
  if (p.kind === 'human') return 'people';
  return p.external ? 'outside' : 'agents';
}

const activeToday = (p: Person, now: number) =>
  p.active_today === true || (p.last_seen ? new Date(p.last_seen).toDateString() === new Date(now).toDateString() : false);

/** Filter by name, display name or what they do (case-insensitive). */
export function matches(p: Person, q: string): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  return [p.name, p.display_name, p.what_i_do ?? ''].some((x) => x.toLowerCase().includes(s));
}

export function PeoplePage({ principal }: { principal: SessionPrincipal }) {
  const me = principal.name;
  const [params, setParams] = useSearchParams();
  const show = (params.get('show') as Show | null) ?? 'all';
  const [q, setQ] = useState(params.get('q') ?? '');
  const now = Date.now();
  useTopBar({ crumbs: [{ label: tx.shell.people }] }, []);

  const peopleQ = useQuery({ queryKey: ['people', 'list', me, principal.admin], queryFn: () => loadPeople(me, principal.admin) });
  const waitingQ = useQuery({ queryKey: ['people', 'waiting', me], queryFn: () => waitingBySender(me) });
  // The level query is shared with the agent page, the thread and All activity (one feature check per 5 minutes).
  const level = useQuery({ queryKey: ['people', 'level'], queryFn: fetchLevel, staleTime: 5 * 60_000 });
  const lastQ = useQuery({
    queryKey: ['people', 'last-acts', !!level.data?.v22],
    enabled: level.isSuccess,
    queryFn: () => loadEvents(level.data!, { since: Date.now() - 30 * DAY_MS, per_actor: 1, notable_only: true, limit: 100 }),
  });
  const spaceName = useSpaceNames();
  const who = whoFrom(peopleQ.data, me);

  const last = useMemo(() => {
    const m = new Map<string, DigestEvent>();
    for (const d of lastQ.data?.days ?? []) for (const e of d.events) if (!m.has(e.actor.name)) m.set(e.actor.name, e);
    return m;
  }, [lastQ.data]);
  const waiting = waitingQ.data ?? new Map<string, { count: number; oldest: number }>();

  const all = peopleQ.data ?? [];
  const nWaiting = all.filter((p) => waiting.has(p.name)).length;
  const nActive = all.filter((p) => !p.disabled && activeToday(p, now)).length;
  const shown = all.filter((p) => matches(p, q) && (show === 'all' || (show === 'waiting' ? waiting.has(p.name) : !p.disabled && activeToday(p, now))));
  const setShow = (s: Show) => {
    const next = new URLSearchParams(params);
    if (s === 'all') next.delete('show');
    else next.set('show', s);
    setParams(next, { replace: true });
  };

  const groups: { key: Group; label: string; rows: Person[] }[] = (['agents', 'outside', 'people', 'disabled'] as Group[])
    .map((g) => ({ key: g, label: t.groups[g], rows: shown.filter((p) => groupOf(p) === g) }))
    .filter((g) => g.rows.length > 0);
  // Inside a group: the viewer first, then who waits on the viewer, then by latest act, then by name.
  const lastAt = (p: Person) => toMs(last.get(p.name)?.last_at) ?? toMs(p.last_seen) ?? 0;
  for (const g of groups) g.rows.sort((a, b) => Number(b.self) - Number(a.self) || Number(waiting.has(b.name)) - Number(waiting.has(a.name)) || lastAt(b) - lastAt(a) || a.display_name.localeCompare(b.display_name));

  const row = (p: Person) => {
    const w = waiting.get(p.name);
    const e = last.get(p.name);
    const sub = p.disabled
      ? `${t.disabledOn(p.disabled_at ? shortDate(Date.parse(p.disabled_at)) : '—')}`
      : p.external
        ? t.outsideLine(p.owner_label)
        : (p.what_i_do ?? t.notSaid(p.kind === 'agent'));
    const lastNode = w ? (
      <span className="warn-t">{w.count === 1 ? t.waitsOne(age(w.oldest, now)) : t.waitsMany(w.count, age(w.oldest, now))}</span>
    ) : e ? (
      <EventSentence e={e} actor={false} links={false} spaceName={spaceName} who={who} />
    ) : undefined;
    const seenAt = toMs(p.last_seen);
    const seen = p.disabled ? '—' : seenAt !== undefined ? ago(seenAt, now) : p.active_today ? t.seenToday : e ? ago(toMs(e.last_at), now) : '';
    return (
      <PersonRow
        key={p.name}
        to={routes.person(p.name)}
        avatar={<WhoAvatar who={{ ...who(p.name), person: p.kind === 'human', ext: p.external, off: !!p.disabled }} size="l" />}
        name={p.display_name}
        tag={
          p.self ? (
            <Tag>{t.you}</Tag>
          ) : p.disabled ? (
            <Tag>{t.disabled}</Tag>
          ) : p.external ? (
            <Tag tone="warn">{t.outside}</Tag>
          ) : undefined
        }
        does={<span title={sub}>{sub}</span>}
        last={lastNode}
        seen={<span title={seenAt !== undefined ? longDate(seenAt) : undefined}>{seen}</span>}
        off={!!p.disabled}
        waits={!!w}
      />
    );
  };

  return (
    <div className="page people-page">
      <PageHead eyebrow={peopleQ.data ? t.eyebrow(all.length) : ' '} title={t.title} />
      <div className="people-filters">
        <Field icon="search" label={t.filterLabel} placeholder={t.filter} value={q} onChange={(e) => setQ(e.target.value)} wrapClassName="people-find" type="search" />
        <Pills label={t.show}>
          <Pill on={show === 'all'} onClick={() => setShow('all')}>
            {t.all}
          </Pill>
          <Pill on={show === 'waiting'} count={nWaiting} onClick={() => setShow('waiting')}>
            {t.waiting}
          </Pill>
          <Pill on={show === 'active'} count={nActive} onClick={() => setShow('active')}>
            {t.activeToday}
          </Pill>
        </Pills>
      </div>
      {peopleQ.isPending && <Skeleton rows={5} label={t.loading} />}
      {peopleQ.isError && <InlineError message={`${t.failed}: ${errorText(peopleQ.error)}`} onRetry={() => void peopleQ.refetch()} retryLabel={tx.ui.retry} />}
      {peopleQ.data && all.length <= 1 && !q && (
        <p className="people-empty">
          {t.onlyYou}{' '}
          {principal.admin && (
            <Link className="link" to={routes.manage.connect()}>
              {t.connect}
            </Link>
          )}
        </p>
      )}
      {peopleQ.data && shown.length === 0 && (q || show !== 'all') && <p className="people-empty">{t.noMatch(q || t[show === 'waiting' ? 'waiting' : 'activeToday'])}</p>}
      {groups.map((g, i) => (
        <section key={g.key} aria-labelledby={`people-${g.key}`}>
          <SectionHeader
            id={`people-${g.key}`}
            label={g.label}
            count={g.rows.length}
            more={
              i === 0 && principal.admin && g.key === 'agents' ? (
                <Link className="more" to={routes.manage.connect()}>
                  <Icon name="plus" size="sm" />
                  {t.connect}
                </Link>
              ) : undefined
            }
          />
          <Card as="ul" flush aria-label={t.groupLabel(g.label, g.rows.length)}>
            {g.rows.map(row)}
          </Card>
        </section>
      ))}
    </div>
  );
}
