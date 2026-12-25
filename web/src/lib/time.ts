// The one place that turns a time into words (0.8.0): 24-hour clock and day-first dates on every screen, in the viewer's
// time zone. Screens never build their own Intl.DateTimeFormat (test/time.test.ts checks this).
import { tx } from '../i18n';

export type When = number | string;

const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(tx.locale, o);
const HM = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const WEEKDAY = fmt({ weekday: 'long' });
const WEEKDAY_SHORT = fmt({ weekday: 'short' });
const DAY_MON = fmt({ day: 'numeric', month: 'short' });
const DAY_MON_YEAR = fmt({ day: 'numeric', month: 'short', year: 'numeric' });
const DAY_LONG = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
const DAY = 86_400_000;

const ms = (at: When): number => (typeof at === 'number' ? at : new Date(at).getTime());
/** Formats a valid time; an unreadable one is shown as it came. */
const safe = (at: When, f: (n: number) => string): string => {
  const n = ms(at);
  return Number.isNaN(n) ? String(at) : f(n);
};
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
const sameYear = (a: number, b: number) => new Date(a).getFullYear() === new Date(b).getFullYear();
const thisWeek = (n: number, now: number) => now - n < 6 * DAY && n <= now;

/** "17:10" */
export const clock = (at: When): string => safe(at, (n) => HM.format(n));
/** "Tue" / "Tuesday" */
export const weekdayShort = (at: When): string => safe(at, (n) => WEEKDAY_SHORT.format(n));
export const weekday = (at: When): string => safe(at, (n) => WEEKDAY.format(n));
/** "1 Dec", with the year when it is not this one: "1 Dec 2025". */
export const shortDate = (at: When, now: number = Date.now()): string => safe(at, (n) => (sameYear(n, now) ? DAY_MON : DAY_MON_YEAR).format(n));
/** "1 Dec 2026" */
export const fullDate = (at: When): string => safe(at, (n) => DAY_MON_YEAR.format(n));
/** "Tuesday 1 December" */
export const longDay = (at: When): string => safe(at, (n) => DAY_LONG.format(n));
/** "1 Dec 2026, 17:10" */
export const dateTime = (at: When): string => safe(at, (n) => `${DAY_MON_YEAR.format(n)}, ${HM.format(n)}`);
/** "Tue 1 Dec, 17:10" */
export const dayAndClock = (at: When): string => safe(at, (n) => `${WEEKDAY_SHORT.format(n)} ${DAY_MON.format(n)}, ${HM.format(n)}`);

/** A row's time: "15:33" today, "Wed" within the last 6 days, "28 Nov" this year, "28 Nov 2025" before. */
export const shortWhen = (at: When, now: number = Date.now()): string =>
  safe(at, (n) => (sameDay(n, now) ? clock(n) : thisWeek(n, now) ? weekdayShort(n) : shortDate(n, now)));
/** The same with the time of day: "15:33" today, "Wed 15:33" within the last 6 days, "28 Nov, 15:33" before. */
export const whenWithClock = (at: When, now: number = Date.now()): string =>
  safe(at, (n) => (sameDay(n, now) ? clock(n) : thisWeek(n, now) ? `${weekdayShort(n)} ${clock(n)}` : `${shortDate(n, now)}, ${clock(n)}`));
