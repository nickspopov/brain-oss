// All activity's filters (pages/activity/filter.ts), ported from the v0.4.1 feed helpers' tests (feed.test.ts, W9):
// each old assertion keeps its strength on the new address (`kind=flagged` for `attention=1`), see W9-NOTES.
import { describe, expect, it } from 'vitest';
import { activityFilterFromParams, activityInput, activityParams, authorOf, digestKinds, groupByDay, shouldAutoLoad, untilOf, visibleEvents } from '../src/pages/activity/filter';
import { redirectTarget } from '../src/lib/redirects';
import { routes } from '../src/lib/routes';

const ev = (n: number, over: Partial<{ flagged: boolean; last_at: string }> = {}) => ({ id: `E${n}`, flagged: false, last_at: '2026-11-14T10:00:00.000Z', ...over });

describe('activity filter (ported from “feed filter”)', () => {
  it('round-trips through the address; blanks are dropped', () => {
    const f = activityFilterFromParams(new URLSearchParams('space=shared&author=%20alphabot%20&kind=flagged'));
    expect(f).toEqual({ space: 'shared', author: 'alphabot', kind: 'flagged' });
    expect(activityParams(f).toString()).toBe('space=shared&author=alphabot&kind=flagged');
    expect(activityFilterFromParams(new URLSearchParams('space=&attention=0'))).toEqual({});
    // The v0.4.1 address still means the same filter: attention=1 is kind=flagged, on /activity and through /feed.
    expect(activityFilterFromParams(new URLSearchParams('space=shared&attention=1'))).toEqual({ space: 'shared', kind: 'flagged' });
    expect(routes.feed({ space: 'a b', attention: true })).toBe('/feed?space=a+b&attention=1');
    expect(routes.feed()).toBe('/feed');
    expect(redirectTarget('/feed', '?space=a+b&attention=1')).toBe('/activity?space=a+b&kind=flagged');
    expect(routes.activity({ space: 'a b', kind: 'flagged' })).toBe('/activity?space=a+b&kind=flagged');
    expect(routes.activity()).toBe('/activity');
    // Unknown kinds and malformed days are dropped, not passed on.
    expect(activityFilterFromParams(new URLSearchParams('kind=evil&before=yesterday'))).toEqual({});
    expect(activityFilterFromParams(new URLSearchParams('kind=mail&before=2026-11-30'))).toEqual({ kind: 'mail', before: '2026-11-30' });
  });

  it('activity input carries only set fields; flagged is a client filter', () => {
    expect(activityInput({ kind: 'flagged' })).toEqual({ limit: 50 });
    expect(activityInput({ space: 's', author: 'x' }, 'C', 20)).toEqual({ space: 's', author: 'x', before: 'C', limit: 20 });
    expect(digestKinds({ kind: 'flagged' })).toBeUndefined();
    expect(digestKinds({ kind: 'mail' })).toEqual(['mail']);
    expect(digestKinds({})).toBeUndefined();
    const xs = [ev(1), ev(2, { flagged: true })];
    expect(visibleEvents(xs, { kind: 'flagged' }).map((i) => i.id)).toEqual(['E2']);
    expect(visibleEvents(xs, {})).toHaveLength(2);
  });

  it('who: a handle or a display name is sent as the handle; a name two share, or an unknown one, goes as typed', () => {
    const people = [
      { name: 'team-coder', display_name: 'Coder' },
      { name: 'ops', display_name: 'Ops' },
      { name: 'ops-two', display_name: 'Ops' },
      { name: 'coder', display_name: 'Old coder' },
    ];
    expect(authorOf(' Old Coder ', people)).toBe('coder');
    expect(authorOf('coder', people)).toBe('coder');
    expect(authorOf('Coder', people)).toBe('team-coder');
    expect(authorOf('Ops', people)).toBe('Ops');
    expect(authorOf('nobody', undefined)).toBe('nobody');
    expect(authorOf('  ', people)).toBeUndefined();
  });

  it('auto-load only for flagged, while short, within the page budget', () => {
    const base = { attention: true, shown: 0, want: 20, hasNext: true, fetching: false, pagesThisRound: 1, budget: 10 };
    expect(shouldAutoLoad(base)).toBe(true);
    expect(shouldAutoLoad({ ...base, attention: false })).toBe(false);
    expect(shouldAutoLoad({ ...base, shown: 20 })).toBe(false);
    expect(shouldAutoLoad({ ...base, hasNext: false })).toBe(false);
    expect(shouldAutoLoad({ ...base, fetching: true })).toBe(false);
    expect(shouldAutoLoad({ ...base, pagesThisRound: 10 })).toBe(false);
  });

  it('groups consecutive items by day', () => {
    const g = groupByDay([ev(1), ev(2), ev(3, { last_at: '2026-11-13T10:00:00.000Z' })], (e) => e.last_at, (d) => d.toISOString().slice(0, 10));
    expect(g.map((x) => [x.day, x.items.length])).toEqual([
      ['2026-11-14', 2],
      ['2026-11-13', 1],
    ]);
  });

  it('`before` is the local midnight that ends the newest window', () => {
    expect(untilOf(undefined, 123)).toBe(123);
    expect(untilOf('2026-11-30')).toBe(new Date(2026, 10, 30).getTime());
  });
});
