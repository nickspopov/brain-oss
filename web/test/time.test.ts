import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatClock, formatTime } from '../src/lib/format';
import { clock, dateTime, dayAndClock, longDay, shortDate, shortWhen, whenWithClock } from '../src/lib/time';

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const NOW = at(2026, 12, 2, 18, 0);

describe('one date and time style', () => {
  it('uses a 24-hour clock and day-first dates', () => {
    expect(clock(at(2026, 12, 1, 0, 5))).toBe('00:05');
    expect(clock(at(2026, 12, 1, 17, 10))).toBe('17:10');
    expect(dateTime(at(2026, 12, 1, 17, 10))).toBe('1 Dec 2026, 17:10');
    expect(longDay(at(2026, 12, 1))).toBe('Tuesday 1 December');
    expect(dayAndClock(at(2026, 12, 1, 9, 5))).toBe('Tue 1 Dec, 09:05');
    expect(shortDate(at(2026, 11, 28), NOW)).toBe('28 Nov');
    expect(shortDate(at(2025, 11, 28), NOW)).toBe('28 Nov 2025');
  });

  it('shortens row times by age', () => {
    expect(shortWhen(at(2026, 12, 2, 9, 0), NOW)).toBe('09:00');
    expect(shortWhen(at(2026, 11, 30, 9, 0), NOW)).toBe('Mon');
    expect(shortWhen(at(2026, 11, 3, 9, 0), NOW)).toBe('3 Nov');
    expect(whenWithClock(at(2026, 12, 2, 9, 0), NOW)).toBe('09:00');
    expect(whenWithClock(at(2026, 11, 30, 9, 0), NOW)).toBe('Mon 09:00');
    expect(whenWithClock(at(2026, 11, 3, 9, 0), NOW)).toBe('3 Nov, 09:00');
  });

  it('is what the older helpers return, and an unreadable time is shown as it came', () => {
    const iso = new Date(at(2026, 12, 1, 17, 10)).toISOString();
    expect(formatTime(iso)).toBe('1 Dec 2026, 17:10');
    expect(formatClock(iso, NOW)).toBe('1 Dec, 17:10');
    expect(formatTime('soon')).toBe('soon');
  });

  it('is the only place that formats a time', () => {
    const files = readdirSync(join(import.meta.dirname, '../src'), { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && f !== join('lib', 'time.ts'));
    const own = files.filter((f) => /toLocale(Date|Time)?String\(|DateTimeFormat\((?!\)\.resolvedOptions)/.test(readFileSync(join(import.meta.dirname, '../src', f), 'utf8')));
    expect(files.length).toBeGreaterThan(50);
    expect(own).toEqual([]);
  });
});
