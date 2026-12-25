// "Since your last visit" (spec §6.5): days newest first; per day the events already on the waiting list fold into
// one line at the top, the notable events follow (at most 12 on Today), routine events fold into one line at the end.
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { DigestEvent, DigestObject, DigestOut } from '../../api/today';
import { tx } from '../../i18n';
import { noteText } from '../../lib/events';
import { PersonName, useAvatarOf, useDisplayOf, type DisplayOf } from '../../lib/names';
import { routes } from '../../lib/routes';
import { Avatar } from '../../ui/Avatar';
import { DigestDay, DigestEvent as Ev } from '../../ui/Digest';
import { Icon } from '../../ui/Icon';
import { openMessage } from './rows';
import { clock, dayLabel, iso } from './words';

const t = tx.today;
export const NOTABLE_MAX = 12;

export function objectLink(o: DigestObject): string | undefined {
  if (o.kind === 'message') return openMessage(o.id);
  if (o.kind === 'proposal') return routes.proposal(o.id);
  return o.path ? routes.doc(o.space, o.path) : undefined;
}

function Obj({ o }: { o: DigestObject }) {
  const to = objectLink(o);
  return to ? <Link to={to}>{o.title}</Link> : <b>{o.title}</b>;
}

/**
 * What a sentence names: a conversation's messages all carry its title, with or without "Re:", so it is named once (the
 * newest message leads there) and the note below counts the messages.
 */
export function namedObjects(e: DigestEvent): { objects: DigestObject[]; more: number } {
  if (e.verb !== 'mail.thread') return { objects: e.objects, more: e.objects_more };
  const seen = new Map<string, DigestObject>();
  for (const o of e.objects) {
    const title = o.title.replace(/^(?:\s*re:\s*)+/i, '');
    if (!seen.has(title.toLowerCase())) seen.set(title.toLowerCase(), { ...o, title });
  }
  return { objects: [...seen.values()], more: 0 };
}

/** One event as a sentence: "**Ops** edited **Backlog** 3 times in Hive." (the actor by display name, handle as tooltip) */
export function Sentence({ e, spaceName }: { e: DigestEvent; spaceName: (slug: string) => string }) {
  const display = useDisplayOf();
  const { objects, more } = namedObjects(e);
  const objs = objects.map((o, i) => (
    <span key={o.id}>
      {i > 0 && ', '}
      <Obj o={o} />
    </span>
  ));
  const where = e.verb === 'mail.thread' ? '' : t.inSpace(spaceName(e.space));
  return (
    <>
      <PersonName handle={e.actor.name} display={display(e.actor.name)} /> {t.verb[e.verb] ?? e.verb} {objs}
      {more > 0 && t.andMore(more)}
      {e.verb === 'doc.edited' && t.times(e.count)}
      {e.from_path && t.fromPath(e.from_path)}
      {where}.
    </>
  );
}

function Lead({ e }: { e: DigestEvent }) {
  return <Avatar {...useAvatarOf()(e.actor.name, e.actor.kind, e.actor.external)} size="m" />;
}

/** Flagged first; otherwise the note in words (`noteText`: never the raw template arguments). */
function noteOf(e: DigestEvent): ReactNode {
  if (e.flagged) return t.flagged;
  return noteText(e.note, e.count);
}

/** A short phrase of an event for a folded line: "Ops edited Backlog 3 times". */
function phrase(e: DigestEvent, display: DisplayOf): string {
  return `${display(e.actor.name)} ${t.verb[e.verb] ?? e.verb} ${namedObjects(e).objects[0]?.title ?? ''}${e.verb === 'doc.edited' ? t.times(e.count) : ''}`.trim();
}

/**
 * A folded line (`.ev.folded`, the look of DigestFolded): "3 already above · …" or "4 routine events · …"; a click
 * expands the events in place. Own component because DigestFolded's fixed label does not take the singular.
 */
function Folded({ label, summary, events, spaceName }: { label: string; summary: string; events: DigestEvent[]; spaceName: (s: string) => string }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button type="button" className="ev folded" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span />
        <span className="lead">
          <Icon name="right" size="sm" />
        </span>
        <p className="t1">
          <b>{label}</b> · {summary}
        </p>
      </button>
      {open && <ul>{events.map((e) => row(e, spaceName))}</ul>}
    </li>
  );
}

function row(e: DigestEvent, spaceName: (s: string) => string) {
  return (
    <Ev key={e.id} time={clock(e.last_at)} timeTitle={iso(e.last_at)} lead={<Lead e={e} />} note={noteOf(e)} flag={e.flagged} routine={e.routine}>
      <Sentence e={e} spaceName={spaceName} />
    </Ev>
  );
}

/** Notable events of the window (for the ledes). */
export function notableOf(d: DigestOut | undefined): DigestEvent[] {
  return (d?.days ?? []).flatMap((x) => x.events).filter((e) => !e.routine);
}

export function SinceDays({ data, now, spaceName, waitingIds }: { data: DigestOut; now: number; spaceName: (slug: string) => string; waitingIds: Set<string> }) {
  const display = useDisplayOf();
  let budget = NOTABLE_MAX;
  const days = data.days.filter((d) => d.events.length > 0);
  if (days.length === 0) return <p className="today-empty">{t.nothingChanged}</p>;
  return (
    <div className="today-since">
      {days.map((d) => {
        const above = d.events.filter((e) => e.waiting_item !== undefined || e.objects.some((o) => waitingIds.has(o.id)));
        const rest = d.events.filter((e) => !above.includes(e));
        const notable = rest.filter((e) => !e.routine);
        const routine = rest.filter((e) => e.routine);
        const take = notable.slice(0, Math.max(0, budget));
        budget -= take.length;
        if (!above.length && !take.length && !routine.length) return null;
        const groups = [...routine].sort((a, b) => b.count - a.count).slice(0, 2).map((e) => phrase(e, display));
        return (
          <DigestDay key={d.date} label={dayLabel(d.date, now)}>
            {above.length > 0 && <Folded label={t.alreadyAbove(above.length)} summary={above.slice(0, 2).map((e) => phrase(e, display)).join('; ')} events={above} spaceName={spaceName} />}
            {take.map((e) => row(e, spaceName))}
            {routine.length > 0 && (
              <Folded label={t.routineEvents(routine.reduce((n, e) => n + e.count, 0))} summary={groups.join(' · ')} events={routine} spaceName={spaceName} />
            )}
          </DigestDay>
        );
      })}
    </div>
  );
}
