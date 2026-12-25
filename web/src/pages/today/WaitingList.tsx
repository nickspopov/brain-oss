// The waiting list (spec §6.2–6.4, §4 WaitingRow): rows in the server's order, folded (buckets 1–3 at most 20, the old
// bucket at most 5, "Show more" for the next page), acts in place (Reply, Done, Accept, Reject with a note), a receipt
// for 10 s after an act, and the keys j/k · Enter · r · e · a · x · Esc (§2.3).
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, api } from '../../api/client';
import type { TodayItem } from '../../api/today';
import { tx } from '../../i18n';
import { requestIdFor, type RequestIds } from '../../lib/edit';
import { useDisplayOf } from '../../lib/names';
import { Button } from '../../ui/Button';
import { errorText } from '../../ui/InlineError';
import { WaitingReceipt, WaitingSubhead } from '../../ui/WaitingRow';
import { canAcceptHere, openMessage, openProposal, openTo, showsRulesChange, TodayRow, type RowActs, type RowState } from './rows';

const t = tx.today;
export const TOP_MAX = 20;
export const OLD_MAX = 5;
export const RECEIPT_MS = 10_000;

interface Receipt {
  item: TodayItem;
  index: number;
  body: ReactNode;
  open: string;
}

/** Keys are ignored while typing and with modifiers (⌘K etc. belong to the palette). */
function typing(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null;
  if (!el || !(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}

export function WaitingList({
  items,
  now,
  spaceName,
  hasMore,
  loadingMore,
  onMore,
  refresh,
}: {
  items: TodayItem[];
  now: number;
  spaceName: (slug: string) => string;
  hasMore: boolean;
  loadingMore: boolean;
  onMore: () => void;
  refresh: () => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const display = useDisplayOf();
  const [states, setStates] = useState<Record<string, RowState>>({});
  const [receipts, setReceipts] = useState<Record<string, Receipt>>({});
  const [openTop, setOpenTop] = useState(false);
  const [openOld, setOpenOld] = useState(false);
  const [sel, setSel] = useState(-1);
  const listRef = useRef<HTMLUListElement>(null);
  const rids = useRef(new Map<string, RequestIds>());
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((x) => window.clearTimeout(x)), []);

  const rid = (key: string): RequestIds => {
    let r = rids.current.get(key);
    if (!r) rids.current.set(key, (r = requestIdFor()));
    return r;
  };
  const patch = useCallback((id: string, p: Partial<RowState> | null) => setStates((s) => ({ ...s, [id]: p === null ? {} : { ...s[id], ...p } })), []);

  // What is shown: the server's order, then the folding of §6.3. A receipt keeps its place after its row left.
  const top = items.filter((i) => i.bucket === 'due' || i.bucket === 'messages' || i.bucket === 'proposals');
  const old = items.filter((i) => i.bucket === 'old');
  const unsorted = items.filter((i) => i.bucket === 'unsorted');
  const topShown = openTop ? top : top.slice(0, TOP_MAX);
  const oldShown = openOld ? old : old.slice(0, OLD_MAX);
  const shown = useMemo(() => {
    const xs = [...topShown, ...oldShown, ...unsorted];
    for (const r of Object.values(receipts).sort((a, b) => a.index - b.index)) {
      if (!xs.some((x) => x.id === r.item.id)) xs.splice(Math.min(r.index, xs.length), 0, r.item);
    }
    return xs;
  }, [topShown, oldShown, unsorted, receipts]);
  const nav = shown.filter((i) => !receipts[i.id]);
  const selected = sel >= 0 && sel < nav.length ? nav[sel] : undefined;

  const after = (it: TodayItem, body: ReactNode) => {
    const index = shown.findIndex((x) => x.id === it.id);
    setReceipts((r) => ({ ...r, [it.id]: { item: it, index, body, open: openTo(it) } }));
    patch(it.id, null);
    void qc.invalidateQueries({ queryKey: ['handoff'] });
    void qc.invalidateQueries({ queryKey: ['proposals'] });
    refresh();
    timers.current.push(
      window.setTimeout(() => {
        setReceipts((r) => {
          const { [it.id]: _gone, ...rest } = r;
          return rest;
        });
      }, RECEIPT_MS),
    );
  };

  const receiptText = (verb: string, title: string, rest?: string) => (
    <>
      <b>{verb}</b> · {title}
      {rest && <span className="dim"> · {rest}</span>}
    </>
  );

  /** Done: handoff_ack with the revision on screen (§6.4). */
  const ack = async (it: TodayItem, after_reply: boolean) => {
    const input = { id: it.id, expected_rev: it.rev ?? 0, status: 'done' as const };
    await rid(`ack:${it.id}`).run(input, (request_id) => api.handoffAck({ ...input, request_id }));
    after(it, receiptText(after_reply ? t.receipt.sentDone : t.receipt.done, it.title, t.receipt.seesDone(display(it.from ?? ''))));
  };
  const ackError = (err: unknown) => (err instanceof ApiError && err.code === 'conflict' ? t.changedMeanwhile : `${t.doneFailed}: ${errorText(err)}`);

  const done = async (it: TodayItem) => {
    if (it.kind !== 'message' || states[it.id]?.busy) return;
    patch(it.id, { busy: 'done', error: undefined });
    try {
      await ack(it, false);
    } catch (err) {
      patch(it.id, { busy: undefined, error: { text: ackError(err), retry: () => void done(it) } });
    }
  };

  /**
   * Send (and mark done): handoff_send with reply_to and a request_id (a plain reply carries no options, due time or
   * links), then — once it succeeded — handoff_ack with the displayed revision. A failed ack never resends (§6.4, (e)).
   */
  const lastDone = useRef(new Map<string, boolean>());
  const send = async (it: TodayItem, text: string, markDone: boolean) => {
    if (it.kind !== 'message') return;
    const st = states[it.id];
    if (st?.busy) return;
    // The Composer's Retry repeats the failed attempt (it calls Send): keep "and mark done" if that was asked.
    const doneToo = markDone || (st?.composer === 'failed' && lastDone.current.get(it.id) === true);
    lastDone.current.set(it.id, doneToo);
    patch(it.id, { busy: 'send', composer: 'sending', error: undefined });
    const input = { to: it.from ?? '', title: `Re: ${it.title}`, body: text, reply_to: it.id };
    try {
      await rid(`send:${it.id}`).run(input, (request_id) => api.handoffSend({ ...input, request_id }));
    } catch {
      patch(it.id, { busy: undefined, composer: 'failed', open: 'reply' });
      return;
    }
    if (!doneToo) {
      patch(it.id, { busy: undefined, composer: undefined, open: undefined, sent: true });
      void qc.invalidateQueries({ queryKey: ['handoff'] });
      refresh();
      return;
    }
    await retryAck(it);
  };
  const retryAck = async (it: TodayItem) => {
    patch(it.id, { busy: 'send', composer: 'sending', open: 'reply', sent: true });
    try {
      await ack(it, true);
    } catch {
      patch(it.id, { busy: undefined, composer: 'ack-failed', open: 'reply' });
    }
  };

  const decide = async (it: TodayItem, decision: 'accept' | 'reject', note?: string) => {
    if (it.kind !== 'proposal' || states[it.id]?.busy) return;
    patch(it.id, { busy: decision, error: undefined });
    const input = { id: it.id, decision, ...(note ? { note } : {}) };
    try {
      const out = await rid(`decide:${it.id}`).run(input, (request_id) => api.proposalDecide({ ...input, request_id }));
      if (decision === 'accept') after(it, receiptText(t.receipt.accepted, it.title, t.receipt.revision(out.doc?.rev ?? out.proposal.result_rev ?? '', it.title)));
      else after(it, receiptText(t.receipt.rejected, it.title, t.receipt.authorSees(display(it.from ?? ''))));
    } catch (err) {
      // The rules of a space: another revision has to be decided first, and the server says which.
      const stale = err instanceof ApiError && err.code === 'conflict' && !String(err.details?.reason).startsWith('rules_');
      patch(it.id, {
        busy: undefined,
        open: decision === 'reject' ? 'reject' : undefined,
        error: stale ? { text: t.stale } : { text: `${t.decideFailed}: ${errorText(err)}`, retry: () => void decide(it, decision, note) },
      });
    }
  };

  /** The revision on screen becomes the rules; a newer one is refused by the server. */
  const approve = async (it: TodayItem) => {
    if (!it.rules || !showsRulesChange(it) || states[it.id]?.busy) return;
    patch(it.id, { busy: 'accept', error: undefined });
    const input = { id: it.id, rev: it.rules.rev, content_hash: it.rules.content_hash };
    try {
      await rid(`approve:${it.id}`).run(input, (request_id) => api.rulesApprove({ ...input, request_id }));
      after(it, receiptText(t.receipt.approved, it.title, t.receipt.rulesInForce(it.rules.rev)));
      void qc.invalidateQueries({ queryKey: ['read', it.space] });
    } catch (err) {
      const stale = err instanceof ApiError && err.code === 'conflict';
      patch(it.id, { busy: undefined, error: stale ? { text: t.rulesChanged } : { text: `${t.approveFailed}: ${errorText(err)}`, retry: () => void approve(it) } });
      if (stale) refresh();
    }
  };

  const actsFor = (it: TodayItem): RowActs => ({
    reply: () => patch(it.id, { open: 'reply', error: undefined }),
    done: () => void done(it),
    accept: () => void (it.kind === 'rules' ? approve(it) : decide(it, 'accept')),
    reject: () => patch(it.id, { open: 'reject', error: undefined }),
    confirmReject: (note) => void decide(it, 'reject', note),
    close: () => patch(it.id, { open: undefined, composer: undefined }),
    send: (text, markDone) => void send(it, text, markDone),
    retryAck: () => void retryAck(it),
  });

  // Keys (§2.3): every one has a visible button too.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    if (e.key === 'Escape') {
      const openRow = nav.find((i) => states[i.id]?.open);
      if (openRow) patch(openRow.id, { open: undefined, composer: undefined });
      return;
    }
    if (typing(e)) return;
    const it = selected;
    switch (e.key) {
      case 'j':
        setSel((s) => Math.min(nav.length - 1, s + 1));
        break;
      case 'k':
        setSel((s) => Math.max(0, s - 1));
        break;
      case 'Enter': {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (!it || tag === 'BUTTON' || tag === 'A') return;
        navigate(openTo(it));
        break;
      }
      case 'r':
        if (it?.kind === 'message') patch(it.id, { open: 'reply', error: undefined });
        else return;
        break;
      case 'e':
        if (it?.kind === 'message') void done(it);
        else return;
        break;
      case 'a':
        if (it?.kind === 'proposal') {
          if (canAcceptHere(it)) void decide(it, 'accept');
          else navigate(openTo(it));
        }
        else if (it?.kind === 'rules') void approve(it);
        else return;
        break;
      case 'x':
        if (it?.kind === 'proposal') patch(it.id, { open: 'reject', error: undefined });
        else return;
        break;
      default:
        return;
    }
    e.preventDefault();
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e);
    document.addEventListener('keydown', h);
    return () => document.removeEventListener('keydown', h);
  }, []);
  // The selected row scrolls into view (j/k).
  useEffect(() => {
    if (!selected) return;
    const rows = listRef.current?.querySelectorAll<HTMLElement>(':scope > li.w:not(.receipt)');
    rows?.[sel]?.scrollIntoView?.({ block: 'nearest' });
  }, [sel, selected]);

  const hiddenTop = top.length - topShown.length;
  const hiddenOld = old.length - oldShown.length;
  // Rows in order, with the folding controls and the "Still open and getting old" sub-heading between the buckets.
  const out: ReactNode[] = [];
  type Phase = 'top' | 'old' | 'uns' | 'end';
  let phase: Phase = 'top';
  const enter = (next: Phase) => {
    if (next === phase) return;
    if (phase === 'top' && hiddenTop > 0) out.push(<MoreRow key="more-top" label={t.showN(hiddenTop)} onClick={() => setOpenTop(true)} />);
    if (phase === 'old' && hiddenOld > 0) out.push(<MoreRow key="more-old" label={t.moreOld(hiddenOld)} onClick={() => setOpenOld(true)} />);
    if ((next === 'old' || next === 'uns') && phase === 'top') out.push(<WaitingSubhead key="old-h">{t.oldHeading}</WaitingSubhead>);
    phase = next;
  };
  for (const it of shown) {
    enter(it.bucket === 'old' ? 'old' : it.bucket === 'unsorted' ? 'uns' : phase === 'top' ? 'top' : phase);
    const r = receipts[it.id];
    out.push(
      r ? (
        <WaitingReceipt key={it.id} openTo={r.open}>
          {r.body}
        </WaitingReceipt>
      ) : (
        <TodayRow key={it.id} it={it} now={now} spaceName={spaceName} state={states[it.id] ?? {}} acts={actsFor(it)} selected={selected?.id === it.id} />
      ),
    );
  }
  enter('end');
  return (
    // The Card look (`.card.flush`) on a plain list: Card takes no ref, and the keys need one to scroll a row into view.
    <ul className="card flush today-list" aria-label={t.listLabel} ref={listRef}>
      {out}
      {hasMore && <MoreRow label={t.showMore} busy={loadingMore} onClick={onMore} />}
    </ul>
  );
}

function MoreRow({ label, onClick, busy }: { label: string; onClick: () => void; busy?: boolean }) {
  return (
    <li className="w compact today-more">
      <Button variant="quiet" busy={busy} onClick={onClick}>
        {label}
      </Button>
    </li>
  );
}

export { openMessage, openProposal };
