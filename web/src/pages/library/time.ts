// Short times for rows (spec §5.1: never cut, tabular figures; (f) browser-local time, ISO UTC in the tooltip).
import { tx } from '../../i18n';

const clock = new Intl.DateTimeFormat(tx.locale, { hour: 'numeric', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(tx.locale, { weekday: 'short' });
const dayMonth = new Intl.DateTimeFormat(tx.locale, { day: 'numeric', month: 'short' });
const dayMonthYear = new Intl.DateTimeFormat(tx.locale, { day: 'numeric', month: 'short', year: 'numeric' });
const DAY = 86_400_000;

/** "15:33" today, "Wed" within the last 6 days, "Nov 28" this year, "Nov 28, 2025" before. */
export function shortWhen(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const n = new Date(now);
  if (n.toDateString() === d.toDateString()) return clock.format(d);
  if (now - d.getTime() < 6 * DAY && d.getTime() <= now) return weekday.format(d);
  return d.getFullYear() === n.getFullYear() ? dayMonth.format(d) : dayMonthYear.format(d);
}

/** "Wed 15:33" within the last 6 days, "Nov 28, 15:33" otherwise. */
export function whenWithClock(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = now - d.getTime() < 6 * DAY && d.getTime() <= now ? weekday.format(d) : dayMonth.format(d);
  return `${day} ${clock.format(d)}`;
}

/** The ISO UTC time for a tooltip. */
export const isoTitle = (iso: string): string => new Date(iso).toISOString();

/** Days between `iso` and now (whole days, never negative). */
export const ageDays = (iso: string, now: number = Date.now()): number => Math.max(0, Math.floor((now - new Date(iso).getTime()) / DAY));
