// Row times of the Library and the document pages: the shared formatter (lib/time.ts) plus the tooltip and the age.
export { shortWhen, whenWithClock } from '../../lib/time';

/** The ISO UTC time for a tooltip. */
export const isoTitle = (iso: string): string => new Date(iso).toISOString();

/** Days between `iso` and now (whole days, never negative). */
export const ageDays = (iso: string, now: number = Date.now()): number => Math.max(0, Math.floor((now - new Date(iso).getTime()) / 86_400_000));
