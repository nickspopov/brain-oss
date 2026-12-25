// What did … do? (spec §2.1, §4 AskSentence / AuditGroup, §7; assumption (c)): the audit log asked as a question —
// "Show what [who] did in [space] during [period] with [operation] and [outcome]" — answered in groups
// (`admin_audit_query({group: true})`), polling and page loads hidden unless asked. "Show every call" is the 1.20 table:
// every call, ids and paths as logged, no titles. Pickers offer finite sets only (principals, spaces, `catalog`).
// Admin capability only (App). The address keeps the old parameter names (principal, space, op, outcome, since,
// until, doc_id) plus `days` (the period), `view=calls` and `polling=show`.
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { admin } from '../../api/client';
import { auditGroups, catalog, type AuditGroup, type AuditGroupsOut } from '../../api/manage';
import type { AuditEntry, AuditFilter } from '../../api/types';
import { AdminFrame, useAdminNames } from '../../components/admin';
import { tx } from '../../i18n';
import { auditDetailText, auditFilterFromParams, outcomeTone } from '../../lib/feed';
import { formatTime } from '../../lib/format';
import { PersonName, type DisplayOf } from '../../lib/names';
import { shortDate, whenWithClock } from '../../lib/time';
import { AskSentence } from '../../ui/AskSentence';
import { AuditGroup as GroupRow } from '../../ui/AuditGroup';
import { Avatar } from '../../ui/Avatar';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Icon } from '../../ui/Icon';
import { errorText, InlineError } from '../../ui/InlineError';
import { Picker, type PickerOption } from '../../ui/Picker';
import { SectionHeader } from '../../ui/SectionHeader';
import { SelectLike } from '../../ui/SelectLike';
import { Skeleton } from '../../ui/Skeleton';
import { Badge, Tag } from '../../ui/Tag';

const t = tx.manage.audit;
const DAY = 86_400_000;
const PERIODS = ['1', '7', '30', '180', 'all'] as const;
const CUSTOM = 'custom';

export interface AuditQuestion {
  filter: AuditFilter;
  /** The period: one of PERIODS, or `custom` when the address has since/until. */
  period: string;
  calls: boolean;
  showPolling: boolean;
}

/** The question from the address (the old /admin/audit parameters keep working). */
export function questionOf(p: URLSearchParams): AuditQuestion {
  const filter = auditFilterFromParams(p);
  const days = p.get('days') ?? '';
  const period = filter.since || filter.until ? CUSTOM : (PERIODS as readonly string[]).includes(days) ? days : '7';
  return { filter, period, calls: p.get('view') === 'calls', showPolling: p.get('polling') === 'show' };
}

/** The address of a question. */
export function questionParams(q: AuditQuestion): URLSearchParams {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q.filter)) if (v) p.set(k, v);
  if (q.period !== CUSTOM && q.period !== '7') p.set('days', q.period);
  if (q.calls) p.set('view', 'calls');
  if (q.showPolling) p.set('polling', 'show');
  return p;
}

/** The filter sent to the server: a relative period becomes `since` (to the minute, so the cache key is stable). */
export function serverFilter(q: AuditQuestion, now: number): AuditFilter {
  if (q.period === CUSTOM || q.period === 'all') return q.filter;
  const since = new Date(Math.floor((now - Number(q.period) * DAY) / 60_000) * 60_000).toISOString();
  return { ...q.filter, since };
}

export function AuditPage() {
  const [params, setParams] = useSearchParams();
  const q = useMemo(() => questionOf(params), [params]);
  // The relative period is taken when the question is asked (again on each change of the address).
  const filter = useMemo(() => serverFilter(q, Date.now()), [q]);
  const ask = (patch: Partial<AuditQuestion> & { filter?: AuditFilter }) => setParams(questionParams({ ...q, ...patch }), { replace: true });
  const setFilter = (patch: AuditFilter) => ask({ filter: { ...q.filter, ...patch } });

  const principals = useQuery({ queryKey: ['admin', 'principals'], queryFn: () => admin.principalList(true) });
  const spaces = useQuery({ queryKey: ['admin', 'spaces'], queryFn: () => admin.spaceList(true) });
  const cat = useQuery({ queryKey: ['catalog'], queryFn: catalog, retry: false, staleTime: Infinity });

  const who = principals.data?.principals.find((p) => p.name === q.filter.principal);
  const whoName = q.filter.principal ? (who?.display_name || q.filter.principal) : null;
  const { space: spaceName, person } = useAdminNames();

  const whoOptions: PickerOption[] = [
    { value: '', label: t.anyone },
    ...(principals.data?.principals ?? [])
      .filter((p) => p.kind !== 'system')
      .map((p) => ({ value: p.name, label: p.display_name || p.name, sub: p.display_name && p.display_name !== p.name ? p.name : undefined, lead: <Avatar id={p.name} name={p.display_name || p.name} size="s" person={p.kind === 'human'} ext={!!p.external} off={p.disabled} /> })),
  ];
  const spaceOptions: PickerOption[] = [{ value: '', label: t.anySpace }, ...(spaces.data?.spaces ?? []).map((s) => ({ value: s.slug, label: spaceName(s.slug), sub: s.slug }))];
  const periodOptions: PickerOption[] = [
    ...PERIODS.map((d) => ({ value: d, label: t.periods[d]! })),
    ...(q.period === CUSTOM ? [{ value: CUSTOM, label: t.custom(q.filter.since ? shortDate(q.filter.since) : null, q.filter.until ? shortDate(q.filter.until) : null) }] : []),
  ];
  const opOptions: PickerOption[] = [
    { value: '', label: t.anyOp },
    // Names only: the family is not matched (typing "han" must not offer every op of "Changes").
    ...(cat.data?.ops ?? []).map((o) => ({ value: o.name, label: o.name })),
    ...(q.filter.op && !cat.data?.ops.some((o) => o.name === q.filter.op) ? [{ value: q.filter.op, label: q.filter.op }] : []),
  ];
  const outcomeOptions: PickerOption[] = [
    { value: '', label: t.anyOutcome },
    ...(cat.data?.outcomes ?? ['ok']).map((o) => ({ value: o, label: o === 'ok' ? t.ok : t.refused(o) })),
    ...(q.filter.outcome && !(cat.data?.outcomes ?? ['ok']).includes(q.filter.outcome) ? [{ value: q.filter.outcome, label: t.refused(q.filter.outcome) }] : []),
  ];

  const parts: ReactNode[] = [
    t.showWhat,
    <Picker key="who" label={t.who} options={whoOptions} value={q.filter.principal ?? ''} placeholder={t.anyone} empty={tx.manage.access.none} loading={principals.isPending} loadingLabel={tx.common.loading} icon="people" onChange={(v) => setFilter({ principal: v || undefined })} />,
    t.didIn,
    <SelectLike key="space" label={t.space} options={spaceOptions} value={q.filter.space ?? ''} placeholder={t.anySpace} onChange={(v) => setFilter({ space: v || undefined })} />,
    t.during,
    <SelectLike
      key="period"
      label={t.period}
      options={periodOptions}
      value={q.period}
      placeholder={t.periods['7']!}
      onChange={(v) => (v === CUSTOM ? undefined : ask({ period: v, filter: { ...q.filter, since: undefined, until: undefined } }))}
    />,
    t.with,
    <Picker key="op" label={t.op} options={opOptions} value={q.filter.op ?? ''} placeholder={t.anyOp} empty={tx.manage.access.none} loading={cat.isPending} loadingLabel={tx.common.loading} icon="pulse" onChange={(v) => setFilter({ op: v || undefined })} />,
    t.and,
    <SelectLike key="outcome" label={t.outcome} options={outcomeOptions} value={q.filter.outcome ?? ''} placeholder={t.anyOutcome} onChange={(v) => setFilter({ outcome: v || undefined })} />,
  ];
  if (q.filter.doc_id) {
    parts.push(
      <Tag key="doc" icon="doc">
        {t.document(q.filter.doc_id)}
        <button type="button" className="tag-x" aria-label={t.clearDocument(q.filter.doc_id)} onClick={() => setFilter({ doc_id: undefined })}>
          <Icon name="x" size="sm" />
        </button>
      </Tag>,
    );
  }

  return (
    <AdminFrame title={t.title(whoName)} lede={t.lede}>
      {q.calls ? (
        <form className="ask" role="search" aria-label={t.ask} onSubmit={(e) => e.preventDefault()}>
          {parts.map((p, i) => (typeof p === 'string' ? <span key={i}>{p}</span> : p))}
        </form>
      ) : (
        <AskSentence label={t.ask} parts={parts} hidePolling={!q.showPolling} onHidePolling={(v) => ask({ showPolling: !v })} />
      )}
      {q.calls ? (
        <Calls filter={filter} person={person} spaceName={spaceName} onNarrow={setFilter} onGrouped={() => ask({ calls: false })} />
      ) : (
        <Groups filter={filter} q={q} whoName={whoName} person={person} spaceName={spaceName} onShowPolling={() => ask({ showPolling: true })} onCalls={() => ask({ calls: true })} />
      )}
    </AdminFrame>
  );
}

/** "Read **Backlog** in Hive": the family's verb, the document's title when readable now (else its id), the space. */
function sentence(g: AuditGroup, showWho: boolean, person: DisplayOf, spaceName: (s: string) => string): ReactNode {
  const object = g.doc_title ? <b>{g.doc_title}</b> : g.doc_id ? <span className="mono">{g.doc_id}</span> : null;
  return (
    <>
      {showWho && (g.principal ? <PersonName handle={g.principal} display={person(g.principal)} /> : <b>{tx.audit.anonymous}</b>)}
      {showWho && ' '}
      {showWho ? (t.verbs[g.family] ?? g.family).toLowerCase() : (t.verbs[g.family] ?? g.family)}
      {object && <> {object}</>}
      {g.space && (
        <>
          {' '}
          {t.inSpace} {spaceName(g.space)}
        </>
      )}
      <span className="ops"> · {g.ops.join(', ')}</span>
    </>
  );
}

/** Short, never cut (spec §5.1): "19:25" today, "Wed 19:25" this week, else "28 Nov"; a span of days as "26 Nov – 2 Dec". */
export function whenOf(first: string, last: string, now = Date.now()): string {
  if (new Date(first).toDateString() !== new Date(last).toDateString()) return `${shortDate(first, now)} – ${shortDate(last, now)}`;
  return now - Date.parse(last) < 6 * DAY ? whenWithClock(last, now) : shortDate(last, now);
}
const when = (g: AuditGroup) => whenOf(g.first_ts, g.last_ts);

function Groups({ filter, q, whoName, person, spaceName, onShowPolling, onCalls }: { filter: AuditFilter; q: AuditQuestion; whoName: string | null; person: DisplayOf; spaceName: (s: string) => string; onShowPolling: () => void; onCalls: () => void }) {
  const r = useInfiniteQuery({
    queryKey: ['admin', 'audit-groups', filter, q.showPolling],
    queryFn: ({ pageParam }) => auditGroups({ ...filter, hide_polling: !q.showPolling, ...(pageParam ? { cursor: pageParam } : {}), limit: 100 }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor,
  });
  if (r.isPending) return <Skeleton rows={4} label={t.loading} />;
  if (r.isError) return <InlineError message={`${t.failed}: ${errorText(r.error)}`} onRetry={() => void r.refetch()} />;
  const groups = r.data.pages.flatMap((p) => p.groups);
  const first = r.data.pages[0]!;
  const total = groups.reduce((n, g) => n + g.count, 0);
  return (
    <section aria-label={t.groups}>
      {first.hidden_count > 0 && (
        <p className="adm-hint">
          {t.hidden(first.hidden_count)}{' '}
          <button type="button" className="link" onClick={onShowPolling}>
            {t.showThem}
          </button>
        </p>
      )}
      <SectionHeader
        label={t.grouped(total)}
        more={
          <button type="button" className="more" onClick={onCalls}>
            {t.everyCall}
            <Icon name="arrow" size="sm" />
          </button>
        }
      />
      {groups.length === 0 ? (
        <p className="adm-empty">{first.hidden_count > 0 ? t.hiddenAll(first.hidden_count) : t.nothing(whoName)}</p>
      ) : (
        <Card as="ul" className="audit-groups">
          {groups.map((g, i) => {
            const refused = g.outcomes.filter((o) => o !== 'ok');
            return (
              <GroupRow
                key={`${g.principal}|${g.family}|${g.space ?? ''}|${g.doc_id ?? ''}|${i}`}
                sentence={sentence(g, !q.filter.principal, person, spaceName)}
                count={g.count}
                when={when(g)}
                whenTitle={`${g.first_ts} – ${g.last_ts}`}
                tag={refused.length > 0 ? <Tag tone="warn">{t.refusedTag(refused.join(', '))}</Tag> : undefined}
              />
            );
          })}
        </Card>
      )}
      {first.truncated && <p className="adm-hint">{t.truncated}</p>}
      {r.hasNextPage && (
        <Button className="mt-s3" busy={r.isFetchingNextPage} busyLabel={tx.common.loading} onClick={() => void r.fetchNextPage()}>
          {t.more}
        </Button>
      )}
    </section>
  );
}

/** Every call (the 1.20 table): one row per call; a document's title when the grouped answer already brought it. A click on a value narrows the question. */
function Calls({ filter, person, spaceName, onNarrow, onGrouped }: { filter: AuditFilter; person: DisplayOf; spaceName: (s: string) => string; onNarrow: (f: AuditFilter) => void; onGrouped: () => void }) {
  const q = useInfiniteQuery({
    queryKey: ['admin', 'audit', filter],
    queryFn: ({ pageParam }) => admin.auditQuery({ ...filter, ...(pageParam ? { cursor: pageParam } : {}), limit: 100 }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor,
  });
  const entries = useMemo(() => q.data?.pages.flatMap((p) => p.entries) ?? [], [q.data]);
  const qc = useQueryClient();
  const [titles] = useState(() => {
    const seen = qc.getQueriesData<InfiniteData<AuditGroupsOut>>({ queryKey: ['admin', 'audit-groups'] });
    return new Map(seen.flatMap(([, d]) => (d?.pages ?? []).flatMap((p) => p.groups)).flatMap((g) => (g.doc_id && g.doc_title ? [[g.doc_id, g.doc_title]] : [])));
  });
  return (
    <section aria-label={tx.audit.entries}>
      <SectionHeader
        label={t.callsTitle}
        more={
          <button type="button" className="more" onClick={onGrouped}>
            {t.showGrouped}
            <Icon name="arrow" size="sm" />
          </button>
        }
      />
      {q.isPending && <Skeleton rows={4} label={t.loading} />}
      {q.isError && <InlineError message={`${t.failed}: ${errorText(q.error)}`} onRetry={() => void q.refetch()} />}
      {q.data && entries.length === 0 && <p className="adm-empty">{tx.audit.none}</p>}
      {entries.length > 0 && (
        <Card as="ul" flush>
          {entries.map((e) => (
            <CallRow key={e.id} e={e} person={person} spaceName={spaceName} title={e.doc_id ? titles.get(e.doc_id) : undefined} onNarrow={onNarrow} />
          ))}
        </Card>
      )}
      {q.hasNextPage && (
        <Button className="mt-s3" busy={q.isFetchingNextPage} busyLabel={tx.common.loading} onClick={() => void q.fetchNextPage()}>
          {tx.common.showMore}
        </Button>
      )}
      <p className="adm-hint">
        {tx.audit.retention}
        <Link className="link" to="/manage/audit?view=calls&days=all">
          {tx.audit.allEntries}
        </Link>
      </p>
    </section>
  );
}

function CallRow({ e, person, spaceName, title, onNarrow }: { e: AuditEntry; person: DisplayOf; spaceName: (s: string) => string; title?: string; onNarrow: (f: AuditFilter) => void }) {
  return (
    <li className="call" data-testid="audit-entry">
      <div className="call-top">
        <time dateTime={e.ts} title={e.ts}>
          {formatTime(e.ts)}
        </time>
        <button type="button" className="v" title={e.principal ? `${e.principal} · ${tx.audit.onlyPrincipal}` : undefined} onClick={() => e.principal && onNarrow({ principal: e.principal })}>
          {e.principal ? person(e.principal) : tx.audit.anonymous}
        </button>
        <button type="button" className="v mono" title={tx.audit.onlyOp} onClick={() => onNarrow({ op: e.op })}>
          {e.op}
        </button>
        <Badge tone={outcomeTone(e.outcome)}>{e.outcome}</Badge>
        <span className="dim">{e.via}</span>
      </div>
      <div className="call-meta">
        {e.space && (
          <button type="button" className="v" title={e.space} onClick={() => onNarrow({ space: e.space ?? undefined })}>
            {spaceName(e.space)}
          </button>
        )}
        {e.doc_id && (
          <button type="button" className={title ? 'v' : 'v mono'} title={e.doc_id} onClick={() => onNarrow({ doc_id: e.doc_id ?? undefined })}>
            {title ?? e.doc_id}
            {e.rev !== null ? ` rev ${e.rev}` : ''}
          </button>
        )}
        {e.ip && <span>IP {e.ip}</span>}
        {e.token_id && <span className="mono">{tx.audit.token(e.token_id)}</span>}
      </div>
      {e.detail && <p className="call-detail">{auditDetailText(e)}</p>}
    </li>
  );
}
