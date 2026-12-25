// The rows of the waiting list (spec §4 WaitingRow, §6.1): a message, a proposal, the unsorted row; each in its
// full or compact form. Presentational: the list (WaitingList.tsx) owns the acts, their state and the keys.
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { TodayItem } from '../../api/today';
import { tx } from '../../i18n';
import { PersonName, useAvatarOf, useDisplayOf } from '../../lib/names';
import { plainText } from '../../lib/plaintext';
import { routes } from '../../lib/routes';
import { Avatar } from '../../ui/Avatar';
import { Button, ButtonLink } from '../../ui/Button';
import { Composer, type ComposerState } from '../../ui/Composer';
import { Icon } from '../../ui/Icon';
import { InlineDiff, type DiffLine } from '../../ui/InlineDiff';
import { Suggestions } from '../../ui/Suggestions';
import { Tag } from '../../ui/Tag';
import { WaitingRow } from '../../ui/WaitingRow';
import { ageLabel, dueLabel, iso } from './words';

const t = tx.today;

/** Where "Open" goes: the Inbox with that message's conversation open (Thread, W9, takes over at /c/:thread). */
export const openMessage = (id: string) => routes.inbox(id);
/** The proposal over its document (`/proposals/:id`, redirected to Read's `?proposal=` once Read shows it). */
export const openProposal = (id: string) => routes.proposal(id);
export const SORT_TO = '/library/homes';

/** The file that holds a space's rules. */
export const isRulesFile = (path: string): boolean => /^agents\.md$/i.test(path);

/** Accepted on the row only when the row says what it does: not an old one, and for a space's rules the whole change. */
export const canAcceptHere = (it: TodayItem): boolean => it.bucket !== 'old' && (!isRulesFile(it.proposal?.path ?? '') || (it.proposal?.diff_lines?.length ?? 0) > 0);

/** Rules can be approved on the row only when it shows the whole change (an old row is one line without it). */
export const showsRulesChange = (it: TodayItem): boolean => it.bucket !== 'old' && (it.rules?.diff_lines?.length ?? 0) > 0;

export function openTo(it: TodayItem): string {
  if (it.kind === 'rules' && it.rules) return routes.doc(it.space, it.rules.path);
  return it.kind === 'message' ? openMessage(it.id) : it.kind === 'proposal' ? openProposal(it.id) : SORT_TO;
}

/** What a row shows under itself and how its acts are going. */
export interface RowState {
  open?: 'reply' | 'reject';
  busy?: 'done' | 'accept' | 'reject' | 'send';
  error?: { text: string; retry?: () => void; retryLabel?: string };
  composer?: ComposerState;
  sent?: boolean;
}

export interface RowActs {
  reply: () => void;
  done: () => void;
  accept: () => void;
  reject: () => void;
  confirmReject: (note: string) => void;
  close: () => void;
  send: (text: string, markDone: boolean) => void;
  retryAck: () => void;
}

const diffOf = (lines: string[]): DiffLine[] => lines.map((l) => ({ op: l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx', text: l.slice(1) }));

function Due({ it, now }: { it: TodayItem; now: number }) {
  if (it.due_at === undefined) return null;
  const d = dueLabel(it.due_at, now);
  return (
    <span className="nowrap">
      {' '}
      <Tag tone={d.soon ? 'warn' : 'neutral'} icon="clock" title={t.dueTitle(iso(it.due_at))}>
        {d.text}
      </Tag>
    </span>
  );
}

function Who({ name }: { name: string }) {
  const display = useDisplayOf();
  return <PersonName handle={name} display={display(name)} />;
}

/** One row of the list, chosen by kind and compactness. */
export function TodayRow({
  it,
  now,
  spaceName,
  state,
  acts,
  selected,
}: {
  it: TodayItem;
  now: number;
  spaceName: (slug: string, homeOf?: string) => string;
  state: RowState;
  acts: RowActs;
  selected: boolean;
}) {
  const display = useDisplayOf();
  const avatarOf = useAvatarOf();
  // An old row is one line; it opens to its full form while you act on it (reply, reject note, an error).
  const compact = (it.bucket === 'old' || it.bucket === 'unsorted') && !state.open && !state.error && !state.sent;
  const common = {
    age: ageLabel(it.age_ms),
    ageTitle: iso(it.t),
    old: it.old,
    selected,
    leaving: false,
    ...(state.error ? { error: state.error.text, onRetry: state.error.retry } : {}),
  };
  if (it.kind === 'unsorted' && it.unsorted) {
    const u = it.unsorted;
    const names = u.spaces.map((s) => (s.home_of ? t.homeOf(display(s.home_of)) : s.name));
    return (
      <WaitingRow
        {...common}
        compact
        avatar={
          <span className="av m off" aria-hidden="true">
            <Icon name="tray" size="sm" />
          </span>
        }
        title={t.sortRow(u.count)}
        kicker={t.sortWhere(names, u.spaces_more)}
        actions={
          <ButtonLink to={SORT_TO} icon="arrow">
            {t.sort}
          </ButtonLink>
        }
      />
    );
  }
  const from = it.from ?? '';
  const fromName = display(from);
  const avatar = <Avatar {...avatarOf(from)} />;
  const where = spaceName(it.space);
  if (it.kind === 'proposal' && it.proposal) {
    const p = it.proposal;
    const kicker = (
      <>
        <Who name={from} />
        {p.doc_id ? t.proposes : t.proposesNew} · {where} / {it.title}
      </>
    );
    if (compact) {
      return (
        <WaitingRow
          {...common}
          compact
          avatar={<Avatar {...avatarOf(from)} size="m" />}
          title={<span title={it.title}>{it.title}</span>}
          kicker={kicker}
          actions={
            <ButtonLink to={openProposal(it.id)} variant="quiet">
              {t.openDocument}
            </ButtonLink>
          }
        />
      );
    }
    const diff = p.diff_lines && p.diff_lines.length > 0 ? <InlineDiff lines={diffOf(p.diff_lines)} openTo={openProposal(it.id)} /> : null;
    const notes: ReactNode[] = [];
    if (isRulesFile(p.path)) notes.push(t.rulesProposal);
    if (!p.doc_id) notes.push(t.newDoc);
    if (p.stale) notes.push(t.stale);
    if (p.human_required) notes.push(t.needsYou);
    return (
      <WaitingRow
        {...common}
        avatar={avatar}
        kicker={kicker}
        title={it.title}
        diff={
          <>
            {diff}
            {notes.map((n, i) => (
              <p key={i} className="w-note">
                {n}
              </p>
            ))}
          </>
        }
        actions={
          state.open === 'reject' ? undefined : (
            <>
              {canAcceptHere(it) && (
                <Button icon="check" busy={state.busy === 'accept'} disabled={!!state.busy} onClick={acts.accept}>
                  {t.accept}
                </Button>
              )}
              <Button icon="x" disabled={!!state.busy} onClick={acts.reject}>
                {t.reject}
              </Button>
              <ButtonLink to={openProposal(it.id)} variant="quiet">
                {t.openDocument}
              </ButtonLink>
            </>
          )
        }
        below={state.open === 'reject' ? <RejectNote title={it.title} busy={state.busy === 'reject'} onReject={acts.confirmReject} onCancel={acts.close} /> : undefined}
      />
    );
  }
  if (it.kind === 'rules' && it.rules) {
    const kicker = (
      <>
        <Who name={from} />
        {t.changedRules} · {where}
      </>
    );
    const open = (
      <ButtonLink to={openTo(it)} variant="quiet">
        {t.openDocument}
      </ButtonLink>
    );
    if (compact) return <WaitingRow {...common} compact avatar={<Avatar {...avatarOf(from)} size="m" />} title={it.title} kicker={kicker} actions={open} />;
    return (
      <WaitingRow
        {...common}
        avatar={avatar}
        kicker={kicker}
        title={it.title}
        diff={
          <>
            {showsRulesChange(it) && <InlineDiff lines={diffOf(it.rules.diff_lines!)} openTo={openTo(it)} />}
            <p className="w-note">{t.rulesNote(it.rules.rev, it.rules.in_force_rev)}</p>
          </>
        }
        actions={
          <>
            {showsRulesChange(it) && (
              <Button icon="check" busy={state.busy === 'accept'} disabled={!!state.busy} onClick={acts.accept}>
                {t.approve}
              </Button>
            )}
            {open}
          </>
        }
      />
    );
  }
  // A message to you.
  const kicker = (
    <>
      <Who name={from} />
      {t.asksYou} · {where}
    </>
  );
  if (compact) {
    return (
      <WaitingRow
        {...common}
        compact
        avatar={<Avatar {...avatarOf(from)} size="m" />}
        title={<span title={it.title}>{it.title}</span>}
        kicker={
          <>
            {kicker}
            {it.snippet ? ` · “${plainText(it.snippet)}”` : ''}
          </>
        }
        actions={
          <>
            <Button icon="reply" disabled={!!state.busy} onClick={acts.reply}>
              {t.reply}
            </Button>
            <Button icon="check" busy={state.busy === 'done'} disabled={!!state.busy} onClick={acts.done}>
              {t.done}
            </Button>
          </>
        }
      />
    );
  }
  const options = it.options ?? [];
  const replying = state.open === 'reply';
  return (
    <WaitingRow
      {...common}
      avatar={avatar}
      kicker={kicker}
      title={it.title}
      due={<Due it={it} now={now} />}
      text={it.snippet ? plainText(it.snippet) : undefined}
      related={
        it.related && it.related.length > 0 ? (
          <>
            <Icon name="chat" size="sm" />
            <span className="t1">
              {it.related.map((r, i) => (
                <span key={r.id}>
                  {i > 0 && ' · '}
                  {r.kind === 'message' ? (
                    <Link className="link" to={openMessage(r.id)}>
                      {r.title}
                    </Link>
                  ) : (
                    <b>{r.title}</b>
                  )}
                </span>
              ))}
            </span>
          </>
        ) : undefined
      }
      actions={
        replying ? undefined : (
          <>
            {options.map((o) => (
              <Button key={o} disabled={!!state.busy} onClick={() => acts.send(o, true)}>
                {o}
              </Button>
            ))}
            <Button icon="reply" disabled={!!state.busy} onClick={acts.reply}>
              {t.reply}
            </Button>
            <Button icon="check" busy={state.busy === 'done'} disabled={!!state.busy} onClick={acts.done}>
              {t.done}
            </Button>
            <ButtonLink to={openMessage(it.id)} variant="quiet">
              {t.open}
            </ButtonLink>
          </>
        )
      }
      below={
        <>
          {state.sent && !replying && (
            <p className="w-note" role="status">
              {t.sent}
            </p>
          )}
          {replying && (
            <>
              <Suggestions options={options} busy={state.busy === 'send'} onPick={(o) => acts.send(o, true)} />
              <Composer to={fromName} thread={it.title} state={state.composer ?? (state.busy === 'send' ? 'sending' : 'idle')} onSend={acts.send} onCancel={acts.close} onRetryAck={acts.retryAck} />
            </>
          )}
        </>
      }
    />
  );
}

/** The reject note (`x`): an optional note to the author, then Reject or Cancel. */
function RejectNote({ title, busy, onReject, onCancel }: { title: string; busy: boolean; onReject: (note: string) => void; onCancel: () => void }) {
  const [note, setNote] = useState('');
  return (
    <form
      className="w-act"
      onSubmit={(e) => {
        e.preventDefault();
        onReject(note.trim());
      }}
    >
      <label className="field note">
        <span className="sr-only">{t.rejectNoteLabel(title)}</span>
        <input
          autoFocus
          value={note}
          maxLength={500}
          placeholder={t.rejectNote}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onCancel();
          }}
        />
      </label>
      <Button type="submit" variant="danger" icon="x" busy={busy}>
        {t.reject}
      </Button>
      <Button variant="quiet" onClick={onCancel}>
        {tx.ui.cancel}
      </Button>
    </form>
  );
}
