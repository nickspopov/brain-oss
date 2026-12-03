// digest (spec §6.5, §9.3.4): the pure rules — verbs, every routine / never-routine rule, event ids, ordering, note
// bounds, local days and id_at. Server-side cases (filtering before routine, mail, matrix) are in
// test/server/digest.test.ts.
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import {
  compareEvents,
  cutCodePoints,
  dayFormatter,
  DAY_MS,
  eventId,
  folderOf,
  idAt,
  isRoutineDocEvent,
  noteOf,
  verbOf,
  type DigestEvent,
  type DigestVerb,
  type RoutineRow,
} from '../../src/core/digest.js';
import { OpError } from '../../src/core/errors.js';
import { foldHistory, weekStart } from '../../src/ops/agent/history.js';
import type { RevInfoOut } from '../../src/core/docview.js';

const T = Date.UTC(2026, 11, 3, 12, 0, 0);
let seq = 0;
const row = (over: Partial<RoutineRow>): RoutineRow => ({
  seq: ++seq,
  docId: 'doc-a',
  kind: 'update',
  authorName: 'ops',
  authorKind: 'agent',
  at: T,
  spaceId: 'sp1',
  path: 'notes/backlog.md',
  prevPath: null,
  attention: false,
  ...over,
});
const plain = { protectedPath: false };

describe('verbs', () => {
  it('maps revision kinds to verbs; a creation under unsorted/ (current path) is note.left', () => {
    expect(verbOf('create', 'notes/a.md')).toBe('doc.created');
    expect(verbOf('create', 'unsorted/a.md')).toBe('note.left');
    expect(verbOf('create', 'Unsorted/a.md')).toBe('note.left');
    expect(verbOf('create', 'notes/unsorted/a.md')).toBe('doc.created');
    expect(verbOf('update', 'a.md')).toBe('doc.edited');
    expect(verbOf('import', 'a.md')).toBe('doc.edited');
    expect(verbOf('move', 'unsorted/a.md')).toBe('doc.moved');
    expect(verbOf('delete', 'a.md')).toBe('doc.deleted');
    expect(verbOf('expire', 'a.md')).toBe('doc.deleted');
    expect(verbOf('restore', 'a.md')).toBe('doc.reverted');
    expect(verbOf('revert', 'a.md')).toBe('doc.reverted');
    expect(verbOf('undo', 'a.md')).toBe('doc.reverted');
  });

  it('folders compare by path key', () => {
    expect(folderOf('Runs/Nightly/r1.md')).toBe('runs/nightly/');
    expect(folderOf('top.md')).toBe('');
  });
});

describe('routine (R1–R3) and never-routine rules', () => {
  it('R1: an agent edit of a document with a visible agent revision in the 7 days before is routine', () => {
    const prior = row({ kind: 'create', at: T - 2 * DAY_MS });
    const edit = row({ at: T });
    expect(isRoutineDocEvent('doc.edited', [edit], [prior, edit], plain)).toBe(true);
  });

  it('R1 does not hold without that revision: none, only a person’s, older than 7 days, or of another document', () => {
    const edit = row({ at: T });
    expect(isRoutineDocEvent('doc.edited', [edit], [edit], plain)).toBe(false);
    const person = row({ kind: 'create', at: T - DAY_MS, authorKind: 'human', authorName: 'alice' });
    expect(isRoutineDocEvent('doc.edited', [edit], [person, edit], plain)).toBe(false);
    const old = row({ kind: 'create', at: T - 8 * DAY_MS });
    expect(isRoutineDocEvent('doc.edited', [edit], [old, edit], plain)).toBe(false);
    const other = row({ kind: 'update', at: T - DAY_MS, docId: 'doc-b' });
    expect(isRoutineDocEvent('doc.edited', [edit], [other, edit], plain)).toBe(false);
    // A later revision of the same document never counts as "before".
    const later = row({ at: T + 1000 });
    expect(isRoutineDocEvent('doc.edited', [edit], [edit, later], plain)).toBe(false);
  });

  it('R2: a creation by an author with ≥ 2 visible creations in the same current folder in the previous 7 days', () => {
    const c1 = row({ kind: 'create', docId: 'r1', path: 'runs/r1.md', at: T - 2 * DAY_MS });
    const c2 = row({ kind: 'create', docId: 'r2', path: 'runs/r2.md', at: T - DAY_MS });
    const c3 = row({ kind: 'create', docId: 'r3', path: 'runs/r3.md', at: T });
    expect(isRoutineDocEvent('doc.created', [c3], [c1, c2, c3], plain)).toBe(true);
    expect(isRoutineDocEvent('note.left', [{ ...c3, path: 'unsorted/r3.md' }], [{ ...c1, path: 'unsorted/r1.md' }, { ...c2, path: 'unsorted/r2.md' }], plain)).toBe(true);
  });

  it('R2 does not hold: one earlier creation, another folder, another author, another space, older than 7 days', () => {
    const c3 = row({ kind: 'create', docId: 'r3', path: 'runs/r3.md', at: T });
    const mk = (id: string, over: Partial<RoutineRow>) => row({ kind: 'create', docId: id, path: `runs/${id}.md`, at: T - DAY_MS, ...over });
    expect(isRoutineDocEvent('doc.created', [c3], [mk('r1', {}), c3], plain)).toBe(false);
    expect(isRoutineDocEvent('doc.created', [c3], [mk('r1', {}), mk('r2', { path: 'other/r2.md' }), c3], plain)).toBe(false);
    expect(isRoutineDocEvent('doc.created', [c3], [mk('r1', {}), mk('r2', { authorName: 'coder' }), c3], plain)).toBe(false);
    expect(isRoutineDocEvent('doc.created', [c3], [mk('r1', {}), mk('r2', { spaceId: 'sp2' }), c3], plain)).toBe(false);
    expect(isRoutineDocEvent('doc.created', [c3], [mk('r1', {}), mk('r2', { at: T - 8 * DAY_MS }), c3], plain)).toBe(false);
    // Edits in the folder are not creations.
    expect(isRoutineDocEvent('doc.created', [c3], [mk('r1', {}), mk('r2', { kind: 'update' }), c3], plain)).toBe(false);
  });

  it('R3: an agent move whose visible prev_path is under unsorted/ is routine; a hidden (null) or other prev_path is not', () => {
    const mv = (prevPath: string | null) => row({ kind: 'move', path: 'recipes/soup.md', prevPath });
    expect(isRoutineDocEvent('doc.moved', [mv('unsorted/soup.md')], [], plain)).toBe(true);
    expect(isRoutineDocEvent('doc.moved', [mv(null)], [], plain)).toBe(false);
    expect(isRoutineDocEvent('doc.moved', [mv('drafts/soup.md')], [], plain)).toBe(false);
    expect(isRoutineDocEvent('doc.moved', [mv('drafts/unsorted/soup.md')], [], plain)).toBe(false);
  });

  it('never routine: by a person (or a system actor), whatever R1–R3 say', () => {
    for (const authorKind of ['human', 'system'] as const) {
      const prior = row({ kind: 'create', at: T - DAY_MS });
      const edit = row({ at: T, authorKind });
      expect(isRoutineDocEvent('doc.edited', [edit], [prior, edit], plain), authorKind).toBe(false);
      expect(isRoutineDocEvent('doc.moved', [row({ kind: 'move', prevPath: 'unsorted/x.md', authorKind })], [], plain), authorKind).toBe(false);
    }
  });

  it('never routine: flagged (attention) on any row of the event', () => {
    const prior = row({ kind: 'create', at: T - DAY_MS });
    const e1 = row({ at: T });
    const e2 = row({ at: T + 1, attention: true });
    expect(isRoutineDocEvent('doc.edited', [e1, e2], [prior, e1, e2], plain)).toBe(false);
  });

  it('never routine: a protected path the caller can see, or AGENTS.md', () => {
    const prior = row({ kind: 'create', at: T - DAY_MS });
    const edit = row({ at: T });
    expect(isRoutineDocEvent('doc.edited', [edit], [prior, edit], { protectedPath: true })).toBe(false);
    const agents = row({ at: T, path: 'AGENTS.md', docId: 'agents' });
    expect(isRoutineDocEvent('doc.edited', [agents], [{ ...prior, docId: 'agents', path: 'AGENTS.md' }, agents], plain)).toBe(false);
    const nested = row({ at: T, path: 'team/agents.md', docId: 'agents2' });
    expect(isRoutineDocEvent('doc.edited', [nested], [{ ...prior, docId: 'agents2', path: 'team/agents.md' }, nested], plain)).toBe(false);
  });

  it('never routine: deletions, reverts and restores; proposal and mail verbs never pass through R1–R3', () => {
    const prior = row({ kind: 'create', at: T - DAY_MS });
    for (const verb of ['doc.deleted', 'doc.reverted', 'proposal.made', 'proposal.decided', 'mail.thread'] as DigestVerb[]) {
      const r = row({ at: T, kind: verb === 'doc.deleted' ? 'delete' : 'revert' });
      expect(isRoutineDocEvent(verb, [r], [prior, r], plain), verb).toBe(false);
    }
  });

  it('only the rows given as visible count: removing a row (a hidden one) can only remove routine, never add it', () => {
    const c1 = row({ kind: 'create', docId: 'h1', path: 'series/h1.md', at: T - DAY_MS });
    const c2 = row({ kind: 'create', docId: 'h2', path: 'series/h2.md', at: T - DAY_MS + 1 });
    const c3 = row({ kind: 'create', docId: 'v3', path: 'series/v3.md', at: T });
    expect(isRoutineDocEvent('doc.created', [c3], [c1, c2, c3], plain)).toBe(true);
    expect(isRoutineDocEvent('doc.created', [c3], [c3], plain)).toBe(false);
  });
});

describe('event ids, order and bounds', () => {
  it('Event.id hashes only the visible key (verb, actor, object ids in any order, local day): no seq or ord', () => {
    const a = eventId('doc.edited', 'ops', ['d1', 'd2'], '2026-12-03');
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(eventId('doc.edited', 'ops', ['d2', 'd1'], '2026-12-03')).toBe(a);
    expect(eventId('doc.edited', 'ops', ['d1', 'd2'], '2026-12-02')).not.toBe(a);
    expect(eventId('doc.moved', 'ops', ['d1', 'd2'], '2026-12-03')).not.toBe(a);
    expect(eventId('doc.edited', 'coder', ['d1', 'd2'], '2026-12-03')).not.toBe(a);
  });

  it('order: days newest first; inside a day last_at desc, then id asc', () => {
    const ev = (id: string, last_at: number) => ({ id, last_at }) as DigestEvent;
    const list = [
      { date: '2026-12-02', event: ev('a', 5) },
      { date: '2026-12-03', event: ev('c', 1) },
      { date: '2026-12-03', event: ev('b', 7) },
      { date: '2026-12-03', event: ev('a', 1) },
    ];
    expect(list.sort(compareEvents).map((e) => `${e.date}/${e.event.id}`)).toEqual(['2026-12-03/b', '2026-12-03/a', '2026-12-03/c', '2026-12-02/a']);
  });

  it('note.args: at most 4 values of at most 120 code points, never cut inside a code point', () => {
    const long = '😀'.repeat(130);
    const n = noteOf('x', ['1', '2', '3', long, '5']);
    expect(n.args).toHaveLength(4);
    expect([...n.args[3]!]).toHaveLength(120);
    expect(n.args[3]).toBe('😀'.repeat(120));
    expect(cutCodePoints('abc', 120)).toBe('abc');
  });
});

describe('local days and id_at', () => {
  it('a day is the caller’s local calendar day in the IANA zone', () => {
    const t = Date.UTC(2026, 11, 3, 23, 30);
    expect(dayFormatter('UTC')(t)).toBe('2026-12-03');
    expect(dayFormatter('Europe/Berlin')(t)).toBe('2026-12-04');
    expect(dayFormatter('America/Los_Angeles')(t)).toBe('2026-12-03');
    expect(dayFormatter('Asia/Tokyo')(Date.UTC(2026, 11, 3, 14, 59))).toBe('2026-12-03');
    expect(dayFormatter('Asia/Tokyo')(Date.UTC(2026, 11, 3, 15, 0))).toBe('2026-12-04');
  });

  it('an unknown zone is invalid_input on tz', () => {
    let err: unknown;
    try {
      dayFormatter('Mars/Olympus_Mons');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OpError);
    expect((err as OpError).code).toBe('invalid_input');
    expect(JSON.stringify(err)).toContain('tz');
  });

  it('id_at is the time encoded in the ULID id; not a ULID → undefined', () => {
    const t = Date.UTC(2025, 0, 2, 3, 4, 5);
    expect(idAt(ulid(t))).toBe(t);
    expect(idAt('not-a-ulid')).toBeUndefined();
  });
});

describe('history.summary fold', () => {
  const rev = (name: string, created_at: string): RevInfoOut =>
    ({ rev: 1, kind: 'update', author: { name, kind: 'agent', trust: 'trusted' }, via: 'rest', message: '', created_at, size: 1, content_hash: 'h', purged: false, attention: false }) as RevInfoOut;

  it('weeks start on Monday 00:00 UTC', () => {
    expect(weekStart('2026-12-03T12:00:00.000Z')).toBe('2026-11-30T00:00:00.000Z');
    expect(weekStart('2026-11-30T00:00:00.000Z')).toBe('2026-11-30T00:00:00.000Z');
    expect(weekStart('2026-11-29T23:59:59.999Z')).toBe('2026-11-23T00:00:00.000Z');
    expect(weekStart('1970-01-01T00:00:00.000Z')).toBe('1969-12-29T00:00:00.000Z');
  });

  it('by_author by count desc then name; by_week newest first with its authors; caps with *_more', () => {
    const revs: RevInfoOut[] = [];
    // 22 authors in one week (Mon 2026-11-30): a0 has 22 revisions … a21 has 1.
    for (let a = 0; a < 22; a++) for (let k = 0; k < 22 - a; k++) revs.push(rev(`a${String(a).padStart(2, '0')}`, '2026-12-01T10:00:00.000Z'));
    // 106 more weeks back, one revision each by z.
    for (let w = 1; w <= 106; w++) revs.push(rev('z', new Date(Date.UTC(2026, 10, 30) - w * 7 * DAY_MS + 3600_000).toISOString()));
    const s = foldHistory(revs, false);
    expect(s.total).toBe(revs.length);
    expect(s.partial).toBeUndefined();
    expect(s.first_at).toBe(new Date(Date.UTC(2026, 10, 30) - 106 * 7 * DAY_MS + 3600_000).toISOString());
    expect(s.by_author).toHaveLength(20);
    // z has 106 revisions: first; then a00 (22), a01 (21) …; ties never occur here.
    expect(s.by_author.slice(0, 2)).toEqual([{ name: 'z', count: 106 }, { name: 'a00', count: 22 }]);
    expect(foldHistory(revs, true).partial).toBe(true);
    expect(s.authors_more).toBe(23 - 20);
    expect(s.by_week).toHaveLength(104);
    expect(s.weeks_more).toBe(107 - 104);
    expect(s.by_week[0]).toMatchObject({ week_start: '2026-11-30T00:00:00.000Z', count: (22 * 23) / 2, authors: ['a00', 'a01', 'a02', 'a03', 'a04'], authors_more: 17 });
    expect(s.by_week[1]).toMatchObject({ count: 1, authors: ['z'], authors_more: 0 });
  });
});
