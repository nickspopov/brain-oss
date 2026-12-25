// The open space in Library (spec §2.1 `/s/:space`, §7 Space and Agent home): head, three stats, Changed lately,
// Unsorted (homes, for curators), and everything in it (Folders · A–Z · Newest).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { api } from '../../api/client';
import type { Home, UnsortedItem } from '../../api/library';
import type { DocInfo, SpaceInfo } from '../../api/types';
import { Notice } from '../../components/DocActions';
import { Tree } from '../../components/Tree';
import { UploadForm } from '../../components/UploadForm';
import { tx } from '../../i18n';
import { invalidateSpace, pathProblem, requestIdFor } from '../../lib/edit';
import { baseName } from '../../lib/format';
import { useDisplayOf } from '../../lib/names';
import { routes } from '../../lib/routes';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { errorText, InlineError } from '../../ui/InlineError';
import { SectionHeader } from '../../ui/SectionHeader';
import { Segmented } from '../../ui/Segmented';
import { Skeleton } from '../../ui/Skeleton';
import { Stats } from '../../ui/Stat';
import { TreeRow } from '../../ui/TreeRow';
import { DropUpload } from './DropUpload';
import { SpaceHead } from './SpaceHead';
import { isoTitle, shortWhen, whenWithClock } from './time';

const t = tx.library.space;
const WEEK = 7 * 86_400_000;
const MONTH = 30 * 86_400_000;

type Order = 'folders' | 'az' | 'newest';

export function SpacePane({
  info,
  home,
  isAdmin,
  pinsAvailable,
  unsorted,
}: {
  info: SpaceInfo;
  home: Home | undefined;
  isAdmin: boolean;
  pinsAvailable: boolean;
  unsorted: UnsortedItem[] | undefined;
}) {
  const space = info.slug;
  const [upload, setUpload] = useState(false);
  const display = useDisplayOf();
  const activity = useQuery({ queryKey: ['activity', { space, pane: true }], queryFn: () => api.activity({ space, limit: 100 }), retry: false });
  const name = home ? tx.library.list.homeOf(home.name) : info.name;
  const now = Date.now();

  // Changed lately: the newest change per document within 30 days (spec §7: hidden when nothing changed).
  const changed = useMemo(() => {
    const seen = new Set<string>();
    const out: { id: string; path: string; title: string; who: string; at: string }[] = [];
    for (const it of activity.data?.items ?? []) {
      if (seen.has(it.doc.id) || now - new Date(it.created_at).getTime() > MONTH) continue;
      seen.add(it.doc.id);
      out.push({ id: it.doc.id, path: it.doc.path, title: it.doc.title, who: display(it.author.name), at: it.created_at });
    }
    return out;
  }, [activity.data, now, display]);

  // Dropped files go to the top of the space (the folder this pane shows), for callers who write directly.
  const droppable = (info.role === 'write' || info.role === 'admin') && !info.archived;
  return (
    <DropUpload className="lib-main" enabled={droppable} space={space} folder="" where={tx.media.spaceRoot(name)}>
      <Notice />
      <SpaceHead info={info} home={home} isAdmin={isAdmin} pinsAvailable={pinsAvailable} onUpload={() => setUpload(true)} />
      <SpaceStats info={info} home={home} changed={changed} activityError={activity.isError} unsorted={unsorted} />
      {upload && (
        <section aria-labelledby="space-upload" className="upload">
          <SectionHeader id="space-upload" label={tx.spacePage.uploadFile} more={<Button variant="quiet" onClick={() => setUpload(false)}>{tx.common.close}</Button>} />
          <Card className="box">
            <UploadForm space={space} />
          </Card>
        </section>
      )}
      {home && unsorted && <UnsortedSection space={space} items={unsorted} />}
      {activity.isError ? (
        <section aria-label={t.changedLately}>
          <SectionHeader label={t.changedLately} />
          <InlineError message={t.changedFailed} onRetry={() => void activity.refetch()} />
        </section>
      ) : (
        changed.length > 0 && (
          <section aria-labelledby="changed-h">
            <SectionHeader id="changed-h" label={t.changedLately} more={{ to: routes.activity({ space }), label: tx.shell.activity }} />
            <Card as="ul" className="tree">
              {changed.slice(0, 3).map((c) => (
                <TreeRow key={c.id} to={routes.doc(space, c.path)} title={c.title || baseName(c.path)} path={c.path} meta={<span title={isoTitle(c.at)}>{t.byWhen(c.who, shortWhen(c.at, now))}</span>} />
              ))}
            </Card>
          </section>
        )
      )}
      <Everything space={space} name={name} />
    </DropUpload>
  );
}

function SpaceStats({
  info,
  home,
  changed,
  activityError,
  unsorted,
}: {
  info: SpaceInfo;
  home: Home | undefined;
  changed: { who: string; at: string }[];
  activityError: boolean;
  unsorted: UnsortedItem[] | undefined;
}) {
  const space = info.slug;
  const now = Date.now();
  const last = changed[0];
  const lastTile = { to: routes.activity({ space }), label: t.lastChange, value: activityError ? '—' : last ? t.lastChangeValue(whenWithClock(last.at, now), last.who) : t.lastChangeNone };
  if (home) {
    const oldest = unsorted?.[0];
    const sortTile = unsorted
      ? {
          to: routes.space(space),
          label: t.toSort,
          value: unsorted.length ? t.notesOldest(unsorted.length, oldest!.age_days) : t.nothingToSort,
          warn: !!oldest && oldest.age_days > 14,
        }
      : null;
    return <Stats items={[...(sortTile ? [sortTile] : []), { to: routes.person(home.of), label: t.belongsTo, value: home.name }, lastTile]} />;
  }
  return <SpaceStatsPlain info={info} changed={changed} activityError={activityError} lastTile={lastTile} />;
}

function SpaceStatsPlain({
  info,
  changed,
  activityError,
  lastTile,
}: {
  info: SpaceInfo;
  changed: { who: string; at: string }[];
  activityError: boolean;
  lastTile: { to: string; label: string; value: string };
}) {
  const space = info.slug;
  const now = Date.now();
  // Waiting for you here: open proposals in the space and unresolved messages to you in it.
  const proposals = useQuery({ queryKey: ['proposals', { space, status: 'open', pane: true }], queryFn: () => api.proposalList({ space, status: 'open', limit: 50 }), retry: false });
  const inboxIn = useQuery({ queryKey: ['handoff_inbox', { space, box: 'in' }], queryFn: () => api.handoffInbox({ box: 'in', space }), retry: false, enabled: !!info.inbox });
  const all = useQuery({ queryKey: ['handoff_inbox', { space, box: 'all', include_done: true }], queryFn: () => api.handoffInbox({ box: 'all', space, include_done: true }), retry: false, enabled: !!info.inbox });
  const open = [
    ...(proposals.data?.proposals ?? []).map((p) => p.message || baseName(p.path)),
    ...(inboxIn.data?.messages ?? []).filter((m) => m.resolution === null).map((m) => m.title),
  ];
  const waiting = { to: routes.today(), label: t.waiting, value: open.length === 0 ? t.waitingNone : open.length === 1 ? open[0]! : t.waitingN(open.length) };
  const week = changed.filter((c) => now - new Date(c.at).getTime() <= WEEK);
  const who = [...new Set(week.map((c) => c.who))];
  const whoText = who.length <= 2 ? who.join(' and ') : `${who.slice(0, 2).join(', ')} and ${who.length - 2} more`;
  const changedTile = { to: routes.activity({ space }), label: t.changed, value: activityError ? '—' : week.length ? t.changedBy(week.length, whoText) : t.changedNone };
  let third = lastTile;
  if (info.inbox && all.data) {
    const threads = new Map<string, boolean>();
    for (const m of all.data.messages) threads.set(m.thread_id, (threads.get(m.thread_id) ?? false) || m.resolution === null);
    const openN = [...threads.values()].filter(Boolean).length;
    third = { to: routes.spaceConversations(space), label: t.conversations, value: t.conversationsValue(openN, threads.size - openN) };
  }
  return <Stats items={[waiting, changedTile, third]} />;
}

/** Unsorted notes of a home, oldest first, each with Move… (spec §4 TreeRow with an action; §7 “Nothing to sort”). */
function UnsortedSection({ space, items }: { space: string; items: UnsortedItem[] }) {
  const qc = useQueryClient();
  const [moving, setMoving] = useState<UnsortedItem | null>(null);
  const [to, setTo] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const idFor = useMemo(() => requestIdFor(), []);
  const move = useMutation({
    mutationFn: (v: { item: UnsortedItem; to: string }) => {
      const input = { space, path: v.item.path, to_path: v.to, message: tx.docActions.moveMessage(v.to) };
      return idFor.run(input, (request_id) => api.move({ ...input, request_id }));
    },
    onSuccess: async (res) => {
      setDone(t.moved(res.doc.path));
      setMoving(null);
      await Promise.all([invalidateSpace(qc, space), qc.invalidateQueries({ queryKey: ['library', 'unsorted'] })]);
    },
  });
  return (
    <section aria-labelledby="unsorted-h">
      <SectionHeader id="unsorted-h" label={t.unsorted} count={items.length} more={items.length ? <span className="note">{t.unsortedNote}</span> : undefined} />
      {items.length === 0 ? (
        <p className="dim">{t.nothingToSort}</p>
      ) : (
        <Card as="ul" className="tree">
          {items.map((it) => (
            <TreeRow
              key={it.id}
              to={routes.doc(space, it.path)}
              title={it.title || baseName(it.path)}
              path={it.path}
              meta={<span className={it.age_days > 14 ? 'warn-t' : undefined}>{`${it.age_days} d`}</span>}
              action={
                <Button
                  icon="arrow"
                  aria-label={`${t.move} ${it.title}`}
                  onClick={() => {
                    setMoving(it);
                    setTo(it.path.replace(/^unsorted\//, ''));
                    setProblem(null);
                    setDone(null);
                  }}
                >
                  {t.move}
                </Button>
              }
            />
          ))}
          {moving && (
            <li>
              <form
                className="sorting"
                aria-label={t.moveTo(moving.title)}
                onSubmit={(e) => {
                  e.preventDefault();
                  const p = pathProblem(to) ?? (to === moving.path ? tx.docActions.pathUnchanged : null);
                  setProblem(p);
                  if (!p) move.mutate({ item: moving, to });
                }}
              >
                <p>{t.moveTo(moving.title)}</p>
                <label className="field">
                  <span className="sr-only">{t.moveLabel}</span>
                  <input value={to} onChange={(e) => setTo(e.target.value)} aria-label={t.moveLabel} />
                </label>
                <Button type="submit" variant="primary" busy={move.isPending}>
                  {t.moveButton}
                </Button>
                <Button variant="quiet" onClick={() => setMoving(null)}>
                  {tx.common.cancel}
                </Button>
                {problem && <p className="warn-t">{problem}</p>}
                {move.isError && <InlineError message={errorText(move.error)} />}
              </form>
            </li>
          )}
        </Card>
      )}
      {done && (
        <p role="status" className="dim">
          {done}
        </p>
      )}
    </section>
  );
}

/** Everything in the space: the folder tree, or every document A–Z or newest first. */
function Everything({ space, name }: { space: string; name: string }) {
  const [order, setOrder] = useState<Order>('folders');
  const display = useDisplayOf();
  const flat = useQuery({
    queryKey: ['list', space, '', 'flat'],
    queryFn: () => api.list({ space, depth: 5, include_messages: false, limit: 500 }),
    retry: false,
  });
  const docs = (flat.data?.entries ?? []).filter((e): e is DocInfo & { type: 'doc' } => e.type === 'doc');
  const sorted =
    order === 'az'
      ? [...docs].sort((a, b) => (a.title || a.path).localeCompare(b.title || b.path, tx.locale))
      : [...docs].sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
  return (
    <section aria-labelledby="everything-h">
      <SectionHeader
        id="everything-h"
        label={t.everything(name)}
        count={flat.data ? docs.length : undefined}
        more={
          <span style={{ marginLeft: 'auto' }}>
            <Segmented
              label={t.view}
              value={order}
              onChange={setOrder}
              options={[
                { value: 'folders', label: t.folders },
                { value: 'az', label: t.az },
                { value: 'newest', label: t.newest },
              ]}
            />
          </span>
        }
      />
      <div role="region" aria-label={tx.spacePage.contents}>
        {order === 'folders' ? (
          <Tree space={space} label={tx.tree.label(name)} />
        ) : flat.isPending ? (
          <Skeleton rows={4} label={t.loading} />
        ) : flat.isError ? (
          <InlineError message={t.treeFailed} onRetry={() => void flat.refetch()} />
        ) : sorted.length === 0 ? (
          <p className="dim">{t.empty}</p>
        ) : (
          <Card as="ul" className="tree" aria-label={tx.tree.label(name)}>
            {sorted.map((d) => (
              <TreeRow
                key={d.id}
                to={routes.doc(space, d.path)}
                title={d.title || baseName(d.path)}
                path={d.path}
                quiet={baseName(d.path) === 'AGENTS.md'}
                meta={<span title={isoTitle(d.updated_at)}>{t.byWhen(display(d.author.name), shortWhen(d.updated_at))}</span>}
              />
            ))}
          </Card>
        )}
      </div>
    </section>
  );
}
