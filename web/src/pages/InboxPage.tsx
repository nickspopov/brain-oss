// Inbox: two panes.
// Left: conversations (other party, subject, snippet, age, unread dot) under the tabs Inbox · Sent ·
// Done. Right: the conversation — messages in order, replies under the original, the composer at the
// bottom; actions Reply and Done, Decline and Withdraw under ⋯ (at most two buttons in a row).
//
// Receipts: opening a conversation as its recipient marks the messages to you received only after
// their bodies have rendered — never from the list (no preload) and never for someone else's mail
// (a space admin's oversight). "Done" acknowledges the snapshot of open messages to you that is on
// screen (id + revision); a reply that arrives meanwhile stays pending.
//
// Recipient status: a thread row whose latest (or any open) message is mine carries
// a chip with the recipient's state of it — Sent · Seen <time> · Updated, not seen · Done <time> ·
// Declined (note on hover); every message of mine in the conversation shows the same chip and the
// recipient's note. A space admin's oversight shows the chips of every message, read-only. All of it
// is read from the list envelope (status, received_at, resolved_at, note): showing never acks.
//
// Every conversation has an address (lib/mailAddress.ts): its id, or the id of one of its messages (Today's "Open");
// one that is not in the list (older, overseen, hidden, gone) goes on to its conversation page, which shows it or
// "not found". On desktop the list opens the newest conversation by itself; that marks nothing received until the
// viewer picks it or starts a reply. On a phone the list and the conversation are one pane at a time.
//
// The global Inbox shows conversations you take part in; a space's Messages tab (`space`) shows every
// conversation of that space you can read, including the ones you oversee as its admin.
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Navigate, useSearchParams } from 'react-router';
import { api } from '../api/client';
import { loadPeople, localDay } from '../api/people';
import type { HandoffMessage, HandoffRecipient } from '../api/types';
import { Markdown } from '../components/Markdown';
import { AvatarPair } from '../ui/Avatar';
import { Button } from '../ui/Button';
import { Combobox, type ComboOption } from '../ui/Combobox';
import { ErrorView, Spinner, errorText } from '../ui/InlineError';
import { Menu, MENU_ITEM } from '../ui/Menu';
import { DaySeparator, Message } from '../ui/Message';
import { Page } from '../ui/Page';
import { Select } from '../ui/Select';
import { Badge } from '../ui/Tag';
import { useTopBar } from '../ui/TopBar';
import { PHONE_QUERY, useMedia } from '../ui/useMedia';
import { requestIdFor } from '../lib/edit';
import { formatClock } from '../lib/format';
import { useMailAddress } from '../lib/mailAddress';
import { plainText } from '../lib/plaintext';
import { routes } from '../lib/routes';
import { clock } from '../lib/time';
import {
  bodyOf,
  buildThreads,
  doneSnapshot,
  firstToOpen,
  latestOpenFrom,
  latestOpenTo,
  senderState,
  sentThreads,
  statusMessage,
  toMarkReceived,
  type InboxTab,
  type Thread,
} from '../lib/inbox';
import { useSession } from '../session';
import { tx } from '../i18n';
import { dayLabel, pairSide, useSpaceNames, whoFrom, WhoAvatar, type WhoOf } from './people/shared';
import { ageLabel } from './today/words';
import './today/inbox.css';

const t = tx.inboxPage;
const TABS: InboxTab[] = ['inbox', 'sent', 'done'];

export function InboxPage() {
  const phone = useMedia(PHONE_QUERY);
  const at = useMailAddress();
  const [params] = useSearchParams();
  useTopBar({ crumbs: [{ label: t.title }], back: at.open ? at.back : null }, [at.key]);
  // Until 0.8.0 a message was linked as /inbox?message=<id>.
  const old = params.get('message');
  if (old) return <Navigate to={routes.inbox(old)} replace />;
  return (
    <Page>
      <h1 className={phone ? 'sr-only' : 'inbox-title'}>{t.title}</h1>
      <ThreadView />
    </Page>
  );
}

/** Who is who, by the People list (the same names and avatars as People and the conversation page). */
function useWho(): WhoOf {
  const session = useSession().data;
  const me = session?.name ?? '';
  const isAdmin = session?.admin === true;
  const q = useQuery({ queryKey: ['people', 'list', me, isAdmin], queryFn: () => loadPeople(me, isAdmin), enabled: !!session });
  return useMemo(() => whoFrom(q.data, me), [q.data, me]);
}

const names = (thread: Thread, who: WhoOf): string => thread.parties.map((n) => who(n).display).join(' ↔ ');

/** Combobox row: "Display · name · managed by X", External badge. */
function recipientOption(r: HandoffRecipient, who: WhoOf): ComboOption {
  const by = r.manager === null ? null : who(r.manager).display;
  const manager = r.external ? (r.owner_label ?? by) : by;
  const detail = [r.display_name && r.display_name !== r.name ? r.name : null, manager ? t.managedBy(manager) : null].filter(Boolean).join(' · ');
  return {
    value: r.name,
    label: r.display_name || r.name,
    ...(detail ? { detail: `· ${detail}` } : {}),
    ...(r.external ? { badge: <Badge tone="warn">{t.externalBadge}</Badge> } : {}),
    ...(r.what_i_do ? { hint: r.what_i_do } : {}),
  };
}

/** The two panes; `space` filters to one space (its Messages tab). */
export function ThreadView({ space }: { space?: string } = {}) {
  const session = useSession();
  const me = session.data?.name ?? '';
  const who = useWho();
  const phone = useMedia(PHONE_QUERY);
  const at = useMailAddress(space);
  const q = useQuery({
    queryKey: ['handoff', 'all', true, space ?? null],
    queryFn: () => api.handoffInbox({ box: 'all', include_done: true, ...(space ? { space } : {}) }),
    // A link may name a message newer than the cached list.
    refetchOnMount: 'always',
  });
  const threads = useMemo(() => {
    const all = buildThreads(q.data?.messages ?? [], me);
    // The global Inbox: your own conversations; a space tab: everything of that space you can read.
    return space ? all : all.filter((th) => th.mine);
  }, [q.data, me, space]);
  const current = at.id === undefined ? undefined : (threads.find((th) => th.id === at.id) ?? threads.find((th) => th.messages.some((m) => m.id === at.id)));
  // Without a folder in the address: the one the conversation was in when it was opened (Done does not switch it).
  const landed = useRef<{ id: string; tab: InboxTab } | null>(null);
  if (current && landed.current?.id !== current.id) landed.current = { id: current.id, tab: current.tab };
  const tab = at.tab ?? (current ? landed.current!.tab : 'inbox');
  const shown = tab === 'sent' ? sentThreads(threads, me) : threads.filter((th) => th.tab === tab);
  const counts = Object.fromEntries(TABS.map((k) => [k, threads.filter((th) => th.tab === k && th.unread).length])) as Record<InboxTab, number>;
  /** The history entry the viewer is leaving: navigation commits later than data, which must not move them elsewhere. */
  const leaving = useRef<string | null>(null);
  const tabFor = (th: Thread) => (th.tab === tab ? undefined : tab);

  const idle = !phone && !at.open && q.isSuccess && !q.isFetching;
  useEffect(() => {
    const th = idle && leaving.current !== at.key ? (at.tab ? shown[0] : firstToOpen(threads, me)) : undefined;
    if (th) at.show(th.id, tabFor(th), { replace: true, auto: true });
  }, [idle, at.tab, threads]);

  // Phone: one pane at a time. Back on the list, its scroll position and the opened row's focus return.
  const [left, setLeft] = useState<{ id: string; top: number } | null>(null);
  useLayoutEffect(() => {
    const main = document.getElementById('main');
    if (phone && main) main.scrollTop = at.open ? 0 : (left?.top ?? 0);
  }, [phone, at.open]);
  const open = (id: string, t: InboxTab | undefined) => {
    leaving.current = at.key;
    setLeft({ id, top: document.getElementById('main')?.scrollTop ?? 0 });
    at.show(id, t, { replace: id === at.id });
  };

  if (at.id !== undefined && leaving.current !== at.key && !current && q.isSuccess && !q.isFetching) return <Navigate to={routes.thread(at.id)} replace />;
  const list = !phone || !at.open || q.isError;
  return (
    <div className="inbox">
      {list && (
        <section aria-label={t.threads} className="inbox-list">
          <div className="inbox-bar">
            <div role="tablist" aria-label={t.tabsLabel} className="seg">
              {TABS.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={tab === k}
                  onClick={() => at.show(at.id, k, { replace: true, auto: at.auto })}
                >
                  {t.tabs[k]}
                  {counts[k] > 0 && <span className="inbox-n num">{counts[k]}</span>}
                </button>
              ))}
            </div>
            {!space && (
              <Button variant="primary" icon="plus" onClick={() => open('new', at.tab)}>
                {t.newMessage}
              </Button>
            )}
          </div>
          {q.isPending && <Spinner />}
          {q.isError && <ErrorView error={q.error} />}
          {q.data && shown.length === 0 && <p className="inbox-empty">{space && threads.length === 0 ? t.spaceEmpty : t.empty[tab]}</p>}
          {shown.length > 0 && (
            <ul className="card flush inbox-threads">
              {shown.map((th) => (
                <li key={th.id}>
                  <ThreadRow
                    thread={th}
                    me={me}
                    who={who}
                    active={th.id === current?.id}
                    focus={phone && th.id === left?.id}
                    showSpace={!space}
                    onOpen={() => open(th.id, tabFor(th))}
                  />
                </li>
              ))}
            </ul>
          )}
          {q.data?.more && <p className="inbox-hint">{t.more50}</p>}
        </section>
      )}
      {(at.open || !phone) && (
        <section aria-label={current ? current.subject : t.newMessage} className="inbox-pane">
          {at.composing ? (
            <NewMessage who={who} onDone={at.back} onSent={(m) => at.show(m.thread_id, 'sent', { replace: true })} />
          ) : current ? (
            <Conversation
              key={current.id}
              thread={current}
              me={me}
              who={who}
              phone={phone}
              message={at.id}
              seen={!at.auto}
              onSeen={() => at.auto && at.show(at.id, at.tab, { replace: true })}
              onGone={() => {
                leaving.current = at.key;
                at.show(undefined, at.tab, { replace: true });
              }}
            />
          ) : (
            at.id !== undefined && !list && <Spinner />
          )}
        </section>
      )}
    </div>
  );
}

/** The recipient's state of one message: display only, never an ack. */
function StateChip({ m, who }: { m: HandoffMessage; who: WhoOf }) {
  const s = senderState(m);
  const when = 'at' in s && s.at ? formatClock(s.at) : '';
  const text = s.kind === 'seen' ? t.state.seen(when) : s.kind === 'done' ? t.state.done(when) : t.state[s.kind];
  const tone = s.kind === 'seen' ? 'info' : s.kind === 'updated' ? 'warn' : s.kind === 'done' ? 'ok' : s.kind === 'declined' ? 'danger' : 'neutral';
  const note = (s.kind === 'done' || s.kind === 'declined') && s.note ? ` — “${s.note}”` : '';
  return (
    <span data-testid={`state-${m.id}`} data-state={s.kind} className="inbox-chip">
      <Badge tone={tone} title={`${t.stateHint[s.kind](who(m.to).display)}${note}`}>
        <span className="sr-only">{t.stateLabel}: </span>
        {text}
      </Badge>
    </span>
  );
}

function ThreadRow({ thread, me, who, active, focus, showSpace, onOpen }: { thread: Thread; me: string; who: WhoOf; active: boolean; focus: boolean; showSpace: boolean; onOpen: () => void }) {
  const spaceName = useSpaceNames();
  const latest = thread.latest;
  const status = statusMessage(thread, me);
  const [a, b] = thread.parties.map(who);
  return (
    <button
      type="button"
      data-testid={`thread-${thread.id}`}
      aria-current={active ? 'true' : undefined}
      autoFocus={focus}
      onClick={onOpen}
      className={`inbox-row${active ? ' on' : ''}`}
    >
      <span className="inbox-line">
        <span aria-hidden className={`dot${thread.unread ? ' new' : ' none'}`} />
        {thread.unread && <span className="sr-only">{t.unread}</span>}
        {b ? <AvatarPair a={pairSide(a!)} b={pairSide(b)} /> : <WhoAvatar who={a!} size="m" />}
        <span className={`t1 inbox-who${thread.unread ? ' unread' : ''}`} title={thread.other}>
          {names(thread, who)}
        </span>
        {thread.otherExternal && <Badge tone="warn">{t.externalBadge}</Badge>}
        <span className="inbox-age num">{ageLabel(Date.now() - new Date(latest.changed_at).getTime())}</span>
      </span>
      <span className="inbox-line inbox-in">
        <span className="t1 inbox-subject" title={thread.subject}>
          {thread.subject}
        </span>
        {status && (
          <span className="inbox-end">
            <StateChip m={status} who={who} />
          </span>
        )}
      </span>
      <span className="t1 inbox-in inbox-snip">
        {showSpace && thread.space !== 'handoff' ? `${t.inSpace(spaceName(thread.space))} · ` : ''}
        {plainText(latest.snippet)}
      </span>
    </button>
  );
}

function Conversation({
  thread,
  me,
  who,
  phone,
  message,
  seen,
  onSeen,
  onGone,
}: {
  thread: Thread;
  me: string;
  who: WhoOf;
  phone: boolean;
  /** The id in the address: the conversation's, or one of its messages'. */
  message: string | undefined;
  /** Opened by the viewer (not by the screen): the messages to me are marked received. */
  seen: boolean;
  onSeen: () => void;
  onGone: () => void;
}) {
  const spaceName = useSpaceNames();
  const qc = useQueryClient();
  const rid = useMemo(() => requestIdFor(), []);
  const [reply, setReply] = useState('');
  const [declining, setDeclining] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const marked = useRef(new Set<string>());
  const heading = useRef<HTMLHeadingElement>(null);
  const bodies = useQueries({
    queries: thread.messages.map((m) => ({ queryKey: ['message-body', m.id, m.rev], queryFn: () => api.read({ id: m.id }), staleTime: 60_000 })),
  });
  const bodyById = new Map(thread.messages.map((m, i) => [m.id, bodies[i]]));
  const refresh = () => qc.invalidateQueries({ queryKey: ['handoff'] });

  // Phone: the conversation replaced the list, so focus moves to its heading; a link to a later message scrolls there
  // once the bodies above it have their height.
  useEffect(() => {
    if (phone) heading.current?.focus({ preventScroll: true });
  }, []);
  const loaded = bodies.every((b) => !b.isPending);
  useEffect(() => {
    if (phone && loaded && message !== thread.messages[0]!.id) document.getElementById(`msg-${message}`)?.scrollIntoView?.();
  }, [loaded, message]);

  // Received only after the bodies are on screen, only for messages to me (never oversight), only once the viewer opened it.
  const due = seen && thread.mine ? toMarkReceived(thread, me) : [];
  const rendered = due.filter((d) => bodyById.get(d.id)?.isSuccess === true);
  const dueKey = rendered.map((d) => `${d.id}:${d.rev}`).join(',');
  useEffect(() => {
    const todo = rendered.filter((d) => !marked.current.has(`${d.id}:${d.rev}`));
    if (todo.length === 0) return;
    for (const d of todo) marked.current.add(`${d.id}:${d.rev}`);
    void Promise.allSettled(todo.map((d) => api.handoffAck({ id: d.id, expected_rev: d.rev, status: 'received' }))).then(() => refresh());
  }, [dueKey]);

  const done = useMutation({
    mutationFn: async (snapshot: { id: string; rev: number }[]) => {
      // Sequential, each with the revision on screen: a message that changed meanwhile stays open.
      for (const s of snapshot) {
        await api.handoffAck({ id: s.id, expected_rev: s.rev, status: 'done' }).catch((e: unknown) => {
          if ((e as { code?: string }).code !== 'conflict') throw e;
        });
      }
    },
    onSuccess: () => void refresh(),
    onError: setError,
  });
  const decline = useMutation({
    mutationFn: (i: { m: HandoffMessage; note: string }) => api.handoffAck({ id: i.m.id, expected_rev: i.m.rev, status: 'declined', note: i.note }),
    onSuccess: () => {
      setDeclining(null);
      void refresh();
    },
    onError: setError,
  });
  const withdraw = useMutation({
    mutationFn: (m: HandoffMessage) => api.delete({ id: m.id, expected_rev: m.rev, message: t.withdrawn }),
    onSuccess: () => {
      if (thread.messages.length === 1) onGone();
      void refresh();
    },
    onError: setError,
  });
  const send = useMutation({
    mutationFn: (body: string) => {
      const input = { to: thread.other, title: `Re: ${thread.subject}`, body, reply_to: thread.latest.id };
      return rid.run(input, (request_id) => api.handoffSend({ ...input, request_id }));
    },
    onSuccess: () => {
      setReply('');
      setError(null);
      void refresh();
    },
    onError: setError,
  });

  const snapshot = thread.mine ? doneSnapshot(thread, me) : [];
  const toDecline = thread.mine ? latestOpenTo(thread, me) : undefined;
  const toWithdraw = thread.mine ? latestOpenFrom(thread, me) : undefined;
  const declined = toDecline && declining !== null ? toDecline : undefined;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (reply.trim()) send.mutate(reply);
  };

  return (
    <article aria-label={thread.subject} className="card inbox-conv">
      <header className="inbox-conv-head">
        <div className="inbox-conv-title">
          <h2 ref={heading} tabIndex={-1}>
            {thread.subject}
          </h2>
          <p>
            <span title={thread.other}>{names(thread, who)}</span>
            {thread.space !== 'handoff' && ` · ${t.inSpace(spaceName(thread.space))}`}
          </p>
        </div>
        {thread.mine && (
          <div className="inbox-acts">
            <Button icon="reply" onClick={() => composer.current?.focus()}>
              {t.reply}
            </Button>
            {snapshot.length > 0 && (
              <Button variant="primary" icon="check" disabled={done.isPending} onClick={() => done.mutate(snapshot)}>
                {t.done}
              </Button>
            )}
            {(toDecline || toWithdraw) && (
              <Menu label={t.more} button="⋯" buttonClass="btn quiet">
                {(close) => (
                  <>
                    {toDecline && (
                      <button
                        role="menuitem"
                        type="button"
                        className={MENU_ITEM}
                        onClick={() => {
                          setDeclining('');
                          close();
                        }}
                      >
                        {t.decline}
                      </button>
                    )}
                    {toWithdraw && (
                      <button
                        role="menuitem"
                        type="button"
                        className={MENU_ITEM}
                        onClick={() => {
                          close();
                          if (window.confirm(t.withdrawConfirm)) withdraw.mutate(toWithdraw);
                        }}
                      >
                        {t.withdraw}
                      </button>
                    )}
                  </>
                )}
              </Menu>
            )}
          </div>
        )}
      </header>
      {!thread.mine && <p className="inbox-note">{t.oversight}</p>}
      {declined && (
        <div className="inbox-acts wrap">
          <input
            aria-label={t.note}
            className="inp inbox-decline"
            placeholder={t.notePlaceholder}
            maxLength={500}
            value={declining ?? ''}
            onChange={(e) => setDeclining(e.target.value)}
          />
          <Button variant="danger" disabled={!declining?.trim() || decline.isPending} onClick={() => decline.mutate({ m: declined, note: declining!.trim() })}>
            {t.declineSend}
          </Button>
          <Button variant="quiet" onClick={() => setDeclining(null)}>
            {t.cancel}
          </Button>
        </div>
      )}
      <ol className="inbox-msgs">
        {thread.messages.map((m, i) => {
          const b = bodies[i];
          const fromMe = m.from === me;
          const from = who(m.from);
          const resolved = m.status === 'done' || m.status === 'declined';
          const by = who(m.resolved_by ?? m.to).display;
          const day = localDay(Date.parse(m.created_at));
          const prev = thread.messages[i - 1];
          return (
            <Fragment key={m.id}>
              {(!prev || localDay(Date.parse(prev.created_at)) !== day) && (
                <li>
                  <DaySeparator>{dayLabel(day)}</DaySeparator>
                </li>
              )}
              <li id={`msg-${m.id}`} data-testid={`msg-${m.id}`}>
                <Message
                  avatar={<WhoAvatar who={{ ...from, ext: from.ext || m.from_external === true }} size="l" />}
                  name={
                    <>
                      <span title={m.from}>{from.display}</span>
                      {m.from_external && <> <Badge tone="warn">{t.externalBadge}</Badge></>}
                    </>
                  }
                  time={clock(m.created_at)}
                  timeTitle={m.created_at}
                  own={fromMe}
                >
                  {b?.isPending && <span className="dim">{t.loadingBody}</span>}
                  {b?.isError && <ErrorView error={b.error} />}
                  {b?.data && <Markdown source={bodyOf(b.data.content)} env={{ space: m.space, docPath: m.path }} />}
                  <div className="inbox-msg-foot">
                    {fromMe || !thread.mine ? (
                      <>
                        <StateChip m={m} who={who} />
                        {resolved && m.note !== null && <span>{t.recipientNote(by, m.note)}</span>}
                      </>
                    ) : (
                      resolved && (
                        <Badge tone={m.status === 'done' ? 'ok' : 'danger'}>
                          {t.statusLabel[m.status]}
                          {m.resolved_by ? ` · ${by}` : ''}
                        </Badge>
                      )
                    )}
                    {!fromMe && thread.mine && m.note !== null && <span>“{m.note}”</span>}
                  </div>
                </Message>
              </li>
            </Fragment>
          );
        })}
      </ol>
      {error !== null && (
        <p role="alert" className="inbox-err">
          {errorText(error)}
        </p>
      )}
      {thread.mine && (
        <form onSubmit={submit} aria-label={t.composer} className="inbox-compose">
          <textarea
            ref={composer}
            aria-label={t.composer}
            className="inp inbox-ta"
            placeholder={t.composerPlaceholder(names(thread, who))}
            value={reply}
            onFocus={onSeen}
            onChange={(e) => setReply(e.target.value)}
          />
          <div>
            <Button type="submit" variant="primary" disabled={send.isPending || !reply.trim()}>
              {t.send}
            </Button>
          </div>
        </form>
      )}
    </article>
  );
}

interface Draft {
  to: string;
  title: string;
  body: string;
  /** Only asked when the recipient is reachable in several spaces. */
  space?: string;
}

/** Default space for a recipient reachable in several: handoff if among them (as the server), else the first. */
const defaultSpace = (spaces: string[]): string => (spaces.includes('handoff') ? 'handoff' : (spaces[0] ?? ''));

function NewMessage({ who, onDone, onSent }: { who: WhoOf; onDone: () => void; onSent: (m: HandoffMessage) => void }) {
  const qc = useQueryClient();
  const spaceName = useSpaceNames();
  const rid = useMemo(() => requestIdFor(), []);
  const [draft, setDraft] = useState<Draft>({ to: '', title: '', body: '' });
  const recipientsQ = useQuery({ queryKey: ['handoff', 'recipients'], queryFn: api.handoffRecipients });
  const recipients = recipientsQ.data?.recipients ?? [];
  const chosen = recipients.find((r) => r.name === draft.to);
  const send = useMutation({
    mutationFn: (d: Draft) => {
      const input = { to: d.to.trim(), title: d.title, body: d.body, ...(d.space ? { space: d.space } : {}) };
      return rid.run(input, (request_id) => api.handoffSend({ ...input, request_id }));
    },
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ['handoff'] });
      onSent(r.message);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (draft.to) send.mutate(draft);
  };
  return (
    <form onSubmit={submit} aria-label={t.newMessage} className="card inbox-conv">
      <h2 className="inbox-h2">{t.newMessage}</h2>
      <div className="inbox-field">
        <label htmlFor="msg-to">{t.toField}</label>
        {recipientsQ.isError ? (
          <ErrorView error={recipientsQ.error} />
        ) : (
          <Combobox
            id="msg-to"
            label={t.toField}
            options={recipients.map((r) => recipientOption(r, who))}
            value={draft.to}
            placeholder={recipientsQ.isPending ? tx.common.loading : t.toPlaceholder}
            empty={recipientsQ.isPending ? tx.common.loading : t.noRecipients}
            autoFocus
            onChange={(to) => {
              const r = recipients.find((x) => x.name === to);
              setDraft({ ...draft, to, space: r ? defaultSpace(r.spaces) : '' });
            }}
          />
        )}
      </div>
      {chosen && chosen.spaces.length > 1 && (
        <div className="inbox-field">
          <label htmlFor="msg-space">{t.spaceField}</label>
          <div>
            <Select id="msg-space" value={draft.space ?? ''} onChange={(e) => setDraft({ ...draft, space: e.target.value })}>
              {chosen.spaces.map((s) => (
                <option key={s} value={s}>
                  {spaceName(s)}
                </option>
              ))}
            </Select>
          </div>
        </div>
      )}
      <label className="inbox-field">
        {t.titleField}
        <input className="inp" value={draft.title} required maxLength={200} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
      </label>
      <label className="inbox-field">
        {t.bodyField}
        <textarea className="inp inbox-ta tall" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
      </label>
      {send.isError && (
        <p role="alert" className="inbox-err">
          {errorText(send.error)}
        </p>
      )}
      <div className="inbox-acts">
        <Button type="submit" variant="primary" disabled={send.isPending || !draft.to}>
          {t.send}
        </Button>
        <Button variant="quiet" onClick={onDone}>
          {t.cancel}
        </Button>
      </div>
    </form>
  );
}
