// Wording of Today (spec §6.5, §6.7, §6.8): pure functions of server data and the local clock (assumption (f):
// browser-local time, ISO UTC in tooltips). Kept apart from the components so the rules are unit-tested.
import type { TodayItem, TodayOut } from '../../api/today';
import { tx } from '../../i18n';

const t = tx.today;
const loc = tx.locale;
const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(loc, o);
const HM = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const WEEKDAY = fmt({ weekday: 'long' });
const WEEKDAY_SHORT = fmt({ weekday: 'short' });
const DAY_MON = fmt({ day: 'numeric', month: 'short' });
const DAY_MONTH = fmt({ day: 'numeric', month: 'long' });
const FULL = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
const VISIT = fmt({ weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export type DayPart = 'morning' | 'afternoon' | 'evening';
/** 05–12 morning, 12–18 afternoon, 18–05 evening (§6.5). */
export function dayPart(at: number): DayPart {
  const h = new Date(at).getHours();
  return h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 18 ? 'afternoon' : 'evening';
}

const midnight = (at: number) => {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
/** Whole local days between two times (0 = same day, 1 = yesterday). */
export function daysBetween(earlier: number, later: number): number {
  return Math.round((midnight(later) - midnight(earlier)) / 86_400_000);
}

export const clock = (at: number) => HM.format(at);
export const iso = (at: number) => new Date(at).toISOString();
export const visitLabel = (at: number) => VISIT.format(at);
export const eyebrowDate = (at: number) => FULL.format(at);

/**
 * The "since" phrase of §6.5, lower case: same day "since 14:20"; yesterday "since yesterday evening"; 2–6 days
 * "since Tuesday evening"; else "since 24 Nov". No previous visit: "in the last 7 days".
 */
export function sincePhrase(prev: number | null, now: number): string {
  if (prev === null) return t.since.week;
  const days = daysBetween(prev, now);
  if (days <= 0) return t.since.clock(clock(prev));
  if (days === 1) return t.since.yesterday(t.dayPart[dayPart(prev)]);
  if (days <= 6) return t.since.weekday(WEEKDAY.format(prev), t.dayPart[dayPart(prev)]);
  return t.since.date(DAY_MON.format(prev));
}

/** The age on a row: "now", "12 min", "2 h", "yesterday", "3 d". */
export function ageLabel(ageMs: number): string {
  const min = Math.floor(ageMs / 60_000);
  if (min < 1) return t.ago.now;
  if (min < 60) return t.ago.min(min);
  const h = Math.floor(min / 60);
  if (h < 24) return t.ago.h(h);
  if (h < 48) return t.ago.yesterday;
  return t.ago.d(Math.floor(h / 24));
}

/** The due Tag: "due today 12:00", "due tomorrow 09:00", "due Fri", "due 24 Dec", "overdue"; `soon` = within 48 h. */
export function dueLabel(due: number, now: number): { text: string; soon: boolean } {
  const soon = due <= now + 48 * 3_600_000;
  if (due < now) return { text: t.due.overdue, soon: true };
  const days = daysBetween(now, due);
  if (days === 0) return { text: t.due.today(clock(due)), soon };
  if (days === 1) return { text: t.due.tomorrow(clock(due)), soon };
  if (days <= 6) return { text: t.due.weekday(WEEKDAY_SHORT.format(due)), soon };
  return { text: t.due.date(DAY_MON.format(due)), soon };
}

/** A deadline in the lede: "at 12:00 today", "on Friday", "on 24 Dec". */
export function dueWhen(due: number, now: number): string {
  const days = daysBetween(now, due);
  if (days <= 0) return t.at(clock(due));
  if (days <= 6) return t.on(WEEKDAY.format(due));
  return t.on(DAY_MON.format(due));
}

/** The day label of the digest: "Today", "Yesterday, Wednesday", "Tuesday, 1 December". */
export function dayLabel(date: string, now: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const at = new Date(y!, (m ?? 1) - 1, d ?? 1, 12).getTime();
  const days = daysBetween(at, now);
  if (days === 0) return t.today;
  if (days === 1) return t.yesterdayDay(WEEKDAY.format(at));
  return `${WEEKDAY.format(at)}, ${DAY_MONTH.format(at)}`;
}

/** "Wed", "28 Nov": the right meta of a rail row. */
export function shortWhen(at: number, now: number): string {
  const days = daysBetween(at, now);
  if (days === 0) return clock(at);
  if (days <= 6) return WEEKDAY_SHORT.format(at);
  return DAY_MON.format(at);
}

/** "Today 09:40", "Yesterday 18:00", "Tuesday": the meta of an activity row. */
export function activityWhen(at: number, now: number): string {
  const days = daysBetween(at, now);
  if (days === 0) return `${t.today} ${clock(at)}`;
  if (days === 1) return `${t.yesterday} ${clock(at)}`;
  if (days <= 6) return WEEKDAY.format(at);
  return DAY_MON.format(at);
}

/** "yesterday", "on Tuesday", "on 24 Nov": when a document was read. */
export function readWhen(at: number, now: number): string {
  const days = daysBetween(at, now);
  if (days === 0) return clock(at);
  if (days === 1) return t.ago.yesterday;
  if (days <= 6) return t.on(WEEKDAY.format(at));
  return t.on(DAY_MON.format(at));
}

export interface Lede {
  /** The bold opening ("Nine things wait for you"). */
  bold: string;
  /** The rest of the first sentence and the deadline sentence. */
  rest: string;
  /** Desktop only: "Since Tuesday evening four agents changed four documents." */
  desk?: string;
}

/** Distinct agents and documents of document events (the lede's second sentence, §6.8). */
export function changedBy(events: { actor: { name: string; kind?: string }; verb: string; objects: { kind: string; id: string }[] }[]): { agents: number; docs: number } {
  const agents = new Set<string>();
  const docs = new Set<string>();
  for (const e of events) {
    if (!e.verb.startsWith('doc.') && e.verb !== 'note.left') continue;
    if (e.actor.kind !== 'agent') continue;
    agents.add(e.actor.name);
    for (const o of e.objects) if (o.kind === 'doc') docs.add(o.id);
  }
  return { agents: agents.size, docs: docs.size };
}

/** The lede of the normal state (§6.8). Deadlines: the items with `due_at`, soonest first, at most two named. */
export function lede(data: Pick<TodayOut, 'counts' | 'items' | 'visit' | 'now'>, changed?: { agents: number; docs: number }): Lede {
  const n = data.counts.total;
  const since = sincePhrase(data.visit.prev_visit_at, data.now);
  let rest = data.counts.new_since_visit > 0 && data.visit.prev_visit_at !== null ? t.newOf(data.counts.new_since_visit, since) : '';
  rest += '.';
  const due = data.items.filter((i): i is TodayItem & { due_at: number } => i.due_at !== undefined).sort((a, b) => a.due_at - b.due_at);
  if (due.length > 0) {
    const named = due.slice(0, 2).map((i) => t.dueAt(i.title, dueWhen(i.due_at, data.now)));
    rest += ` ${t.deadlines(due.length)}${named.join(t.and)}${due.length > 2 ? t.andMore(due.length - 2) : ''}.`;
  }
  const desk = changed && changed.agents > 0 ? ` ${t.agentsChanged(since, changed.agents, changed.docs)}` : undefined;
  return { bold: t.waitN(n), rest, ...(desk ? { desk } : {}) };
}

/** The quiet lede (§6.7.1): "A quiet morning: nothing is waiting for you, and since … the agents did only routine work." */
export function quietLede(data: Pick<TodayOut, 'visit' | 'now'>, events: { notable: number; routine: number }, changed?: { agents: number; docs: number }): { lead: string; bold: string; rest: string } {
  const since = sincePhrase(data.visit.prev_visit_at, data.now);
  const rest =
    events.notable > 0 && changed && changed.agents > 0
      ? t.quietChanged(since, changed.agents, changed.docs)
      : events.notable > 0 || events.routine > 0
        ? t.quietRoutine(since)
        : t.quietNothing(since);
  return { lead: t.quietLead(t.quietPart[dayPart(data.now)]), bold: t.nothingWaits, rest };
}

/** "Alex" from "alex" (the session has no display name). */
export const firstName = (name: string) => tx.today.cap(name.split(/[\s._-]+/)[0] ?? name);
