// A proposal with its full diff and the decision (the v0.4.1 proposal page, rebuilt on the tokens), and the list of
// proposals by status. Today decides in place (≤ 6 changed lines inline); "Open document" comes here. Spec §2.2: once
// Read shows `?proposal=` (W8) /proposals/:id redirects there and Read mounts <ProposalReview>; the list serves
// All activity's `kind=proposals` until W9 builds it.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { ApiError, api } from '../../api/client';
import type { ConflictCurrent, Proposal, ProposalGetOut, SessionPrincipal } from '../../api/types';
import { tx } from '../../i18n';
import { invalidateSpace, requestIdFor } from '../../lib/edit';
import { baseName, formatSize, formatTime } from '../../lib/format';
import { splitFrontmatter } from '../../lib/frontmatter';
import { useSpaceNames } from '../../lib/names';
import { routes } from '../../lib/routes';
import { useSession } from '../../session';
import { AuthorLine } from '../../ui/AuthorLine';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { DiffView } from '../../ui/InlineDiff';
import { ErrorView, errorText, InlineError, Spinner } from '../../ui/InlineError';
import { PageHead } from '../../ui/PageHead';
import { Path } from '../../ui/Path';
import { Pill, Pills } from '../../ui/Pill';
import { Scroller } from '../../ui/Scroller';
import { Select } from '../../ui/Select';
import { Tag, type TagTone } from '../../ui/Tag';
import { useTopBar } from '../../ui/TopBar';
import { isRulesFile } from './rows';
import './today.css';

const tp = tx.proposalsPage;
const STATUS_LABEL: Record<Proposal['status'], string> = tx.feed.status;
const STATUS_TONE: Record<Proposal['status'], TagTone> = { open: 'warn', accepted: 'ok', rejected: 'err', withdrawn: 'neutral' };

export type ProposalStatusFilter = Proposal['status'] | 'all';

export function proposalFilterFromParams(p: URLSearchParams): { status: ProposalStatusFilter; space?: string; mine: boolean } {
  const raw = p.get('status');
  const status: ProposalStatusFilter = raw === 'accepted' || raw === 'rejected' || raw === 'withdrawn' || raw === 'all' ? raw : 'open';
  const space = p.get('space')?.trim();
  return { status, ...(space ? { space } : {}), mine: p.get('mine') === '1' };
}

/** Refusals that are certain in advance (the server decides; the UI only explains). */
export function acceptBlocker(p: Proposal, me: { name: string; kind: string }): string | null {
  if (p.status !== 'open') return tx.feed.alreadyDecided;
  if (p.author.name === me.name) return tx.feed.ownProposal;
  if (p.human_required && me.kind !== 'human') return tx.feed.humanOnly;
  return null;
}

/** A `conflict` answer to accepting: the head moved on; accepting is only possible over the revision seen. */
export function staleHead(err: unknown): ConflictCurrent | null {
  if (!(err instanceof ApiError) || err.code !== 'conflict') return null;
  const cur = err.details?.current as ConflictCurrent | undefined;
  return cur && typeof cur.rev === 'number' ? cur : null;
}

const STATUS_TABS: [ProposalStatusFilter, string][] = [
  ['open', tp.tabs.open],
  ['accepted', tp.tabs.accepted],
  ['rejected', tp.tabs.rejected],
  ['withdrawn', tp.tabs.withdrawn],
  ['all', tp.tabs.all],
];

/** Proposals by status (All activity's `kind=proposals&status=…`; the open ones wait on Today). */
export function ProposalHistory() {
  const [params, setParams] = useSearchParams();
  const fromUrl = proposalFilterFromParams(params);
  const [f, setF] = useState(fromUrl);
  const urlKey = params.toString();
  const [seenKey, setSeenKey] = useState(urlKey);
  if (seenKey !== urlKey) {
    setSeenKey(urlKey);
    setF(fromUrl);
  }
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  const spaceName = useSpaceNames();
  const set = (patch: Partial<typeof f>) => {
    const n = { ...f, ...patch };
    setF(n);
    // `status` always stays in the address (also `open`): App.tsx shows this list for kind=proposals with a status, and
    // All activity's own Proposals filter without one (W9).
    const p = new URLSearchParams({ kind: 'proposals', status: n.status });
    if (n.space) p.set('space', n.space);
    if (n.mine) p.set('mine', '1');
    setParams(p, { replace: true });
  };
  const q = useInfiniteQuery({
    queryKey: ['proposals', f.status, f.space ?? null, f.mine],
    queryFn: ({ pageParam }) =>
      api.proposalList({
        ...(f.status !== 'all' ? { status: f.status } : {}),
        ...(f.space ? { space: f.space } : {}),
        ...(f.mine ? { mine: true } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
        limit: 50,
      }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor,
  });
  const items = useMemo(() => q.data?.pages.flatMap((p) => p.proposals) ?? [], [q.data]);
  useTopBar({ crumbs: [{ label: tx.shell.allActivity, to: routes.activity() }, { label: tx.today.proposalHistory }] }, []);

  return (
    <div className="lpage">
      <PageHead title={tp.title} />
      <Pills label={tp.statusNav}>
        {STATUS_TABS.map(([s, label]) => (
          <Pill key={s} on={f.status === s} onClick={() => set({ status: s })}>
            {label}
          </Pill>
        ))}
      </Pills>
      <div className="prop-filters">
        <label htmlFor="prop-space">{tx.common.space}</label>
        <Select id="prop-space" value={f.space ?? ''} onChange={(e) => set({ space: e.target.value || undefined })}>
          <option value="">{tx.common.all}</option>
          {spaces.data?.spaces
            .filter((s) => !s.archived || s.slug === f.space)
            .map((s) => (
              <option key={s.slug} value={s.slug}>
                {s.name}
              </option>
            ))}
        </Select>
        <label className="prop-check">
          <input type="checkbox" checked={f.mine} onChange={(e) => set({ mine: e.target.checked })} />
          {tp.onlyMine}
        </label>
      </div>
      <p className="prop-hint">{tp.visibility}</p>
      {q.isPending && <Spinner />}
      {q.isError && <ErrorView error={q.error} />}
      {q.data && items.length === 0 && <p className="today-empty">{f.status === 'open' ? tp.queueEmpty : tp.none}</p>}
      {items.length > 0 && (
        <Card as="ul" flush>
          {items.map((p) => (
            <li key={p.id}>
              <Link to={routes.proposal(p.id)} className="prop-row">
                <span className="prop-tags">
                  <Tag tone={STATUS_TONE[p.status]}>{STATUS_LABEL[p.status]}</Tag>
                  {p.human_required && <Tag tone="warn">{tp.humanOnly}</Tag>}
                  {p.base_rev === 0 && <Tag>{tx.common.newDocument}</Tag>}
                  <span className="dim t1" title={p.space}>
                    {spaceName(p.space)}
                  </span>
                </span>
                <span className="prop-path">{p.path}</span>
                {p.message && <span className="prop-msg">{p.message}</span>}
                <span className="prop-meta">
                  <AuthorLine author={p.author} trust />
                  <time dateTime={p.created_at}>{formatTime(p.created_at)}</time>
                </span>
              </Link>
            </li>
          ))}
        </Card>
      )}
      {q.hasNextPage && (
        <div>
          <Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            {tx.common.showMore}
          </Button>
        </div>
      )}
    </div>
  );
}

async function invalidateProposals(qc: QueryClient, p: Proposal): Promise<void> {
  await Promise.all([
    qc.invalidateQueries({ queryKey: ['proposals'] }),
    qc.invalidateQueries({ queryKey: ['proposal', p.id] }),
    qc.invalidateQueries({ queryKey: ['activity'] }),
    qc.invalidateQueries({ queryKey: ['today'] }),
    invalidateSpace(qc, p.space),
  ]);
}

/** /proposals/:id (until Read shows `?proposal=`). */
export function ProposalPage() {
  const { id = '' } = useParams();
  const session = useSession();
  const q = useQuery({ queryKey: ['proposal', id], queryFn: () => api.proposalGet(id) });
  if (q.isPending || session.isPending) return <Spinner />;
  if (q.isError) return <ErrorView error={q.error} />;
  if (!session.data) return null;
  return <ProposalReview key={id} data={q.data} me={session.data} />;
}

/** The heading a text opens with: the title of a document that does not exist yet. */
const headingOf = (text: string): string | undefined => /^\s*#[ \t]+(.+)/.exec(splitFrontmatter(text).body)?.[1]?.trim();

export function ProposalReview({ data, me }: { data: ProposalGetOut; me: SessionPrincipal }) {
  const qc = useQueryClient();
  const p = data.proposal;
  const [note, setNote] = useState('');
  /** The head revision the human saw and is ready to accept on top of. */
  const [overRev, setOverRev] = useState<number | null>(null);
  const idFor = useMemo(() => requestIdFor(), []);
  const open = p.status === 'open';
  const rules = isRulesFile(p.path);
  const mine = p.author.name === me.name;
  const blocker = acceptBlocker(p, me);
  const spaceName = useSpaceNames();

  // The document's head: its title, and its revision to explicitly accept a stale proposal on top of it.
  const head = useQuery({
    queryKey: ['read', p.space, p.doc_id ?? '', 'head', 'meta', 'proposal', data.stale],
    queryFn: () => api.read({ id: p.doc_id!, format: 'meta' }),
    enabled: p.doc_id !== undefined,
  });
  const title = head.data?.doc.title || headingOf(data.content) || baseName(p.path);
  useTopBar({ crumbs: [{ label: tx.today.title, to: routes.today({ only: 'proposals' }) }, { label: title }], back: routes.today({ only: 'proposals' }) }, [title]);
  const headRev = head.data?.doc.rev;

  const decide = useMutation({
    mutationFn: (input: { decision: 'accept' | 'reject'; expected_rev?: number }) => {
      const body = { id: p.id, ...input, ...(rules && input.decision === 'accept' ? { rules_reviewed: true as const } : {}), ...(note.trim() ? { note: note.trim() } : {}) };
      return idFor.run(body, (request_id) => api.proposalDecide({ ...body, request_id }));
    },
    onSuccess: async () => {
      setOverRev(null);
      await invalidateProposals(qc, p);
    },
    onError: async (err) => {
      // The head moved on: show a fresh diff and offer to accept on top of the new revision.
      const cur = staleHead(err);
      if (cur) {
        setOverRev(cur.rev);
        await qc.invalidateQueries({ queryKey: ['proposal', p.id] });
      }
    },
  });
  const withdraw = useMutation({
    mutationFn: () => {
      const body = { id: p.id };
      return idFor.run({ ...body, withdraw: true }, (request_id) => api.proposalWithdraw({ ...body, request_id }));
    },
    onSuccess: () => invalidateProposals(qc, p),
  });

  const proposedText = (
    <Scroller code>
      <pre aria-label={tp.proposedText} className="prop-diff">
        {data.content}
      </pre>
    </Scroller>
  );
  const staleRev = overRev ?? (data.stale ? headRev : undefined);
  const busy = decide.isPending || withdraw.isPending;

  return (
    <div className="lpage doc prop">
      <header className="prop-head">
        <div className="prop-tags">
          <Tag tone={STATUS_TONE[p.status]}>{STATUS_LABEL[p.status]}</Tag>
          {p.human_required && (
            <Tag tone="warn" title={tp.humanRequiredTitle}>
              {tp.humanRequired}
            </Tag>
          )}
          {p.base_rev === 0 ? <Tag>{tx.common.newDocument}</Tag> : <Tag>{tp.basedOn(p.base_rev)}</Tag>}
        </div>
        <h1 className="prop-title">
          {p.doc_id ? <Link to={routes.doc(p.space, p.path)}>{title}</Link> : title}
        </h1>
        <div className="prop-where">
          <Link to={routes.space(p.space)} className="link" title={p.space}>
            {spaceName(p.space)}
          </Link>
          <Path path={p.path} />
        </div>
        <div className="prop-meta">
          <AuthorLine author={p.author} trust />
          <time dateTime={p.created_at}>{formatTime(p.created_at)}</time>
          <span>{formatSize(p.size)}</span>
        </div>
        {p.message && <p className="prop-msg">{p.message}</p>}
        {p.decided_by && (
          <p className="prop-meta">
            {tp.decision}
            <AuthorLine author={p.decided_by} trust />
            {p.decided_at && <> · {formatTime(p.decided_at)}</>}
            {p.result_rev !== undefined && <>{tp.resultRev(p.result_rev)}</>}
            {p.decision_note && <span className="prop-block">{tp.comment(p.decision_note)}</span>}
          </p>
        )}
      </header>

      {open && (data.stale || overRev !== null) && <Banner icon="alert">{tp.stale(staleRev, p.base_rev)}</Banner>}

      <section aria-labelledby="prop-diff" className="prop-section">
        <h2 id="prop-diff" className="prop-h2">
          {p.doc_id ? tp.diffTitle : tp.newDocText}
        </h2>
        {data.diff_truncated ? <p className="today-empty">{tp.diffTooBig}</p> : <DiffView diff={data.diff} label={tp.diffLabel} whole={rules} />}
        {rules ? (
          <>
            <p className="prop-hint">{tp.rulesText}</p>
            {proposedText}
          </>
        ) : (
          <details>
            <summary className="prop-summary">{tp.fullText}</summary>
            {proposedText}
          </details>
        )}
        <p className="prop-hint">{tp.dataNotInstruction}</p>
      </section>

      {decide.isError && !staleHead(decide.error) && <InlineError message={errorText(decide.error)} />}
      {withdraw.isError && <InlineError message={errorText(withdraw.error)} />}
      {decide.isSuccess && (
        <p role="status" className="prop-ok">
          {decide.data.proposal.status === 'accepted' ? tp.accepted(decide.data.doc?.rev ?? decide.data.proposal.result_rev ?? '') : tp.rejected}
        </p>
      )}

      {open && (
        <Card as="section" aria-label={tp.decisionGroup} className="prop-decide">
          {mine ? (
            <div className="prop-acts">
              <span className="prop-hint">{tp.yours}</span>
              <Button disabled={busy} onClick={() => withdraw.mutate()}>
                {tp.withdraw}
              </Button>
            </div>
          ) : (
            <>
              <label htmlFor="prop-note" className="sr-only">
                {tp.commentToAuthor}
              </label>
              <input id="prop-note" className="inp" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder={tp.commentPlaceholder} />
              {blocker && <p className="prop-hint">{blocker}</p>}
              <div className="prop-acts">
                {staleRev !== undefined ? (
                  <Button variant="primary" icon="check" disabled={busy || blocker !== null} onClick={() => decide.mutate({ decision: 'accept', expected_rev: staleRev })}>
                    {tp.acceptOver(staleRev)}
                  </Button>
                ) : (
                  <Button variant="primary" icon="check" disabled={busy || blocker !== null || (data.stale && p.doc_id !== undefined && head.isPending)} onClick={() => decide.mutate({ decision: 'accept' })}>
                    {tp.accept}
                  </Button>
                )}
                <Button variant="danger" icon="x" disabled={busy} onClick={() => decide.mutate({ decision: 'reject' })}>
                  {tp.reject}
                </Button>
              </div>
            </>
          )}
        </Card>
      )}
    </div>
  );
}
