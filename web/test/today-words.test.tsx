// Today's words and the fallback's rules (spec §6.2, §6.5, §6.7, §6.8, §9.3.1, §9.5): pure functions, local time.
import { describe, expect, it } from 'vitest';
import { atLeast, bucketOf, changedDocs, continueReading, diffLinesOf, eventsFromActivity, levelOf, openBetween, rank, type TodayItem } from '../src/api/today';
import type { ChangeItem } from '../src/api/types';
import { ageLabel, changedBy, dayLabel, dayPart, dueLabel, lede, quietLede, sincePhrase } from '../src/pages/today/words';

const at = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
// Thursday, 3 December 2026, 10:00 local.
const NOW = at(2026, 12, 3, 10);
const H = 3_600_000;
const D = 24 * H;

describe('feature check (§9.5)', () => {
  it('1.21 has today and recents, 1.22 digest and conversations; garbage is 1.20', () => {
    expect(levelOf('1.20')).toEqual({ today: false, digest: false });
    expect(levelOf('1.21')).toEqual({ today: true, digest: false });
    expect(levelOf('1.22')).toEqual({ today: true, digest: true });
    expect(levelOf('1.23')).toEqual({ today: true, digest: true });
    // 1.28: rows of kind `rules`; an older server is not asked for them.
    expect(levelOf('1.27')).toEqual({ today: true, digest: true });
    expect(levelOf('1.28')).toEqual({ today: true, digest: true, rules: true });
    expect(levelOf('2.0')).toEqual({ today: true, digest: true, rules: true });
    expect(levelOf(undefined)).toEqual({ today: false, digest: false });
    expect(atLeast('1.9', 1, 21)).toBe(false);
  });
});

describe('ranking of the fallback (§6.2)', () => {
  const it_ = (id: string, kind: TodayItem['kind'], ageMs: number, due?: number): TodayItem => {
    const base = { kind, t: NOW - ageMs, ...(due !== undefined ? { due_at: due } : {}) };
    return { ...base, id, bucket: bucketOf(base, NOW), age_ms: ageMs, old: ageMs >= 14 * D, title: id, space: 's' };
  };
  it('reproduces the mock’s order: due soon, messages, proposals, old, unsorted', () => {
    const items = [
      it_('unsorted', 'unsorted', 27 * D),
      it_('Scout', 'message', 26 * D),
      it_('AddMetricC', 'proposal', 4 * D),
      it_('Boiler', 'message', 1 * D, NOW + 30 * H),
      it_('Oskar', 'message', 15 * D),
      it_('NotesForAgents', 'proposal', 1 * H),
      it_('Streaming', 'message', 3 * D),
      it_('Deploy', 'message', 2 * H, NOW + 2 * H),
      it_('PayoutHold', 'message', 2 * H + 1),
    ];
    items.find((i) => i.id === 'unsorted')!.bucket = 'unsorted';
    expect(rank(items).map((i) => i.id)).toEqual(['Deploy', 'Boiler', 'PayoutHold', 'Streaming', 'NotesForAgents', 'AddMetricC', 'Oskar', 'Scout', 'unsorted']);
  });
  it('ties: message before proposal, then id; a due time beyond 48 h does not make a row due', () => {
    const a = it_('B', 'proposal', H);
    const b = it_('A', 'proposal', H);
    const c = it_('Z', 'message', H);
    expect(rank([a, b, c]).map((i) => i.id)).toEqual(['Z', 'A', 'B']);
    expect(bucketOf({ kind: 'message', t: NOW - H, due_at: NOW + 3 * D }, NOW)).toBe('messages');
    expect(bucketOf({ kind: 'message', t: NOW - 20 * D, due_at: NOW - H }, NOW)).toBe('due');
    expect(bucketOf({ kind: 'proposal', t: NOW - 14 * D }, NOW)).toBe('old');
  });
  it('inline diff lines: only changed lines, ≤ 6 and ≤ 200 code points each, else none', () => {
    expect(diffLinesOf('--- a\n+++ b\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n')).toEqual(['-old', '+new']);
    expect(diffLinesOf(`@@ -1 +1 @@\n${Array.from({ length: 7 }, (_, i) => `+l${i}`).join('\n')}`)).toBeUndefined();
    expect(diffLinesOf(`@@ -1 +1 @@\n+${'я'.repeat(200)}`)).toBeUndefined();
  });
});

describe('words (§6.5, §6.8)', () => {
  it('day parts and the since phrase', () => {
    expect(dayPart(at(2026, 12, 3, 5))).toBe('morning');
    expect(dayPart(at(2026, 12, 3, 12))).toBe('afternoon');
    expect(dayPart(at(2026, 12, 3, 18))).toBe('evening');
    expect(dayPart(at(2026, 12, 3, 4, 59))).toBe('evening');
    expect(sincePhrase(null, NOW)).toBe('in the last 7 days');
    expect(sincePhrase(at(2026, 12, 3, 8, 5), NOW)).toBe('since 08:05');
    expect(sincePhrase(at(2026, 12, 2, 21, 40), NOW)).toBe('since yesterday evening');
    expect(sincePhrase(at(2026, 12, 1, 19), NOW)).toBe('since Tuesday evening');
    expect(sincePhrase(at(2026, 11, 24, 9), NOW)).toBe('since 24 Nov');
  });
  it('ages and due tags', () => {
    expect(ageLabel(30_000)).toBe('now');
    expect(ageLabel(12 * 60_000)).toBe('12 min');
    expect(ageLabel(2 * H)).toBe('2 h');
    expect(ageLabel(30 * H)).toBe('yesterday');
    expect(ageLabel(15 * D)).toBe('15 d');
    expect(dueLabel(at(2026, 12, 3, 12), NOW)).toEqual({ text: 'due today 12:00', soon: true });
    expect(dueLabel(at(2026, 12, 4, 9), NOW)).toEqual({ text: 'due tomorrow 09:00', soon: true });
    expect(dueLabel(at(2026, 12, 7, 9), NOW).text).toBe('due Mon');
    expect(dueLabel(at(2026, 12, 7, 9), NOW).soon).toBe(false);
    expect(dueLabel(NOW - H, NOW)).toEqual({ text: 'overdue', soon: true });
  });
  it('day labels of the digest', () => {
    expect(dayLabel('2026-12-03', NOW)).toBe('Today');
    expect(dayLabel('2026-12-02', NOW)).toBe('Yesterday, Wednesday');
    expect(dayLabel('2026-12-01', NOW)).toBe('Tuesday 1 December');
  });
  it('the lede: count in words, new since the visit, deadlines; the desktop sentence of agents and documents', () => {
    const items = [
      { id: 'a', kind: 'message', title: 'the 0.4.2 deploy', due_at: at(2026, 12, 3, 12) },
      { id: 'b', kind: 'message', title: 'the boiler invoice', due_at: at(2026, 12, 4, 17) },
    ] as TodayItem[];
    const l = lede({ now: NOW, items, visit: { visit_at: NOW, prev_visit_at: at(2026, 12, 1, 19) }, counts: { messages: 6, proposals: 2, unsorted: 1, total: 9, new_since_visit: 3 } }, { agents: 4, docs: 4 });
    expect(l.bold).toBe('Nine things wait for you');
    expect(l.rest).toBe(', three of them new since Tuesday evening. Two have a deadline: the 0.4.2 deploy at 12:00 today and the boiler invoice on Friday.');
    expect(l.desk).toBe(' Since Tuesday evening four agents changed four documents.');
    expect(lede({ now: NOW, items: [], visit: { visit_at: null, prev_visit_at: null }, counts: { messages: 1, proposals: 0, unsorted: 0, total: 1, new_since_visit: 0 } }).bold).toBe('One thing waits for you');
    expect(lede({ now: NOW, items: [], visit: { visit_at: null, prev_visit_at: null }, counts: { messages: 12, proposals: 0, unsorted: 0, total: 12, new_since_visit: 0 } }).bold).toBe('12 things wait for you');
  });
  it('the quiet lede (§6.7)', () => {
    const v = { now: NOW, visit: { visit_at: NOW, prev_visit_at: at(2026, 12, 2, 21) } };
    expect(quietLede(v, { notable: 0, routine: 5 })).toEqual({ lead: 'A quiet morning: ', bold: 'nothing is waiting for you', rest: ', and since yesterday evening the agents did only routine work.' });
    expect(quietLede(v, { notable: 2, routine: 0 }, { agents: 2, docs: 3 }).rest).toBe(', and since yesterday evening two agents changed three documents.');
    expect(quietLede(v, { notable: 0, routine: 0 }).rest).toBe(', and nothing changed since yesterday evening.');
  });
  it('counts agents and documents of document events only', () => {
    expect(
      changedBy([
        { actor: { name: 'ops', kind: 'agent' }, verb: 'doc.edited', objects: [{ kind: 'doc', id: 'A' }] },
        { actor: { name: 'ops', kind: 'agent' }, verb: 'doc.created', objects: [{ kind: 'doc', id: 'B' }] },
        { actor: { name: 'alex', kind: 'human' }, verb: 'doc.edited', objects: [{ kind: 'doc', id: 'C' }] },
        { actor: { name: 'coder' }, verb: 'mail.thread', objects: [{ kind: 'message', id: 'M' }] },
      ]),
    ).toEqual({ agents: 1, docs: 2 });
  });
});

describe('blocks from the existing ops', () => {
  const author = (name: string, kind: 'agent' | 'human' = 'agent') => ({ name, kind, trust: 'trusted' as const });
  const ch = (doc: string, ago: number, over: Partial<ChangeItem> = {}): ChangeItem => ({
    rev: 1,
    kind: 'update',
    author: author('ops'),
    via: 'mcp',
    message: '',
    created_at: new Date(NOW - ago).toISOString(),
    size: 1,
    content_hash: 'h',
    purged: false,
    attention: false,
    doc: { id: doc, space: 'hive', path: `${doc}.md`, title: doc },
    ...over,
  });
  it('events: one per actor, verb, document and day with a count; an agent-edited living document is routine; flagged never', () => {
    const out = eventsFromActivity([ch('Backlog', 1 * H), ch('Backlog', 2 * H), ch('Backlog', 3 * H), ch('Notes', 4 * H, { attention: true }), ch('Plan', 5 * H, { kind: 'create', author: author('alex', 'human') })], NOW - 7 * D);
    const evs = out.days.flatMap((d) => d.events);
    const backlog = evs.find((e) => e.objects[0]!.id === 'Backlog')!;
    expect(backlog.count).toBe(3);
    expect(backlog.routine).toBe(true);
    expect(evs.find((e) => e.objects[0]!.id === 'Notes')!.routine).toBe(false);
    expect(evs.find((e) => e.objects[0]!.id === 'Plan')!.verb).toBe('doc.created');
    expect(eventsFromActivity([ch('Old', 9 * D)], NOW - 7 * D).days).toEqual([]);
    // R3: an agent's move out of unsorted/ is routine; a person's is not.
    const moves = eventsFromActivity([ch('Sorted', H, { kind: 'move', prev_path: 'unsorted/a.md' }), ch('ByHand', H, { kind: 'move', prev_path: 'unsorted/b.md', author: author('alex', 'human') })], NOW - 7 * D).days.flatMap((d) => d.events);
    expect(moves.map((e) => [e.objects[0]!.id, e.verb, e.routine, e.from_path])).toEqual([
      ['ByHand', 'doc.moved', false, 'unsorted/b.md'],
      ['Sorted', 'doc.moved', true, 'unsorted/a.md'],
    ]);
  });
  it('changed documents: by someone else in 14 days, one row per document, newest first, at most 5', () => {
    const xs = changedDocs([ch('A', H), ch('A', 2 * H, { author: author('coder') }), ch('Mine', H, { author: author('alex', 'human') }), ch('Old', 15 * D), ch('B', 3 * H)], 'alex', NOW);
    expect(xs.map((x) => [x.doc.id, x.edits, x.authors])).toEqual([
      ['A', 2, ['ops', 'coder']],
      ['B', 1, ['ops']],
    ]);
  });
  it('continue reading: new revisions first, at most 4; open between agents: waiting ≥ 5 days first, at most 3', () => {
    const r = (id: string, n: number) => ({ doc: { id, space: 's', path: id, title: id, rev: 1, updated_at: 0 }, read_rev: 1, read_at: 0, new_revisions: n });
    expect(continueReading({ items: [r('a', 0), r('b', 2), r('c', 0), r('d', 1), r('e', 0)] }).map((x) => x.doc.id)).toEqual(['b', 'd', 'a', 'c']);
    const c = (id: string, ago: number) => ({ thread_id: id, title: id, space: 's', participants: ['a', 'b'] as [string, string], count: 1, last_at: NOW - ago, last_from: 'a', snippet: '', state: 'waiting' as const, waiting_on: 'b', waiting_since: NOW - ago, related: [], related_more: 0 });
    expect(openBetween({ threads: [c('new', H), c('long', 6 * D), c('mid', 2 * D), c('longer', 9 * D)] }, NOW).map((x) => x.thread_id)).toEqual(['long', 'longer', 'new']);
  });
});
