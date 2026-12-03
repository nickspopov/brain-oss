// The thread (spec §2.1 /c/:id, §4 Message · ObserverNote · SideConversation · Composer, §7, §8): a flat two-voice
// transcript, oldest first, with day separators; no lifecycle pills inside the reading. Times are `id_at` worded as a
// plain time ("11:05", never "sent at"). The end line says only "Done" or "Declined: <note>" (no closer, no time).
// A side conversation shows inline only from an explicit `related_to` link. A party gets the Composer (Send, Send and
// mark done = handoff_send then handoff_ack, assumption (e)); anyone else the observer note.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router';
import { api } from '../../api/client';
import { conversationGet, fetchLevel, loadPeople, loadThread, toMs, type ConversationGetOut, type ThreadMessage } from '../../api/people';
import type { SessionPrincipal } from '../../api/types';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { AvatarPair } from '../../ui/Avatar';
import { Button, ButtonLink } from '../../ui/Button';
import { Composer, type ComposerState } from '../../ui/Composer';
import { InlineError, NotFound } from '../../ui/InlineError';
import { DaySeparator, EndLine, Message } from '../../ui/Message';
import { ObserverNote } from '../../ui/ObserverNote';
import { RailRow } from '../../ui/RailRow';
import { SectionHeader } from '../../ui/SectionHeader';
import { SideConversation } from '../../ui/SideConversation';
import { Skeleton } from '../../ui/Skeleton';
import { Suggestions } from '../../ui/Suggestions';
import { Tag } from '../../ui/Tag';
import { useTopBar } from '../../ui/TopBar';
import { MessageSheet } from '../people/MessageSheet';
import { clock, dayLabel, iso, shortDate, useSpaceNames, whoFrom, WhoAvatar, type WhoOf } from '../people/shared';
import { Icon } from '../../ui/Icon';
import { localDay } from '../../api/people';
import './thread.css';

const t = tx.people.thread;
const isOpen = (m: ThreadMessage) => m.status !== 'done' && m.status !== 'declined';

/** "1–2 December", "2 December": the span of the messages' days. */
export function spanOf(first: number, last: number): string {
  const a = shortDate(first);
  const b = shortDate(last);
  return a === b ? a : `${a} – ${b}`;
}

/** Where a side conversation goes: after the last message not newer than its last message (else at the end). */
export function sideSlot(messages: ThreadMessage[], lastAt: number | undefined): number {
  if (lastAt === undefined) return messages.length - 1;
  let at = -1;
  messages.forEach((m, i) => {
    if ((toMs(m.id_at) ?? 0) <= lastAt) at = i;
  });
  return at < 0 ? 0 : at;
}

function Body({ m }: { m: ThreadMessage }) {
  return (
    <>
      {m.body}
      {m.truncated && (
        <>
          {'\n'}
          <span className="dim">{t.truncated} </span>
        </>
      )}
    </>
  );
}

function SideMessages({ id, who }: { id: string; who: WhoOf }) {
  const q = useQuery({ queryKey: ['thread', 'side', id], queryFn: () => conversationGet({ thread_id: id, limit: 20 }) });
  if (q.isPending) return <Skeleton rows={2} label={t.loadingSide} />;
  if (q.isError) return <InlineError message={t.failed} onRetry={() => void q.refetch()} retryLabel={tx.ui.retry} />;
  return (
    <>
      {q.data.messages.map((m) => {
        const at = toMs(m.id_at);
        return (
          <Message key={m.id} avatar={<WhoAvatar who={who(m.from)} size="m" />} name={who(m.from).display} time={at === undefined ? '' : clock(at)} timeTitle={iso(at)}>
            <Body m={m} />
          </Message>
        );
      })}
    </>
  );
}

export function ThreadPage({ principal }: { principal: SessionPrincipal }) {
  const { thread: id = '' } = useParams();
  const me = principal.name;
  const qc = useQueryClient();
  const spaceName = useSpaceNames();
  const level = useQuery({ queryKey: ['people', 'level'], queryFn: fetchLevel, staleTime: 5 * 60_000 });
  const q = useQuery({ queryKey: ['thread', id, !!level.data?.v22], enabled: level.isSuccess, queryFn: () => loadThread(level.data!, id, me) });
  const peopleQ = useQuery({ queryKey: ['people', 'list', me, principal.admin], queryFn: () => loadPeople(me, principal.admin) });
  const who = whoFrom(peopleQ.data, me);
  const th = q.data;
  const [a = '', b = ''] = th?.participants ?? [];
  const title = th?.title ?? '';
  const subject = [a, b].find((n) => n !== me) ?? a;
  useTopBar(
    {
      crumbs: th ? [{ label: tx.shell.people, to: routes.people() }, { label: who(subject).display, to: routes.person(subject) }, { label: title }] : [{ label: tx.shell.today, to: routes.home() }, { label: tx.shell.conversation }],
      title: th ? `${who(a).display} · ${who(b).display}` : tx.shell.conversation,
    },
    [th?.thread_id, title, a, b, peopleQ.data],
  );

  // ---- reply (a party only)
  const [replying, setReplying] = useState(false);
  const [state, setState] = useState<ComposerState>('idle');
  const [composerKey, setComposerKey] = useState(0);
  const [messaging, setMessaging] = useState<string | null>(null);
  const pendingAck = useRef<{ id: string; rev: number } | null>(null);
  const messages = th?.messages ?? [];
  const toMe = [...messages].reverse().find((m) => m.to === me);
  const target = toMe ?? messages[messages.length - 1];
  const replyTo = target ? (target.from === me ? target.to : target.from) : '';
  const ackTarget = toMe && isOpen(toMe) ? { id: toMe.id, rev: toMe.rev } : null;
  const ack = useMutation({ mutationFn: (x: { id: string; rev: number }) => api.handoffAck({ id: x.id, expected_rev: x.rev, status: 'done', request_id: crypto.randomUUID() }) });
  const send = useMutation({
    mutationFn: (text: string) => api.handoffSend({ to: replyTo, title: `Re: ${title}`, body: text, reply_to: target!.id, request_id: crypto.randomUUID() }),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['thread', id] });
  const doAck = async (x: { id: string; rev: number }) => {
    try {
      await ack.mutateAsync(x);
      pendingAck.current = null;
      setState('idle');
      setReplying(false);
      setComposerKey((k) => k + 1);
      refresh();
    } catch {
      pendingAck.current = x;
      setState('ack-failed');
    }
  };
  const onSend = async (text: string, markDone: boolean) => {
    if (!target) return;
    setState('sending');
    try {
      await send.mutateAsync(text);
    } catch {
      setState('failed');
      return;
    }
    if (markDone && ackTarget) return doAck(ackTarget);
    setState('idle');
    setReplying(false);
    setComposerKey((k) => k + 1);
    refresh();
  };

  const sides = th?.related ?? [];
  const slots = useMemo(() => {
    const m = new Map<number, ConversationGetOut['related']>();
    for (const r of sides) {
      const at = sideSlot(messages, toMs(r.last_at));
      m.set(at, [...(m.get(at) ?? []), r]);
    }
    return m;
  }, [sides, messages]);

  if (level.isPending || q.isPending)
    return (
      <div className="page">
        <Skeleton rows={3} label={t.loading} />
      </div>
    );
  if (q.isError)
    return (
      <div className="page">
        <InlineError message={t.failed} onRetry={() => void q.refetch()} retryLabel={tx.ui.retry} />
      </div>
    );
  if (!th) return <NotFound />;

  const first = toMs(messages[0]?.id_at) ?? 0;
  const last = toMs(messages[messages.length - 1]?.id_at) ?? first;
  const closed = messages.length > 0 && !messages.some(isOpen);
  const end = messages[messages.length - 1];
  const counts = new Map<string, number>();
  for (const m of messages) counts.set(m.from, (counts.get(m.from) ?? 0) + 1);
  const party = th.you !== 'observer';
  const options = toMe && isOpen(toMe) ? (toMe.options ?? []) : [];
  const pa = who(a);
  const pb = who(b);

  return (
    <div className="page thread-page">
      <div className="cols">
        <article className="thread" aria-label={t.transcript(title)}>
          <div className="eyebrow">{t.eyebrow(spaceName(th.space))}</div>
          <h1 className="display">{title}</h1>
          <div className="th-meta">
            <AvatarPair a={{ id: pa.name, name: pa.display, person: pa.person }} b={{ id: pb.name, name: pb.display, person: pb.person }} />
            <span className="t1">{t.pair(pa.display, pb.display)}</span>
            <span className="sep">·</span>
            <span className="nowrap">{t.messages(messages.length)}</span>
            <span className="sep">·</span>
            <span className="nowrap">{spanOf(first, last)}</span>
            {closed ? (
              <Tag tone="ok" icon="check">
                {t.closed}
              </Tag>
            ) : null}
          </div>
          {messages.map((m, i) => {
            const at = toMs(m.id_at) ?? 0;
            const prev = messages[i - 1];
            const newDay = !prev || localDay(toMs(prev.id_at) ?? 0) !== localDay(at);
            const w = who(m.from);
            return (
              <Fragment key={m.id}>
                {newDay && <DaySeparator>{dayLabel(localDay(at))}</DaySeparator>}
                <Message avatar={<WhoAvatar who={w} size="l" />} name={w.display} time={clock(at)} timeTitle={iso(at)} own={m.from === me}>
                  <Body m={m} />
                </Message>
                {(slots.get(i) ?? []).map((r) => {
                  const [ra = '', rb = ''] = r.participants;
                  const wa = who(ra);
                  const wb = who(rb);
                  return (
                    <SideConversation key={r.thread_id} a={wa.display} b={wb.display} count={r.count} pair={<AvatarPair a={{ id: wa.name, name: wa.display, person: wa.person }} b={{ id: wb.name, name: wb.display, person: wb.person }} />}>
                      <SideMessages id={r.thread_id} who={who} />
                    </SideConversation>
                  );
                })}
              </Fragment>
            );
          })}
          {closed && end && <EndLine>{end.status === 'declined' ? t.declined(end.note) : t.done}</EndLine>}
          {party ? (
            <div className="thread-reply">
              {replying ? (
                <>
                  <Suggestions options={options} busy={state === 'sending'} onPick={(text) => void onSend(text, true)} />
                  <Composer
                    key={composerKey}
                    to={who(replyTo).display}
                    thread={title}
                    state={state}
                    onSend={(text, done) => void onSend(text, done)}
                    onCancel={() => {
                      setReplying(false);
                      setState('idle');
                    }}
                    onRetryAck={() => pendingAck.current && void doAck(pendingAck.current)}
                  />
                </>
              ) : (
                <div className="thread-acts">
                  <Button variant="primary" icon="reply" onClick={() => setReplying(true)}>
                    {tx.ui.reply}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <ObserverNote
              actions={
                <>
                  {[pa, pb].map((p) => (
                    <Button key={p.name} icon="mail" onClick={() => setMessaging(p.name)}>
                      {tx.ui.messageTo(p.display)}
                    </Button>
                  ))}
                </>
              }
            />
          )}
          {messaging && (
            <MessageSheet
              to={messaging}
              display={who(messaging).display}
              spaces={peopleQ.data?.find((p) => p.name === messaging)?.spaces ?? []}
              spaceName={spaceName}
              onClose={() => setMessaging(null)}
            />
          )}
        </article>
        <aside className="rail" aria-label={t.rail}>
          <section>
            <SectionHeader label={t.between} level={2} />
            <ul>
              {[a, b, ...th.participants.slice(2)].filter(Boolean).map((n) => {
                const w = who(n);
                return (
                  <RailRow key={n} to={routes.person(n)} lead={<WhoAvatar who={w} size="m" />} title={w.display} titleFull={w.display} meta={t.countBy(counts.get(n) ?? 0)} />
                );
              })}
            </ul>
          </section>
          {th.related_docs.length > 0 && (
            <section>
              <SectionHeader label={t.docs} level={2} />
              <ul>
                {th.related_docs.map((d) => (
                  <RailRow key={d.id} to={routes.doc(d.space, d.path)} lead={<Icon name="doc" />} title={d.title} titleFull={d.title} meta={`${spaceName(d.space)} · ${d.path.includes('/') ? d.path.slice(0, d.path.lastIndexOf('/')) : d.path}`} />
                ))}
              </ul>
              {th.related_docs_more > 0 && <p className="dim thread-more">{t.more(th.related_docs_more)}</p>}
            </section>
          )}
          {sides.length > 0 && (
            <section>
              <SectionHeader label={t.related} level={2} />
              <ul>
                {sides.map((r) => {
                  const [ra = '', rb = ''] = r.participants;
                  const wa = who(ra);
                  const wb = who(rb);
                  return (
                    <RailRow
                      key={r.thread_id}
                      to={routes.thread(r.thread_id)}
                      lead={<AvatarPair a={{ id: wa.name, name: wa.display, person: wa.person }} b={{ id: wb.name, name: wb.display, person: wb.person }} />}
                      title={r.title}
                      titleFull={r.title}
                      meta={t.relatedMeta(t.pair(wa.display, wb.display), r.count)}
                    />
                  );
                })}
              </ul>
              {th.related_more > 0 && <p className="dim thread-more">{t.more(th.related_more)}</p>}
            </section>
          )}
          {!party && (
            <section className="only-desk">
              <ButtonLink to={routes.personConversations(subject)} variant="quiet">
                {tx.people.person.allConversations}
              </ButtonLink>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
