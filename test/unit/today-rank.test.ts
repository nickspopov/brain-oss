// The pure parts of today (spec §6.2, §9.3.1): buckets, order and tie-breaks, the all-or-nothing diff lines and the
// code-point bounds of snippets.
import { describe, expect, it } from 'vitest';
import { bucketOf, cutCodePoints, diffLinesOf, rankItems, todaySnippet, type Rankable } from '../../src/core/today.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);

const msg = (id: string, ageMs: number, dueIn?: number): Rankable => ({ kind: 'message', id, t: NOW - ageMs, ...(dueIn !== undefined ? { due_at: NOW + dueIn } : {}) });
const prop = (id: string, ageMs: number): Rankable => ({ kind: 'proposal', id, t: NOW - ageMs });
const order = (items: Rankable[]) => rankItems(items, NOW).map((i) => i.id);

describe('buckets (§6.2)', () => {
  it('due soon is due_at ≤ now + 48 h, overdue included, any age; later due times do not count', () => {
    expect(bucketOf(msg('a', HOUR, 48 * HOUR), NOW)).toBe('due');
    expect(bucketOf(msg('a', HOUR, 48 * HOUR + 1), NOW)).toBe('messages');
    expect(bucketOf(msg('a', 30 * DAY, -DAY), NOW)).toBe('due');
    expect(bucketOf(msg('a', 30 * DAY, 3 * DAY), NOW)).toBe('old');
  });

  it('old at exactly 14 days, for messages and proposals; the unsorted row is always last', () => {
    expect(bucketOf(msg('a', 14 * DAY - 1), NOW)).toBe('messages');
    expect(bucketOf(msg('a', 14 * DAY), NOW)).toBe('old');
    expect(bucketOf(prop('p', 14 * DAY - 1), NOW)).toBe('proposals');
    expect(bucketOf(prop('p', 14 * DAY), NOW)).toBe('old');
    expect(bucketOf({ kind: 'unsorted', id: 'unsorted', t: NOW }, NOW)).toBe('unsorted');
  });
});

describe('order and tie-breaks (§6.2)', () => {
  it('the mock: Deploy · Boiler · Payout hold · Стриминг · Notes for agents · Add Metric C · Oskar · Scout · unsorted', () => {
    const items: Rankable[] = [
      { kind: 'unsorted', id: 'unsorted', t: NOW - 27 * DAY },
      msg('scout', 26 * DAY),
      prop('metric', 4 * DAY),
      msg('payout', 2 * HOUR),
      msg('oskar', 15 * DAY),
      prop('notes', HOUR),
      msg('boiler', DAY, 30 * HOUR),
      msg('streaming', 3 * DAY),
      msg('deploy', 2 * HOUR, 2 * HOUR),
    ];
    expect(order(items)).toEqual(['deploy', 'boiler', 'payout', 'streaming', 'notes', 'metric', 'oskar', 'scout', 'unsorted']);
  });

  it('due soon by due_at ascending; the others by t descending; old messages and proposals together', () => {
    expect(order([msg('late', HOUR, 40 * HOUR), msg('soon', 10 * DAY, HOUR)])).toEqual(['soon', 'late']);
    expect(order([msg('older', 2 * DAY), msg('newer', HOUR)])).toEqual(['newer', 'older']);
    expect(order([prop('p-old', 20 * DAY), msg('m-old', 25 * DAY), prop('p-older', 30 * DAY)])).toEqual(['p-old', 'm-old', 'p-older']);
  });

  it('equal keys: message before proposal, then id ascending', () => {
    expect(order([prop('A', 20 * DAY), msg('Z', 20 * DAY), msg('B', 20 * DAY)])).toEqual(['B', 'Z', 'A']);
    expect(order([msg('m2', DAY, HOUR), msg('m1', 2 * DAY, HOUR)])).toEqual(['m1', 'm2']);
    expect(order([prop('p2', DAY), prop('p1', DAY)])).toEqual(['p1', 'p2']);
  });

  it('is stable whatever the input order', () => {
    const items = [msg('a', HOUR), msg('b', HOUR), prop('c', HOUR), prop('d', 20 * DAY), msg('e', DAY, HOUR)];
    const expected = order(items);
    expect(order([...items].reverse())).toEqual(expected);
    expect(rankItems(items, NOW).map((i) => i.bucket)).toEqual(['due', 'messages', 'messages', 'proposals', 'old']);
  });
});

describe('bounds (§9.0.2f)', () => {
  it('cutCodePoints never splits a surrogate pair', () => {
    expect(cutCodePoints('😀😀😀', 2)).toBe('😀😀');
    expect(cutCodePoints('ab', 5)).toBe('ab');
    expect(cutCodePoints('', 3)).toBe('');
  });

  it('a snippet skips the title heading, folds whitespace and keeps at most 300 code points', () => {
    expect(todaySnippet('# Title\n\nFirst line.\n\nSecond   line.\n')).toBe('First line. Second line.');
    const s = todaySnippet(`# T\n${'😀'.repeat(400)}`);
    expect([...s]).toHaveLength(300);
    expect(Buffer.from(s, 'utf8').toString('utf8')).toBe(s);
  });

  it('the bounded snippet equals the whole-text formula (fold, trim, cut at 300 code points) on edge cases', () => {
    const reference = (text: string) => cutCodePoints(text.replace(/^\uFEFF?#[^\n]*\n/, '').replace(/\s+/g, ' ').trim(), 300);
    const cases = [
      '',
      '# Only a title\n',
      '# Title without newline',
      '\uFEFF# BOM title\nBody',
      '\uFEFFno heading  here',
      `   \n\t lead${' '.repeat(10)}`,
      `${'a'.repeat(299)}   ${'b'.repeat(10)}`,
      `${'a'.repeat(299)} `,
      `${'a'.repeat(300)}   `,
      `${'😀'.repeat(299)}\u00a0\u2003x`,
      `${' '.repeat(100000)}${'z'.repeat(400)}`,
      `# T\n\n${'word '.repeat(200)}`,
      'lone \ud800 surrogate\u2028line\u3000sep',
    ];
    for (const text of cases) expect(todaySnippet(text), JSON.stringify(text.slice(0, 40))).toBe(reference(text));
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const alphabet = ['a', ' ', '\n', '\t', '😀', '#', '\u00a0', 'é'];
    for (let n = 0; n < 300; n++) {
      let t = rnd() < 0.3 ? '# h\n' : '';
      const len = Math.floor(rnd() * 700);
      for (let k = 0; k < len; k++) t += alphabet[Math.floor(rnd() * alphabet.length)];
      expect(todaySnippet(t)).toBe(reference(t));
    }
  });

  it('diff lines are all or nothing: at most 6 changed lines, each at most 200 code points', () => {
    const patch = (lines: string[]) => ['Index: x', '===', '--- a/x.md\trev 1', '+++ b/x.md\trev proposal', '@@ -1,3 +1,3 @@', ...lines].join('\n');
    expect(diffLinesOf(patch([' keep', '-old', '+new', ' keep']))).toEqual(['-old', '+new']);
    expect(diffLinesOf(patch(['-a', '-b', '-c', '+A', '+B', '+C']))).toHaveLength(6);
    expect(diffLinesOf(patch(['-a', '-b', '-c', '-d', '+A', '+B', '+C']))).toBeUndefined();
    expect(diffLinesOf(patch([`+${'ж'.repeat(199)}`]))).toHaveLength(1);
    expect(diffLinesOf(patch([`+${'ж'.repeat(200)}`]))).toBeUndefined();
    expect(diffLinesOf(patch([`+${'😀'.repeat(199)}`]))).toHaveLength(1);
    // Inside a hunk, a removed '-- x' line and an added '++ y' line are changes, not file headers.
    expect(diffLinesOf(patch(['--- x', '+++ y']))).toEqual(['--- x', '+++ y']);
  });
});
