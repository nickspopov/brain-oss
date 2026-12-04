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
// `?message=<id>` opens the conversation holding that message (Today's "Open" on a message row).
//
// The global Inbox shows conversations you take part in; a space's Messages tab (`space`) shows every
// conversation of that space you can read, including the ones you oversee as its admin.
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { HandoffMessage, HandoffRecipient } from '../api/types';
import { useSearchParams } from 'react-router';
import { Markdown } from '../components/Markdown';
import { Button } from '../ui/Button';
import { Combobox, type ComboOption } from '../ui/Combobox';
import { ErrorView, Spinner, errorText } from '../ui/InlineError';
import { Menu, MENU_ITEM } from '../ui/Menu';
import { Page } from '../ui/Page';
import { Select } from '../ui/Select';
import { Badge } from '../ui/Tag';
import { requestIdFor } from '../lib/edit';
import { formatClock } from '../lib/format';
import { plainText } from '../lib/plaintext';
import {
  bodyOf,
  buildThreads,
  conversationOrder,
  doneSnapshot,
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
import './today/inbox.css';

const t = tx.inboxPage;
const TABS: InboxTab[] = ['inbox', 'sent', 'done'];

export function InboxPage() {
  return (
    <Page>
      <h1 className="inbox-title">{t.title}</h1>
      <ThreadView />
    </Page>
  );
}

/** Combobox row: "Display · name · managed by X", External badge. */
function recipientOption(r: HandoffRecipient): ComboOption {
  const manager = r.external ? (r.owner_label ?? r.manager) : r.manager;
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
  const [tab, setTab] = useState<InboxTab>('inbox');
  const [selected, setSelected] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const q = useQuery({
    queryKey: ['handoff', 'all', true, space ?? null],
    queryFn: () => api.handoffInbox({ box: 'all', include_done: true, ...(space ? { space } : {}) }),
  });
  const threads = useMemo(() => {
    const all = buildThreads(q.data?.messages ?? [], me);
    // The global Inbox: your own conversations; a space tab: everything of that space you can read.
    return space ? all : all.filter((th) => th.mine);
  }, [q.data, me, space]);
  // `?message=<id>` (Today's "Open"): the conversation holding that message opens, in its tab.
  const [params] = useSearchParams();
  const wanted = space ? null : params.get('message');
  const [opened, setOpened] = useState<string | null>(null);
  useEffect(() => {
    if (!wanted || opened === wanted) return;
    const th = threads.find((x) => x.messages.some((m) => m.id === wanted));
    if (!th) return;
    setOpened(wanted);
    setSelected(th.id);
    setTab(th.tab);
    setComposing(false);
  }, [wanted, opened, threads]);
  const shown = tab === 'sent' ? sentThreads(threads, me) : threads.filter((th) => th.tab === tab);
  const current = threads.find((th) => th.id === selected);
  const counts = Object.fromEntries(TABS.map((k) => [k, threads.filter((th) => th.tab === k && th.unread).length])) as Record<InboxTab, number>;

  return (
    <div className="inbox">
      <section aria-label={t.threads} className="inbox-list">
        <div className="inbox-bar">
          <div role="tablist" aria-label={t.tabsLabel} className="seg">
            {TABS.map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                onClick={() => setTab(k)}
              >
                {t.tabs[k]}
                {counts[k] > 0 && <span className="inbox-n num">{counts[k]}</span>}
              </button>
            ))}
          </div>
          {!space && (
            <Button
              variant="primary"
              icon="plus"
              onClick={() => {
                setComposing(true);
                setSelected(null);
              }}
            >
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
                  active={th.id === selected}
                  showSpace={!space}
                  onOpen={() => {
                    setSelected(th.id);
                    setComposing(false);
                  }}
                />
              </li>
            ))}
          </ul>
        )}
        {q.data?.more && <p className="inbox-hint">{t.more50}</p>}
      </section>
      <section aria-label={current ? current.subject : t.newMessage} className="inbox-pane">
        {composing ? (
          <NewMessage
            onDone={() => setComposing(false)}
            onSent={(m) => {
              setComposing(false);
              setTab('sent');
              setSelected(m.thread_id);
            }}
          />
        ) : current ? (
          <Conversation key={current.id} thread={current} me={me} />
        ) : (
          <p className="inbox-pick">{t.pick}</p>
        )}
      </section>
    </div>
  );
}

/** The recipient's state of one message: display only, never an ack. */
export function StateChip({ m }: { m: HandoffMessage }) {
  const s = senderState(m);
  const when = 'at' in s && s.at ? formatClock(s.at) : '';
  const text = s.kind === 'seen' ? t.state.seen(when) : s.kind === 'done' ? t.state.done(when) : t.state[s.kind];
  const tone = s.kind === 'seen' ? 'info' : s.kind === 'updated' ? 'warn' : s.kind === 'done' ? 'ok' : s.kind === 'declined' ? 'danger' : 'neutral';
  const note = (s.kind === 'done' || s.kind === 'declined') && s.note ? ` — “${s.note}”` : '';
  return (
    <span data-testid={`state-${m.id}`} data-state={s.kind} className="inbox-chip">
      <Badge tone={tone} title={`${t.stateHint[s.kind](m.to)}${note}`}>
        <span className="sr-only">{t.stateLabel}: </span>
        {text}
      </Badge>
    </span>
  );
}

function ThreadRow({ thread, me, active, showSpace, onOpen }: { thread: Thread; me: string; active: boolean; showSpace: boolean; onOpen: () => void }) {
  const latest = thread.latest;
  const status = statusMessage(thread, me);
  return (
    <button
      type="button"
      data-testid={`thread-${thread.id}`}
      aria-current={active ? 'true' : undefined}
      onClick={onOpen}
      className={`inbox-row${active ? ' on' : ''}`}
    >
      <span className="inbox-line">
        <span aria-hidden className={`dot${thread.unread ? ' new' : ' none'}`} />
        {thread.unread && <span className="sr-only">{t.unread}</span>}
        <span className={`t1 inbox-who${thread.unread ? ' unread' : ''}`} title={thread.other}>
          {thread.other}
        </span>
        {thread.otherExternal && <Badge tone="warn">{t.externalBadge}</Badge>}
        <span className="inbox-age num">{latest.age}</span>
      </span>
      <span className="inbox-line inbox-in">
        <span className="t1 inbox-subject" title={thread.subject}>
          {thread.subject}
        </span>
        {status && (
          <span className="inbox-end">
            <StateChip m={status} />
          </span>
        )}
      </span>
      <span className="t1 inbox-in inbox-snip">
        {showSpace && thread.space !== 'handoff' ? `${t.inSpace(thread.space)} · ` : ''}
        {plainText(latest.snippet)}
      </span>
    </button>
  );
}

function Conversation({ thread, me }: { thread: Thread; me: string }) {
  const qc = useQueryClient();
  const rid = useMemo(() => requestIdFor(), []);
  const [reply, setReply] = useState('');
  const [declining, setDeclining] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const marked = useRef(new Set<string>());
  const order = conversationOrder(thread);
  const bodies = useQueries({
    queries: thread.messages.map((m) => ({ queryKey: ['message-body', m.id, m.rev], queryFn: () => api.read({ id: m.id }), staleTime: 60_000 })),
  });
  const bodyById = new Map(thread.messages.map((m, i) => [m.id, bodies[i]]));
  const refresh = () => qc.invalidateQueries({ queryKey: ['handoff'] });

  // Received only after the bodies are on screen, only for messages to me (never oversight).
  const due = thread.mine ? toMarkReceived(thread, me) : [];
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
    onSuccess: () => void refresh(),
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
    <article className="card inbox-conv">
      <header className="inbox-conv-head">
        <div className="inbox-conv-title">
          <h2>{thread.subject}</h2>
          <p>
            {thread.other}
            {thread.space !== 'handoff' && ` · ${t.inSpace(thread.space)}`}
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
      <ol className="inbox-msgs" aria-label={thread.subject}>
        {order.map(({ m, depth }) => {
          const b = bodyById.get(m.id);
          const fromMe = m.from === me;
          return (
            <li
              key={m.id}
              data-testid={`msg-${m.id}`}
              style={depth > 0 ? { marginLeft: `calc(${Math.min(depth, 3)} * var(--s5))` } : undefined}
              className={`inbox-msg${fromMe ? ' mine' : ''}`}
            >
              <div className="inbox-msg-head">
                <span className="inbox-from">{m.from}</span>
                {m.from_external && <Badge tone="warn">{t.externalBadge}</Badge>}
                <span aria-hidden>→</span>
                <span>{m.to}</span>
                <span className="inbox-end num">{formatClock(m.created_at)}</span>
              </div>
              <div className="inbox-body">
                {b?.isPending && <span className="dim">{t.loadingBody}</span>}
                {b?.isError && <ErrorView error={b.error} />}
                {b?.data && <Markdown source={bodyOf(b.data.content)} env={{ space: m.space, docPath: m.path }} />}
              </div>
              <div className="inbox-msg-foot">
                {fromMe || !thread.mine ? (
                  <>
                    <StateChip m={m} />
                    {(m.status === 'done' || m.status === 'declined') && m.note !== null && <span>{t.recipientNote(m.resolved_by ?? m.to, m.note)}</span>}
                  </>
                ) : (
                  (m.status === 'done' || m.status === 'declined') && (
                  <Badge tone={m.status === 'done' ? 'ok' : 'danger'}>
                    {t.statusLabel[m.status]}
                      {m.resolved_by ? ` · ${m.resolved_by}` : ''}
                    </Badge>
                  )
                )}
                {!fromMe && thread.mine && m.note !== null && <span>“{m.note}”</span>}
              </div>
            </li>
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
            placeholder={t.composerPlaceholder(thread.other)}
            value={reply}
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

function NewMessage({ onDone, onSent }: { onDone: () => void; onSent: (m: HandoffMessage) => void }) {
  const qc = useQueryClient();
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
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ['handoff'] });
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
            options={recipients.map(recipientOption)}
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
                  {s}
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
