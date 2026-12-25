// Read (spec §2.1 `/s/:space/d/*`, §4 DocRail/Path/Prose/Scroller/Banner, §7 Read, §8 phone): the text first, one meta
// line, the outline rail with the history summary; `?rev=` shows an old revision, `?proposal=` a proposal as a diff
// over the document. Metadata is read first (`format: "meta"`), the body only for text.
import './read.css';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api, rawUrl } from '../../api/client';
import { historyAll, readDoc, type HistorySummary, type ReadMarked } from '../../api/library';
import type { DocInfo, RevInfo } from '../../api/types';
import type { TaskItem } from '../../lib/markdown';
import { DocPanels, DocToolbar, Notice, RevertButton, type DocPanel } from '../../components/DocActions';
import { Rendered, type TaskToggle } from '../../components/Markdown';
import { tx } from '../../i18n';
import { formatSize, formatTime, formatUntil, baseName, KIND_LABEL } from '../../lib/format';
import { splitFrontmatter } from '../../lib/frontmatter';
import { asConflict, invalidateSpace, requestIdFor } from '../../lib/edit';
import { renderDocument, setTask } from '../../lib/markdown';
import { useAvatarOf, useDisplayOf } from '../../lib/names';
import { routes } from '../../lib/routes';
import { Avatar } from '../../ui/Avatar';
import { Banner } from '../../ui/Banner';
import { Button, ButtonLink } from '../../ui/Button';
import { DocRail } from '../../ui/DocRail';
import { Icon } from '../../ui/Icon';
import { DiffView } from '../../ui/InlineDiff';
import { errorText, InlineError, NotFound } from '../../ui/InlineError';
import { Path } from '../../ui/Path';
import { Skeleton } from '../../ui/Skeleton';
import { Tag, TrustBadge } from '../../ui/Tag';
import { useTopBar } from '../../ui/TopBar';
import { PHONE_QUERY, useMedia } from '../../ui/useMedia';
import { LibraryPage } from '../library/LibraryPage';
import { isoTitle, shortWhen, whenWithClock } from '../library/time';
import { FileView, useFileMedia } from './FileView';

const t = tx.library.read;

/** How much of the body the UI asks for at a time; beyond that, a download is offered. */
export const UI_MAX_BYTES = 1024 * 1024;

export function parseRev(v: string | null): number | undefined {
  if (v === null || !/^\d{1,9}$/.test(v)) return undefined;
  const n = Number(v);
  return n >= 1 ? n : undefined;
}

/** The history of a document with its summary (shared by Read's rail and the History panel). */
export function useHistoryAll(space: string, path: string, enabled = true) {
  return useQuery({ queryKey: ['history-all', space, path], queryFn: () => historyAll({ space, path }), enabled, retry: false });
}

/** Crumbs of a document: Library › space › its folder › title (names, never slugs). */
export function docCrumbs(space: string, spaceName: string | undefined, path: string, title: string, extra?: string) {
  const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  return [
    { label: tx.shell.library, to: routes.library() },
    { label: spaceName ?? space, to: routes.space(space) },
    ...(folder ? [{ label: baseName(folder), to: routes.doc(space, folder) }] : []),
    ...(extra ? [{ label: title, to: routes.doc(space, path) }, { label: extra }] : [{ label: title }]),
  ];
}

const metaQuery = (space: string, path: string, rev: number | undefined) => ({
  queryKey: ['read', space, path, rev ?? 'head', 'meta'],
  queryFn: () => readDoc({ space, path, ...(rev !== undefined ? { rev } : {}), format: 'meta' as const }),
});

export function ReadPage() {
  const params = useParams();
  const space = params.space ?? '';
  const path = params['*'] ?? '';
  const [search] = useSearchParams();
  const rev = parseRev(search.get('rev'));
  const missing = useQuery(metaQuery(space, path, rev)).isError;
  return missing ? <FolderOrNotFound space={space} path={path.replace(/\/+$/, '')} /> : <DocumentPage space={space} path={path} rev={rev} />;
}

/**
 * No document at this address: the Library at that folder when the reader sees something in it (`list` has no folder
 * otherwise, exactly as for one that does not exist), else not found.
 */
function FolderOrNotFound({ space, path }: { space: string; path: string }) {
  const q = useQuery({ queryKey: ['list', space, path, 'exists'], queryFn: () => api.list({ space, ...(path ? { path } : {}), limit: 1 }), retry: false });
  if (q.isPending) return <Skeleton rows={6} label={t.loading} />;
  return q.data?.entries.length ? <LibraryPage space={space} folder={path} /> : <NotFound />;
}

function DocumentPage({ space, path, rev }: { space: string; path: string; rev: number | undefined }) {
  const [search] = useSearchParams();
  const proposalId = search.get('proposal');
  const ref = { space, path, ...(rev !== undefined ? { rev } : {}) };
  const phone = useMedia(PHONE_QUERY);
  const [panel, setPanel] = useState<DocPanel>(null);

  const meta = useQuery(metaQuery(space, path, rev));
  const isText = meta.data?.doc.kind === 'text';
  const body = useQuery({
    queryKey: ['read', space, path, rev ?? 'head', 'full'],
    queryFn: () => readDoc({ ...ref, format: 'full', max_bytes: UI_MAX_BYTES }),
    enabled: isText,
  });
  const hist = useHistoryAll(space, path, meta.isSuccess);
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const spaceName = spaces.data?.spaces.find((s) => s.slug === space)?.name;
  const doc = (body.data ?? meta.data)?.doc;
  const old = rev !== undefined && doc !== undefined && rev !== doc.rev;

  useTopBar(
    doc
      ? {
          crumbs: docCrumbs(space, spaceName, doc.path, doc.title || baseName(doc.path)),
          title: doc.title || baseName(doc.path),
          back: routes.space(space),
          actions: <DocToolbar space={space} doc={doc} old={old} phone={phone} panel={panel} setPanel={setPanel} />,
        }
      : {},
    [doc?.id, doc?.rev, doc?.path, doc?.title, doc?.deleted, spaceName, old, phone, panel],
  );

  if (!meta.data) return <Skeleton rows={6} label={t.loading} />;
  const data = body.data ?? meta.data;
  const d = data.doc;
  const markdown = d.kind === 'text' && d.mime === 'text/markdown';
  return (
    <ReadBody
      space={space}
      doc={d}
      data={data}
      rev={rev}
      old={old}
      proposalId={proposalId}
      markdown={markdown}
      body={body}
      summary={hist.data?.summary}
      revisions={hist.data?.revisions}
      panel={panel}
      setPanel={setPanel}
    />
  );
}

function ReadBody({
  space,
  doc,
  data,
  rev,
  old,
  proposalId,
  markdown,
  body,
  summary,
  revisions,
  panel,
  setPanel,
}: {
  space: string;
  doc: DocInfo;
  data: ReadMarked;
  rev: number | undefined;
  old: boolean;
  proposalId: string | null;
  markdown: boolean;
  body: { isPending: boolean; isError: boolean; error: unknown; data?: ReadMarked | undefined; refetch: () => unknown };
  summary: HistorySummary | undefined;
  revisions: RevInfo[] | undefined;
  panel: DocPanel;
  setPanel: (p: DocPanel) => void;
}) {
  const display = useDisplayOf();
  const content = body.data?.content ?? '';
  const { frontmatter, text } = useMemo(() => {
    if (!markdown) return { frontmatter: null, text: content };
    const s = splitFrontmatter(content);
    return { frontmatter: s.frontmatter, text: s.body };
  }, [content, markdown]);
  const rendered = useMemo(() => {
    if (!markdown) return null;
    const r = renderDocument(text, { space, docPath: doc.path });
    // A body that opens with the document's own title as an h1 would show the title twice under the display title:
    // that first h1 stays for screen readers and is hidden on screen.
    const first = r.headings[0];
    if (first && first.level === 1 && first.text.trim() === (doc.title || '').trim() && /^\s*<h1 /.test(r.html)) return { ...r, html: r.html.replace('<h1 ', '<h1 class="sr-only" ') };
    return r;
  }, [markdown, text, space, doc.path, doc.title]);
  const tasks = useTaskToggle({
    space,
    doc,
    content,
    bodyStart: content.length - text.length,
    items: rendered?.tasks,
    // Only the live head, read whole, by a reader whose write would commit (not a proposal): `write_route`.
    // Not while an approval is missing: the write would approve the whole text.
    enabled: markdown && !data.rules_pending && rev === undefined && !proposalId && !doc.deleted && body.data?.write_route === 'commit' && body.data.truncated === false,
  });
  const headings = (rendered?.headings ?? []).filter((h) => h.level === 2 || h.level === 3);
  const outline = headings.some((h) => h.level === 2) ? headings.filter((h) => h.level === 2) : headings;
  const r = data.revision;
  // A file's type as shown is the one classified from the shown revision's bytes (shared with FileView's query).
  const media = useFileMedia(space, doc.id, r.rev, doc.kind === 'file');
  // The reader's own task toggle is not news: the read after it would otherwise say "1 new revision since you read it".
  const ownToggle = tasks.saved !== null && data.you_read_rev === tasks.saved.from && doc.rev === tasks.saved.to;
  const newSince =
    !old && !ownToggle && data.you_read_rev !== undefined && (data.new_since_you_read ?? 0) > 0 ? { n: data.new_since_you_read!, rev: data.you_read_rev } : null;
  const historyBlock = <RailHistory space={space} doc={doc} summary={summary} revisions={revisions} />;
  const rail = outline.length > 0 || summary !== undefined;
  return (
    <div className={rail ? 'read' : 'read single'}>
      <article aria-labelledby="doc-title">
        <Notice />
        {old && (
          <Banner icon="clock" action={<RevertButton space={space} doc={doc} toRev={r.rev} />}>
            {tx.doc.oldRevision(r.rev, doc.rev)} <Link className="link" to={routes.doc(space, doc.path)}>{tx.doc.openCurrent}</Link>
          </Banner>
        )}
        {newSince && (
          <Banner icon="clock" action={<ButtonLink to={`${routes.history(space, doc.path)}?since=${newSince.rev}`}>{t.showChanges}</ButtonLink>}>
            {t.newSince(newSince.n, newSince.rev)}
          </Banner>
        )}
        {!old && !proposalId && data.rules_pending && (
          <RulesPending key={`${doc.id} ${data.rules_pending.rev}`} doc={doc} pending={data.rules_pending} source={body.data && !body.data.truncated && body.data.doc.id === doc.id && body.data.revision.rev === data.rules_pending.rev ? content : body.data ? null : undefined} />
        )}
        {proposalId && <ProposalOver id={proposalId} />}
        <h1 id="doc-title" className="display">
          {doc.title || doc.path}
        </h1>
        <MetaLine doc={doc} rev={r} old={old} summary={summary} words={markdown || doc.kind === 'text' ? text : ''} />
        <DocPanels space={space} doc={doc} panel={panel} setPanel={setPanel} />
        {doc.kind === 'file' ? (
          <FileView space={space} doc={doc} rev={r.rev} />
        ) : body.isPending ? (
          <Skeleton rows={6} label={t.loading} />
        ) : body.isError ? (
          <InlineError message={errorText(body.error)} onRetry={() => void body.refetch()} />
        ) : (
          <>
            {body.data?.truncated && (
              <p role="note" className="note-acc">
                {tx.doc.truncated(formatSize(UI_MAX_BYTES))}
              </p>
            )}
            {text.trim() === '' ? (
              <p className="empty">{t.empty}</p>
            ) : rendered ? (
              <Rendered html={rendered.html} className="prose" tasks={tasks.toggle} />
            ) : (
              <div className="prose">
                <div className="scroller code">
                  <div className="in" data-scroll tabIndex={0} role="region" aria-label={t.codeLabel}>
                    <pre>{text}</pre>
                  </div>
                </div>
              </div>
            )}
            {frontmatter !== null && (
              <details className="frontmatter">
                <summary>Frontmatter</summary>
                <pre>{frontmatter}</pre>
              </details>
            )}
          </>
        )}
        <p className="toast" role="status">
          {tasks.toast}
        </p>
        <footer className="doc-foot">
          <Icon name="doc" />
          <Path path={`${space}/${doc.path}`} />
          <a className="dl" href={rawUrl(doc.id, rev)} download>
            <Icon name="arrow" size="sm" />
            {tx.common.download}
          </a>
          <details className="details">
            <summary>{tx.doc.details}</summary>
            <dl>
              <dt>{old ? tx.doc.revisionAuthor : tx.doc.lastEdit}</dt>
              <dd>
                {display((old ? r.author : doc.author).name)} · {KIND_LABEL[(old ? r.author : doc.author).kind] ?? (old ? r.author : doc.author).kind} ·{' '}
                <span title={isoTitle(old ? r.created_at : doc.updated_at)}>{formatTime(old ? r.created_at : doc.updated_at)}</span>
              </dd>
              {(old ? r.approved_by : doc.approved_by) && (
                <>
                  <dt>{tx.doc.approvedBy}</dt>
                  <dd>{display((old ? r.approved_by : doc.approved_by)!.name)}</dd>
                </>
              )}
              {r.message && (
                <>
                  <dt>{tx.doc.message}</dt>
                  <dd>{r.message}</dd>
                </>
              )}
              <dt>{tx.doc.revision}</dt>
              <dd>
                <span className="num">{r.rev}</span>
                {tx.doc.meta(r.rev, r.kind, formatTime(r.created_at), r.via).replace(/^ · revision \d+: /, ' · ')}
              </dd>
              <dt>
                <span title={tx.doc.trustFloorTitle}>{tx.doc.trustFloor}</span>
              </dt>
              <dd>
                <TrustBadge trust={doc.trust_floor} />
              </dd>
              <dt>{tx.doc.size}</dt>
              <dd>
                {formatSize(doc.size)} · {media.data?.mime ?? doc.mime}
              </dd>
              <dt>{t.id}</dt>
              <dd className="mono">{doc.id}</dd>
            </dl>
          </details>
        </footer>
      </article>
      {rail && <DocRail headings={outline.map((h) => ({ id: h.id, text: h.text }))} history={historyBlock} />}
    </div>
  );
}

/**
 * AGENTS.md whose newest revision no space admin has approved: what agents follow meanwhile and, for who can approve it,
 * exactly what approving changes: the diff from the revision in force, or the whole source (the page below folds the
 * frontmatter away). `source`: the complete text of that revision; null = too long, undefined = not loaded.
 */
function RulesPending({ doc, pending: p, source }: { doc: DocInfo; pending: NonNullable<ReadMarked['rules_pending']>; source: string | null | undefined }) {
  const qc = useQueryClient();
  const display = useDisplayOf();
  const idFor = useMemo(() => requestIdFor(), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A diff from a text that nobody approved would leave that text out.
  const changed = p.in_force_rev !== null && !p.in_force_unapproved;
  const diff = useQuery({
    queryKey: ['diff', doc.space, doc.id, p.in_force_rev, p.rev],
    queryFn: () => api.diff({ id: doc.id, from: p.in_force_rev!, to: p.rev }),
    enabled: changed && p.can_approve === true,
  });
  const approve = async () => {
    setBusy(true);
    setError(null);
    const input = { id: doc.id, rev: p.rev, content_hash: doc.content_hash };
    try {
      await idFor.run(input, (request_id) => api.rulesApprove({ ...input, request_id }));
      void qc.invalidateQueries({ queryKey: ['today'] });
    } catch (err) {
      setError(asConflict(err) ? t.approveStale : t.approveFailed(errorText(err)));
    }
    await invalidateSpace(qc, doc.space);
    setBusy(false);
  };
  const patch = diff.data && !diff.data.truncated ? diff.data.diff : undefined;
  const settled = !changed || diff.isError || diff.data !== undefined;
  const shown = patch !== undefined || (settled && typeof source === 'string');
  return (
    <>
      <Banner
        icon="clock"
        action={
          p.can_approve && shown ? (
            <Button icon="check" busy={busy} disabled={busy} onClick={() => void approve()}>
              {t.approveRules}
            </Button>
          ) : undefined
        }
      >
        {p.in_force_rev === p.rev ? t.rulesUnapproved : t.rulesNotInForce(p.rev, display(p.author.name), p.in_force_rev)}
      </Banner>
      {error && <InlineError message={error} />}
      {p.can_approve &&
        (patch !== undefined ? (
          <section aria-label={t.rulesDiff}>
            <p className="dim">{t.rulesDiff}</p>
            <DiffView diff={patch} label={t.rulesDiff} whole />
          </section>
        ) : settled && typeof source === 'string' ? (
          <section className="prose" aria-label={t.rulesSource}>
            <p className="dim">{t.rulesSource}</p>
            <div className="scroller code">
              <div className="in" data-scroll tabIndex={0} role="region" aria-label={t.codeLabel}>
                <pre>{source}</pre>
              </div>
            </div>
          </section>
        ) : settled && source === null ? (
          <p className="note-acc">{t.rulesTooLong}</p>
        ) : null)}
    </>
  );
}

/**
 * Task-list checkboxes of the Read page: a toggle is an ordinary `write` of the whole text with exactly one marker
 * flipped (by its source offset), `expected_rev` of the text on screen and a short message. A conflict reloads the
 * document; any failure puts the box back and says why in a short toast.
 */
function useTaskToggle({
  space,
  doc,
  content,
  bodyStart,
  items,
  enabled,
}: {
  space: string;
  doc: DocInfo;
  content: string;
  bodyStart: number;
  items: TaskItem[] | undefined;
  enabled: boolean;
}): { toggle: TaskToggle | undefined; toast: string | null; saved: { from: number; to: number } | null } {
  const qc = useQueryClient();
  const idFor = useMemo(() => requestIdFor(), []);
  const [toast, setToast] = useState<string | null>(null);
  // The last revision this reader made by a toggle, and the one it was made on.
  const [saved, setSaved] = useState<{ from: number; to: number } | null>(null);
  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(timer);
  }, [toast]);
  const toggle = useMemo<TaskToggle | undefined>(() => {
    if (!enabled || !items) return undefined;
    return {
      onToggle: async (index, checked) => {
        const item = items[index];
        const next = item ? setTask(content, bodyStart + item.offset, checked) : null;
        if (!item || next === null) return false;
        setToast(null);
        const input = { space, path: doc.path, content: next, expected_rev: doc.rev, message: t.taskMessage(item.source) };
        try {
          const res = await idFor.run(input, (request_id) => api.write({ ...input, request_id }));
          if (res.status === 'proposed') {
            setToast(t.taskProposed);
            await invalidateSpace(qc, space);
            return false;
          }
          if (res.doc) setSaved({ from: doc.rev, to: res.doc.rev });
          await invalidateSpace(qc, space);
          return true;
        } catch (err) {
          if (asConflict(err)) {
            setToast(t.taskConflict);
            await invalidateSpace(qc, space);
          } else setToast(t.taskFailed(errorText(err)));
          return false;
        }
      },
    };
  }, [enabled, items, content, bodyStart, space, doc.path, doc.rev, idFor, qc]);
  return { toggle, toast, saved };
}

/** One meta line: who wrote it · when · revisions · reading time; tags, TTL and the trash state as tags. */
function MetaLine({ doc, rev, old, summary, words }: { doc: DocInfo; rev: RevInfo; old: boolean; summary: HistorySummary | undefined; words: string }) {
  const display = useDisplayOf();
  const avatarOf = useAvatarOf();
  const author = old ? rev.author : doc.author;
  const top = !old && summary && summary.by_author.length > 1 ? summary.by_author.slice(0, 2).map((a) => a.name) : [author.name];
  const when = old ? rev.created_at : doc.updated_at;
  const minutes = words ? Math.max(1, Math.round(words.split(/\s+/).filter(Boolean).length / 200)) : 0;
  const total = summary?.total ?? doc.rev;
  return (
    <div className="doc-meta">
      <span className="avs" aria-hidden="true">
        {top.map((n) => (
          <Avatar key={n} {...avatarOf(n, n === author.name ? author.kind : undefined)} size="s" />
        ))}
      </span>
      {top.length === 2 ? (
        <span className="who">
          <span title={top[0]}>{display(top[0]!)}</span> and <span title={top[1]}>{display(top[1]!)}</span>
        </span>
      ) : (
        <span className="who" title={top[0]}>
          {display(top[0]!)}
        </span>
      )}
      <span className="sep">·</span>
      <span className="num" title={isoTitle(when)}>
        {(doc.rev > 1 || old ? t.edited : t.created)(whenWithClock(when))}
      </span>
      {!old && total > 1 && (
        <>
          <span className="sep">·</span>
          <span className="num">{t.revisions(total)}</span>
        </>
      )}
      {minutes > 0 && (
        <>
          <span className="sep">·</span>
          <span className="num">{t.minutes(minutes)}</span>
        </>
      )}
      {doc.expires_at && (
        <Tag tone="warn" title={doc.expires_at}>
          {tx.doc.deletes(formatUntil(doc.expires_at))}
        </Tag>
      )}
      {doc.tags?.map((tag) => <Tag key={tag}>#{tag}</Tag>)}
      {doc.deleted && <Tag tone="err">{tx.doc.inTrash}</Tag>}
    </div>
  );
}

/** The rail's History block: “Written once, not edited” or “n revisions since …, by …” and the way to History. */
function RailHistory({ space, doc, summary, revisions }: { space: string; doc: DocInfo; summary: HistorySummary | undefined; revisions: RevInfo[] | undefined }) {
  const display = useDisplayOf();
  if (!summary) return null;
  const first = revisions?.[revisions.length - 1];
  const once = summary.total <= 1;
  const by = summary.by_author
    .slice(0, 3)
    .map((a) => `${display(a.name)} ${a.count}`)
    .join(', ');
  return (
    <div className="hist">
      <Icon name="clock" size="sm" />
      <span className="b">
        <span className="ti">{once ? t.historyOnce : t.historyMany(summary.total, summary.first_at ? shortWhen(summary.first_at) : '')}</span>
        <span className="me">{once ? (first ? `${display(first.author.name)} · ${whenWithClock(first.created_at)}` : '') : t.historyBy(by)}</span>
        {!once && <Link to={routes.history(space, doc.path)}>{t.openHistory}</Link>}
      </span>
    </div>
  );
}

/** `?proposal=`: the proposal as a diff over the current text, with the way to decide it. */
function ProposalOver({ id }: { id: string }) {
  const display = useDisplayOf();
  const q = useQuery({ queryKey: ['proposal', id], queryFn: () => api.proposalGet(id), retry: false });
  if (q.isPending) return <Skeleton rows={2} label={t.loading} />;
  if (q.isError) return <InlineError message={t.proposalFailed} onRetry={() => void q.refetch()} />;
  const p = q.data.proposal;
  return (
    <div className="panelbox">
      <Banner icon="pencil" action={<ButtonLink to={routes.proposal(p.id)}>{t.proposalOpen}</ButtonLink>}>
        {t.proposal(display(p.author.name))} {p.message}
      </Banner>
      {q.data.diff && <DiffView diff={q.data.diff} label={t.proposalDiff} />}
    </div>
  );
}
