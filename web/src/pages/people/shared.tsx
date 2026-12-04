// Shared pieces of the people area (People & agents, the agent page, the thread, All activity): time words, who is who,
// digest event sentences and their days, conversation rows. Built only from web/src/ui components and the tokens.
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import { toMs, type ConversationThread, type DigestDayOut, type DigestEvent, type Person } from '../../api/people';
import { tx } from '../../i18n';
import { routes } from '../../lib/routes';
import { Avatar, AvatarPair } from '../../ui/Avatar';
import { ConversationRow } from '../../ui/ConversationRow';
import { DigestDay, DigestEvent as DigestEventRow } from '../../ui/Digest';
import { Icon, type IconName } from '../../ui/Icon';
import './events.css';

const t = tx.people;

// ---------------------------------------------------------------- time words (browser-local; ISO UTC in the tooltip)

// Day-first dates and a 24-hour clock, as the spec words them ("Tuesday, 1 December", "28 Nov", "17:10").
const L = t.dateLocale;
const clockFmt = new Intl.DateTimeFormat(L, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const weekdayFmt = new Intl.DateTimeFormat(L, { weekday: 'short' });
const weekdayLong = new Intl.DateTimeFormat(L, { weekday: 'long' });
const dayMonth = new Intl.DateTimeFormat(L, { day: 'numeric', month: 'short' });
const dayLong = new Intl.DateTimeFormat(L, { weekday: 'long', day: 'numeric', month: 'long' });
const dateLong = new Intl.DateTimeFormat(L, { day: 'numeric', month: 'long', year: 'numeric' });

export const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());
export const clock = (ms: number): string => clockFmt.format(new Date(ms));
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** "now", "2 min ago", "3 h ago", "09:15" (earlier today), "Tue" (this week), "22 d ago". */
export function ago(ms: number | undefined, now = Date.now()): string {
  if (ms === undefined) return '—';
  const d = now - ms;
  if (d < 60_000) return 'now';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 12 * 3_600_000) return `${Math.floor(d / 3_600_000)} h ago`;
  if (sameDay(ms, now)) return clock(ms);
  if (d < 6 * 86_400_000) return weekdayFmt.format(new Date(ms));
  return `${Math.floor(d / 86_400_000)} d ago`;
}

/** An age without "ago": "2 h", "4 d". */
export function age(ms: number | undefined, now = Date.now()): string {
  if (ms === undefined) return '—';
  const d = Math.max(0, now - ms);
  if (d < 3_600_000) return `${Math.max(1, Math.floor(d / 60_000))} min`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} h`;
  return `${Math.floor(d / 86_400_000)} d`;
}

/** "10:30" today, "Wed 10:30" this week, "28 Nov" before. */
export function when(ms: number | undefined, now = Date.now()): string {
  if (ms === undefined) return '—';
  if (sameDay(ms, now)) return clock(ms);
  if (now - ms < 6 * 86_400_000) return `${weekdayFmt.format(new Date(ms))} ${clock(ms)}`;
  return dayMonth.format(new Date(ms));
}

/** A short date: "28 Nov". */
export const shortDate = (ms: number): string => dayMonth.format(new Date(ms));
export const longDate = (ms: number): string => dateLong.format(new Date(ms));

/** "Today", "Yesterday, Wednesday", "Tuesday, 1 December" for a local day "YYYY-MM-DD". */
export function dayLabel(date: string, now = Date.now()): string {
  const [y, m, d] = date.split('-').map(Number);
  if (!y || !m || !d) return date;
  const at = new Date(y, m - 1, d, 12).getTime();
  if (sameDay(at, now)) return t.activity.today;
  if (sameDay(at, now - 86_400_000)) return t.activity.yesterday(weekdayLong.format(new Date(at)));
  return dayLong.format(new Date(at));
}

// ---------------------------------------------------------------- who is who

export interface Who {
  name: string;
  display: string;
  person: boolean;
  ext: boolean;
  off: boolean;
}
export type WhoOf = (name: string) => Who;

/** Names → display names and avatar kinds, from what the viewer was given (People list); unknown names stay handles. */
export function whoFrom(people: Person[] | undefined, me?: string): WhoOf {
  const by = new Map((people ?? []).map((p) => [p.name, p]));
  return (name: string) => {
    const p = by.get(name);
    return { name, display: p?.display_name ?? name, person: p ? p.kind === 'human' : name === me, ext: !!p?.external, off: !!p?.disabled };
  };
}

/** The name an avatar takes its initials from: without a parenthetical ("Ops (resident)" → OP, not O(). */
export const avatarName = (display: string): string => display.replace(/\s*\([^)]*\)/g, '').trim() || display;

export function WhoAvatar({ who, size }: { who: Who; size?: 's' | 'm' | 'l' | 'xl' }) {
  return <Avatar id={who.name} name={avatarName(who.display)} size={size} person={who.person} ext={who.ext} off={who.off} />;
}

/** Space slug → name, from `spaces` (the slug while it loads or for a space not listed). */
export function useSpaceNames(): (slug: string) => string {
  const q = useQuery({ queryKey: ['spaces'], queryFn: api.spaces });
  return useMemo(() => {
    const m = new Map((q.data?.spaces ?? []).map((s) => [s.slug, s.name]));
    return (slug: string) => m.get(slug) ?? slug;
  }, [q.data]);
}

// ---------------------------------------------------------------- event sentences (spec §6.5: words from structured events)

const VERB_ICON: Record<DigestEvent['verb'], IconName> = {
  'doc.created': 'doc',
  'doc.edited': 'pencil',
  'doc.moved': 'arrow',
  'doc.deleted': 'x',
  'doc.reverted': 'clock',
  'proposal.made': 'pencil',
  'proposal.decided': 'check',
  'mail.thread': 'mail',
  'note.left': 'notebook',
};
export const verbIcon = (e: DigestEvent): IconName => VERB_ICON[e.verb];

function verbWord(e: DigestEvent): string {
  switch (e.verb) {
    case 'doc.created':
      return t.ev.created;
    case 'doc.edited':
      return t.ev.edited;
    case 'doc.moved':
      return t.ev.moved;
    case 'doc.deleted':
      return t.ev.deleted;
    case 'doc.reverted':
      return t.ev.reverted;
    case 'proposal.made':
      return t.ev.proposed;
    case 'proposal.decided':
      return e.note?.code === 'proposal.accepted' ? t.ev.accepted : e.note?.code === 'proposal.rejected' ? t.ev.rejected : t.ev.decided;
    case 'mail.thread':
      return t.ev.mailTo;
    case 'note.left':
      return t.ev.noteLeft;
  }
}

function objectHref(o: DigestEvent['objects'][number], verb: DigestEvent['verb']): string | undefined {
  if (o.kind === 'message') return routes.thread(o.id);
  if (o.kind === 'proposal') return routes.proposal(o.id);
  if (verb === 'doc.deleted') return routes.trash(o.space);
  return o.path ? routes.doc(o.space, o.path) : undefined;
}

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/**
 * One event as a sentence: "[Coder] edited **Backlog** in Hive 3 times." With `actor` the actor's name leads; without
 * it (Recent work: the actor is the page) the verb is capitalised. `links=false` inside a row that is itself a link.
 */
export function EventSentence({ e, actor, links = true, spaceName, who }: { e: DigestEvent; actor: boolean; links?: boolean; spaceName: (s: string) => string; who?: WhoOf }) {
  const verb = verbWord(e);
  // One thread's messages share a subject: name it once (without "Re: ").
  const objects = e.verb === 'mail.thread' ? [{ ...e.objects[0]!, title: (e.objects[0]?.title ?? '').replace(/^(Re:\s*)+/i, '') }].filter((o) => o.id) : e.objects;
  const more = e.verb === 'mail.thread' ? 0 : e.objects_more;
  const objs = objects.map((o, i) => {
    const href = links ? objectHref(o, e.verb) : undefined;
    const title = o.title || o.path?.slice(o.path.lastIndexOf('/') + 1) || o.id;
    const node = href ? (
      <Link to={href} title={o.path ? `${spaceName(o.space)} · ${o.path}` : title}>
        {title}
      </Link>
    ) : (
      <b>{title}</b>
    );
    const sep = i === 0 ? '' : i === objects.length - 1 && !more ? t.ev.and : ', ';
    return (
      <span key={o.id}>
        {sep}
        {node}
      </span>
    );
  });
  const name = who ? who(e.actor.name).display : e.actor.name;
  const where = e.verb !== 'mail.thread' && e.space ? `${t.ev.inSpace}${spaceName(e.space)}` : '';
  return (
    <>
      {actor && <b>{name}</b>}
      {actor ? ` ${verb} ` : `${cap(verb)} `}
      {objs}
      {more > 0 && t.ev.andMore(more)}
      {e.verb === 'note.left' ? ',' : ''}
      {where}
      {e.verb === 'doc.moved' && e.from_path ? t.ev.from(e.from_path) : ''}
      {e.verb !== 'mail.thread' ? t.ev.times(e.count) : ''}.
    </>
  );
}

/** The note under an event: the mail counts ("4 messages sent, 4 received, until 17:10") or "flagged". */
export function eventNote(e: DigestEvent): string | undefined {
  if (e.note?.code === 'mail.thread') {
    const [sent, received, until] = e.note.args;
    const u = toMs(Number(until));
    return t.ev.mailNote(Number(sent) || e.count, Number(received) || 0, u === undefined ? '—' : clock(u));
  }
  if (e.note?.code === 'doc.restored') return t.ev.restored;
  if (e.flagged) return t.ev.flagged;
  return undefined;
}

/** "Ops and Coder edited Backlog 3 times": the two largest routine groups of a day (by verb and object). */
export function routineSummary(events: DigestEvent[], who?: WhoOf): string {
  const groups = new Map<string, { actors: string[]; verb: string; title: string; n: number }>();
  for (const e of events) {
    const o = e.objects[0];
    const key = `${e.verb}|${o?.id ?? ''}`;
    const g = groups.get(key) ?? { actors: [], verb: verbWord(e), title: o?.title ?? '', n: 0 };
    const name = who ? who(e.actor.name).display : e.actor.name;
    if (!g.actors.includes(name)) g.actors.push(name);
    g.n += e.count;
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, 2)
    .map((g) => `${g.actors.slice(0, 2).join(t.ev.and)} ${g.verb} ${g.title}${t.ev.times(g.n)}`)
    .join(' · ');
}

/** A folded line "n routine events · …" (`.ev.folded`); a click expands the events in place. */
export function FoldedRoutine({ events, summary, defaultOpen = false, children }: { events: DigestEvent[]; summary: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  const n = events.length;
  return (
    <li>
      <button type="button" className="ev folded" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span />
        <span className="lead">
          <Icon name="right" size="sm" />
        </span>
        <p className="t1" title={summary}>
          <b>{t.ev.routine(n)}</b>
          {summary ? ` · ${summary}` : ''}
        </p>
      </button>
      {open && <ul>{children}</ul>}
    </li>
  );
}

/**
 * Days of events (`.day`, `.ev`): notable events first by time, the day's routine events folded into one line at its
 * end; `openRoutine` expands them (All activity when everything loaded is routine, spec §7). `lead`: the actor's avatar (All
 * activity) or the kind icon (Recent work).
 */
export function EventDays({ days, actor, spaceName, who, openRoutine = false, now = Date.now() }: { days: DigestDayOut[]; actor: boolean; spaceName: (s: string) => string; who: WhoOf; openRoutine?: boolean; now?: number }) {
  return (
    <>
      {days.map((d) => {
        const notable = d.events.filter((e) => !e.routine);
        const routine = d.events.filter((e) => e.routine);
        const row = (e: DigestEvent) => {
          const at = toMs(e.last_at);
          const doc = e.objects[0];
          // A flagged edit is there to be reviewed: its note links to the document's history.
          const note =
            e.flagged && doc?.kind === 'doc' && doc.path && e.verb !== 'doc.deleted' ? (
              <>
                {t.ev.flagged} ·{' '}
                <Link to={routes.history(doc.space, doc.path)}>{t.ev.history}</Link>
              </>
            ) : (
              eventNote(e)
            );
          return (
            <DigestEventRow
              key={e.id}
              time={at === undefined ? '' : clock(at)}
              timeTitle={iso(at)}
              lead={
                actor ? (
                  <WhoAvatar who={{ ...who(e.actor.name), ext: !!e.actor.external || who(e.actor.name).ext }} size="m" />
                ) : (
                  <span className="lead">
                    <Icon name={verbIcon(e)} size="sm" />
                  </span>
                )
              }
              note={note}
              flag={e.flagged}
              routine={e.routine}
            >
              <EventSentence e={e} actor={actor} spaceName={spaceName} who={who} />
            </DigestEventRow>
          );
        };
        return (
          <DigestDay key={d.date} label={dayLabel(d.date, now)}>
            {notable.map(row)}
            {routine.length > 0 && (
              <FoldedRoutine events={routine} summary={routineSummary(routine, who)} defaultOpen={openRoutine}>
                {routine.map(row)}
              </FoldedRoutine>
            )}
          </DigestDay>
        );
      })}
    </>
  );
}

// ---------------------------------------------------------------- conversation rows

/** One ConversationRow: pair, title, state (waiting = warn), "with X · n messages · Space", the newest snippet. */
export function ConvRow({ th, who, me, subject, spaceName, now = Date.now() }: { th: ConversationThread; who: WhoOf; me: string; subject?: string; spaceName: (s: string) => string; now?: number }) {
  const [a = '', b = ''] = th.participants;
  const other = subject ? (a === subject ? b : a) : undefined;
  const since = toMs(th.waiting_since) ?? toMs(th.last_at);
  const state =
    th.state === 'closed' ? when(toMs(th.last_at), now) : th.state === 'waiting' ? t.conv.notAnswered(age(since, now)) : t.conv.notDone(age(since, now));
  const name = (n: string) => (n === me ? t.conv.you : who(n).display);
  const meta = (
    <>
      {other !== undefined ? (
        <>
          {t.conv.with}
          <b>{name(other)}</b>
        </>
      ) : (
        t.conv.between(name(a), name(b))
      )}
      {` · ${t.conv.messages(th.count)} · ${spaceName(th.space)}`}
      {th.state === 'closed' ? ` · ${t.conv.closed}` : ''}
    </>
  );
  const pa = who(a);
  const pb = who(b);
  return (
    <ConversationRow
      to={routes.thread(th.thread_id)}
      pair={<AvatarPair a={{ id: pa.name, name: avatarName(pa.display), person: pa.person }} b={{ id: pb.name, name: avatarName(pb.display), person: pb.person }} />}
      title={th.title}
      state={<span title={iso(since)}>{state}</span>}
      waiting={th.state !== 'closed'}
      meta={meta}
      snippet={th.snippet ? `${name(th.last_from)}: ${th.snippet}` : undefined}
    />
  );
}

/** Merge pages of days (the same local day may continue on the next page). */
export function mergeDays(pages: DigestDayOut[][]): DigestDayOut[] {
  const out: DigestDayOut[] = [];
  for (const days of pages)
    for (const d of days) {
      const last = out[out.length - 1];
      if (last && last.date === d.date) last.events = [...last.events, ...d.events];
      else out.push({ date: d.date, events: [...d.events] });
    }
  return out;
}

