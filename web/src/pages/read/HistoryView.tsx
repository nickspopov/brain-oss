// History (spec §2.1 `/s/:space/history/*`, §4 HistoryPanel, §7 History, §8): what changed on the left (two revisions
// compared, by default the selected one against the one before it, or everything since you last read it), the panel on
// the right: summary, weekly sparkline, “New since you read it”, the latest week, earlier weeks folded, the creation.
// A selected revision offers See this version and Restore it… (a confirmed `revert`, a new revision on top).
import './read.css';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { api } from '../../api/client';
import { readDoc, weekStart, type HistorySummary } from '../../api/library';
import type { DocInfo, RevInfo, WriteOut } from '../../api/types';
import { ProposedNote, WriteError } from '../../components/edit';
import { tx } from '../../i18n';
import { invalidateSpace, requestIdFor } from '../../lib/edit';
import { baseName } from '../../lib/format';
import { PersonName, useAvatarOf, useDisplayOf } from '../../lib/names';
import { routes } from '../../lib/routes';
import { Avatar } from '../../ui/Avatar';
import { Banner } from '../../ui/Banner';
import { Button, ButtonLink } from '../../ui/Button';
import { cx } from '../../ui/cx';
import { Icon } from '../../ui/Icon';
import { IconLink } from '../../ui/IconButton';
import { DiffView } from '../../ui/InlineDiff';
import { InlineError, NotFound } from '../../ui/InlineError';
import { Select } from '../../ui/Select';
import { Skeleton } from '../../ui/Skeleton';
import { Tag } from '../../ui/Tag';
import { useTopBar } from '../../ui/TopBar';
import { PHONE_QUERY, useMedia } from '../../ui/useMedia';
import { shortDate } from '../../lib/time';
import { isoTitle, shortWhen, whenWithClock } from '../library/time';
import { docCrumbs, parseRev, useHistoryAll } from './ReadPage';

const t = tx.library.history;
const SPARK_WEEKS = 26;

export const REV_KIND_LABEL: Record<RevInfo['kind'], string> = { ...tx.historyPage.kind };

export function HistoryView() {
  const params = useParams();
  const space = params.space ?? '';
  const path = params['*'] ?? '';
  const meta = useQuery({ queryKey: ['read', space, path, 'head', 'meta'], queryFn: () => readDoc({ space, path, format: 'meta' }) });
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const spaceName = spaces.data?.spaces.find((s) => s.slug === space)?.name;
  const doc = meta.data?.doc;
  useTopBar(
    doc
      ? {
          crumbs: docCrumbs(space, spaceName, doc.path, doc.title || baseName(doc.path), tx.shell.history),
          title: doc.title || baseName(doc.path),
          back: routes.doc(space, doc.path),
        }
      : {},
    [doc?.id, doc?.title, doc?.path, spaceName],
  );
  if (meta.isPending) return <Skeleton rows={6} label={t.loading} />;
  if (meta.isError) return <NotFound />;
  return <History key={meta.data.doc.id} space={space} doc={meta.data.doc} youRead={meta.data.you_read_rev} />;
}

/** Brings an element to the top of the page and gives it the focus. */
function goTo(el: HTMLElement | null | undefined, block: ScrollLogicalPosition) {
  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  el?.scrollIntoView?.({ block, behavior: still ? 'auto' : 'smooth' });
  el?.focus({ preventScroll: true });
}

function History({ space, doc, youRead }: { space: string; doc: DocInfo; youRead: number | undefined }) {
  const qc = useQueryClient();
  const path = doc.path;
  const [search] = useSearchParams();
  const since = parseRev(search.get('since'));
  const hist = useHistoryAll(space, path, doc.id);
  const revs = hist.data?.revisions ?? [];
  const isText = doc.kind === 'text';
  const [selected, setSelected] = useState<number>(doc.rev);
  const [pair, setPair] = useState<{ from: number; to: number } | null>(() =>
    since !== undefined && since < doc.rev ? { from: since, to: doc.rev } : doc.rev > 1 ? { from: doc.rev - 1, to: doc.rev } : null,
  );
  const [confirm, setConfirm] = useState<number | null>(null);
  const [result, setResult] = useState<WriteOut | null>(null);
  const idFor = useMemo(() => requestIdFor(), []);

  const diff = useQuery({
    queryKey: ['diff', space, doc.id, pair?.from, pair?.to],
    queryFn: () => api.diff({ id: doc.id, from: pair!.from, to: pair!.to }),
    enabled: isText && pair !== null && pair.from !== pair.to,
  });
  const revert = useMutation({
    mutationFn: (toRev: number) => {
      const input = { id: doc.id, to_rev: toRev, expected_rev: doc.rev, message: tx.docActions.revertMessage(toRev) };
      return idFor.run(input, (request_id) => api.revert({ ...input, request_id }));
    },
    onMutate: () => setResult(null),
    onSuccess: async (res) => {
      setResult(res);
      setConfirm(null);
      await Promise.all([invalidateSpace(qc, space), qc.invalidateQueries({ queryKey: ['history-all', space, path] })]);
    },
    onError: () => invalidateSpace(qc, space),
  });

  // On a phone the list fills the screen above the difference: a chosen revision leads there once it has loaded.
  const phone = useMedia(PHONE_QUERY);
  const changes = useRef<HTMLElement>(null);
  const list = useRef<HTMLElement>(null);
  const [leadTo, setLeadTo] = useState<number | null>(null);
  const loading = pair !== null && pair.from !== pair.to && diff.isPending;
  useEffect(() => {
    if (leadTo === null || loading) return;
    setLeadTo(null);
    goTo(changes.current, 'start');
  }, [leadTo, loading]);

  const select = (rev: number) => {
    setSelected(rev);
    setConfirm(null);
    if (!isText) return;
    setPair(rev > 1 ? { from: rev - 1, to: rev } : null);
    if (phone) setLeadTo(rev);
  };
  const oneStep = pair !== null && pair.to - pair.from === 1 ? revs.find((r) => r.rev === pair.to) : undefined;

  return (
    <div className="with-panel">
      <div className="read single">
        <article aria-labelledby="hist-title">
          <h1 id="hist-title" className="display">
            {doc.title || doc.path}
          </h1>
          <div className="doc-meta">
            <span className="num">{tx.library.read.revisions(hist.data?.summary.total ?? doc.rev)}</span>
            <span className="sep">·</span>
            <span className="num" title={isoTitle(doc.updated_at)}>
              {tx.library.read.edited(whenWithClock(doc.updated_at))}
            </span>
          </div>
          {since !== undefined && since < doc.rev && (
            <Banner icon="clock" action={<ButtonLink to={routes.doc(space, path)}>{t.showCurrent}</ButtonLink>}>
              {t.since(revs.filter((r) => r.rev > since).length || doc.rev - since)}
            </Banner>
          )}
          {revert.isError && <WriteError error={revert.error} />}
          {result?.status === 'proposed' && result.proposal && <ProposedNote proposal={result.proposal} />}
          {result?.status === 'committed' && (
            <p role="status" className="note-ok">
              {result.unchanged ? tx.historyPage.unchanged : tx.docActions.revertDone(result.doc?.rev ?? '')}
            </p>
          )}
          {isText && revs.length > 1 && (
            <section ref={changes} tabIndex={-1} className="hist-changes" aria-labelledby="cmp-h">
              <h2 id="cmp-h" className="sr-only">
                {tx.historyPage.compare}
              </h2>
              {phone && (
                <Button icon="left" variant="quiet" onClick={() => goTo(list.current?.querySelector<HTMLElement>('.rev.sel > button') ?? list.current, 'center')}>
                  {t.backToList}
                </Button>
              )}
              <div className="cmp">
                <RevSelect label={tx.historyPage.revA} revs={revs} value={pair?.from} onChange={(from) => setPair((p) => ({ from, to: p?.to ?? doc.rev }))} />
                <Icon name="arrow" size="sm" />
                <RevSelect label={tx.historyPage.revB} revs={revs} value={pair?.to} onChange={(to) => setPair((p) => ({ from: p?.from ?? 1, to }))} />
                {diff.data && (
                  <span className="counts">
                    <span className="a">+{diff.data.added}</span> <span className="d">−{diff.data.removed}</span>
                  </span>
                )}
              </div>
              <div className="hist-diff">
                {pair === null ? (
                  <p className="dim">{t.firstRevision}</p>
                ) : pair.from === pair.to ? (
                  <p className="dim">{tx.historyPage.pickTwo}</p>
                ) : diff.isPending ? (
                  <Skeleton rows={4} label={t.loading} />
                ) : diff.isError ? (
                  <InlineError message={tx.errors.generic} onRetry={() => void diff.refetch()} />
                ) : (
                  <>
                    {diff.data.truncated && <p className="dim">{diff.data.diff ? tx.historyPage.diffTruncated : tx.historyPage.diffTooBig}</p>}
                    {diff.data.diff || !diff.data.truncated ? <DiffView diff={diff.data.diff ?? ''} label={tx.historyPage.diffLabel(pair.from, pair.to)} same={oneStep && t.sameText(REV_KIND_LABEL[oneStep.kind] ?? oneStep.kind)} /> : null}
                  </>
                )}
              </div>
            </section>
          )}
          {!isText && revs.length > 1 && <p className="dim hist-diff">{t.fileVersions}</p>}
        </article>
      </div>
      <aside ref={list} tabIndex={-1} className="panel" data-scroll aria-labelledby="panel-h">
        <div className="ph">
          <Icon name="clock" />
          <h2 id="panel-h">{t.panel}</h2>
          <IconLink to={routes.doc(space, path)} icon="x" label={t.close} />
        </div>
        {hist.isPending ? (
          <Skeleton rows={6} label={t.loading} />
        ) : hist.isError ? (
          <InlineError message={t.failed} onRetry={() => void hist.refetch()} />
        ) : (
          <Panel
            space={space}
            doc={doc}
            revs={revs}
            summary={hist.data.summary}
            more={hist.data.more}
            youRead={youRead}
            selected={selected}
            onSelect={select}
            confirm={confirm}
            onConfirm={setConfirm}
            onRevert={(rev) => revert.mutate(rev)}
            reverting={revert.isPending}
          />
        )}
      </aside>
    </div>
  );
}

function weekRange(start: string): string {
  const [y, m, d] = start.split('-').map(Number) as [number, number, number];
  const a = new Date(y, m - 1, d);
  const b = new Date(y, m - 1, d + 6);
  return `${shortDate(a.getTime())} – ${shortDate(b.getTime())}`;
}

function Panel({
  space,
  doc,
  revs,
  summary,
  more,
  youRead,
  selected,
  onSelect,
  confirm,
  onConfirm,
  onRevert,
  reverting,
}: {
  space: string;
  doc: DocInfo;
  revs: RevInfo[];
  summary: HistorySummary;
  more: boolean;
  youRead: number | undefined;
  selected: number;
  onSelect: (rev: number) => void;
  confirm: number | null;
  onConfirm: (rev: number | null) => void;
  onRevert: (rev: number) => void;
  reverting: boolean;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const display = useDisplayOf();
  const avatarOf = useAvatarOf();
  const fresh = youRead !== undefined ? revs.filter((r) => r.rev > youRead) : [];
  const rest = revs.filter((r) => !fresh.includes(r));
  const weeks: { start: string; revs: RevInfo[] }[] = [];
  for (const r of rest) {
    const w = weekStart(r.created_at);
    const last = weeks[weeks.length - 1];
    if (last && last.start === w) last.revs.push(r);
    else weeks.push({ start: w, revs: [r] });
  }
  const created = revs[revs.length - 1];
  // Spark: the newest weeks of the summary, oldest first; weeks with revisions new since you read it in the accent.
  const freshWeeks = new Set(fresh.map((r) => weekStart(r.created_at)));
  const spark = [...summary.by_week].slice(0, SPARK_WEEKS).reverse();
  const by = summary.by_author
    .slice(0, 3)
    .map((a) => `${display(a.name)} ${a.count}`)
    .join(', ');
  const row = (r: RevInfo) => (
    <li key={r.rev}>
      <div className={cx('rev', r.rev === selected && 'sel')}>
        <Avatar {...avatarOf(r.author.name, r.author.kind)} size="m" />
        <button type="button" onClick={() => onSelect(r.rev)} aria-pressed={r.rev === selected}>
          <span className="ti">
            <PersonName handle={r.author.name} display={display(r.author.name)} /> · <span>{REV_KIND_LABEL[r.kind] ?? r.kind}</span>
            {r.ref_rev !== undefined && <> <span>{tx.historyPage.toRev(r.ref_rev)}</span></>}
          </span>
          <span className="me c2">
            {t.revisionN(r.rev)}
            {r.message ? ` · ${r.message}` : ''}
          </span>
        </button>
        <span className="ag" title={isoTitle(r.created_at)}>
          {r.rev === doc.rev ? <Tag tone="ok">{tx.historyPage.currentBadge}</Tag> : whenWithClock(r.created_at)}
        </span>
        {(r.purged || r.attention) && (
          <span className="acts">
            {r.purged && <Tag tone="err">{tx.historyPage.purged}</Tag>}
            {r.attention && <Tag tone="warn">{tx.common.attention}</Tag>}
          </span>
        )}
        {r.rev === selected && !r.purged && (
          <div className="acts">
            <ButtonLink to={routes.doc(space, doc.path, r.rev)}>{tx.ui.seeVersion}</ButtonLink>
            {r.rev !== doc.rev && !doc.deleted && (
              <Button variant="danger" aria-expanded={confirm === r.rev} onClick={() => onConfirm(confirm === r.rev ? null : r.rev)}>
                {tx.ui.restoreIt}
              </Button>
            )}
          </div>
        )}
        {confirm === r.rev && r.rev === selected && (
          <div className="confirm">
            <p>{t.restoreAsk(r.rev)}</p>
            <div className="row">
              <Button variant="danger" busy={reverting} onClick={() => onRevert(r.rev)}>
                {tx.historyPage.revertTo(r.rev)}
              </Button>
              <Button variant="quiet" onClick={() => onConfirm(null)}>
                {tx.common.cancel}
              </Button>
            </div>
          </div>
        )}
      </div>
    </li>
  );
  if (summary.total <= 1 && created) {
    return (
      <>
        <p className="psub">{t.once}</p>
        <ul>{revs.map(row)}</ul>
      </>
    );
  }
  return (
    <>
      <p className="psub">
        {t.summary(summary.total, summary.first_at ? shortWhen(summary.first_at) : '')}
        {by ? ` · ${by}` : ''}
      </p>
      <div className="spark" aria-hidden="true">
        {spark.map((w) => (
          <i key={w.week_start} className={cx(freshWeeks.has(w.week_start) && 'new')} style={{ height: `${Math.max(8, Math.round((w.count / Math.max(1, ...spark.map((x) => x.count))) * 100))}%` }} />
        ))}
      </div>
      {fresh.length > 0 && (
        <section aria-labelledby="h-fresh">
          <h3 id="h-fresh" className="sect new">
            {t.newSince(shortWhen(fresh[fresh.length - 1]!.created_at))}
          </h3>
          <ul>{fresh.map(row)}</ul>
        </section>
      )}
      {weeks[0] && (
        <section aria-labelledby="h-latest">
          <h3 id="h-latest" className="sect">
            {fresh.length ? t.week(weekRange(weeks[0].start), [...new Set(weeks[0].revs.map((r) => display(r.author.name)))].slice(0, 3).join(', ')) : t.latest}
          </h3>
          <ul>{weeks[0].revs.map(row)}</ul>
        </section>
      )}
      {weeks.length > 1 && (
        <section aria-labelledby="h-earlier">
          <h3 id="h-earlier" className="sect">
            {t.earlier}
          </h3>
          {weeks.slice(1).map((w) => {
            const expanded = open.has(w.start);
            const who = [...new Set(w.revs.map((r) => display(r.author.name)))].slice(0, 3).join(', ');
            return (
              <div key={w.start}>
                <button
                  type="button"
                  className="wk"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpen((s) => {
                      const n = new Set(s);
                      if (n.has(w.start)) n.delete(w.start);
                      else n.add(w.start);
                      return n;
                    })
                  }
                >
                  <Icon name="right" size="sm" />
                  <span className="t1">{t.week(weekRange(w.start), who)}</span>
                  <span className="ag">{t.weekCount(w.revs.length)}</span>
                </button>
                {expanded && <ul aria-label={weekRange(w.start)}>{w.revs.map(row)}</ul>}
              </div>
            );
          })}
        </section>
      )}
      {created && (
        <div className="created">
          <Icon name="plus" size="sm" />
          <span className="t1">{t.created(display(created.author.name))}</span>
          <span className="ag" title={isoTitle(created.created_at)}>
            {shortWhen(created.created_at)}
          </span>
        </div>
      )}
      {more && <p className="more-revs">{t.more(summary.total - revs.length)}</p>}
    </>
  );
}

function RevSelect({ label, revs, value, onChange }: { label: string; revs: RevInfo[]; value: number | undefined; onChange: (rev: number) => void }) {
  return (
    <Select aria-label={label} value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))}>
      {revs
        .filter((r) => !r.purged)
        .map((r) => (
          <option key={r.rev} value={r.rev}>
            rev {r.rev} · {REV_KIND_LABEL[r.kind] ?? r.kind}
          </option>
        ))}
    </Select>
  );
}

