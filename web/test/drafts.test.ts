// Unsaved text in localStorage (lib/drafts.ts): whose it is, how long it lives, what a broken storage does.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { draftKept, draftsOf, dropDraft, dropDraftsOf, dropExpiredDrafts, flushDrafts, keepDraft, newDraftKey } from '../src/lib/drafts';

const DAY = 86_400_000;
const draft = (text: string, at = Date.now()) => ({ text, baseRev: 1, path: 'a.md', at });
const texts = (owner: string, target?: string) => draftsOf(owner, target).map((d) => d.text);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const o of ['alex', 'alexa', 'alex","D1']) dropDraftsOf(o);
  localStorage.clear();
});

describe('drafts', () => {
  it('are written after a pause while typing goes on, the newest text wins', () => {
    vi.useFakeTimers();
    const key = newDraftKey('alex', 'D1');
    keepDraft(key, draft('a'));
    keepDraft(key, draft('ab'));
    expect(localStorage.length).toBe(0);
    vi.advanceTimersByTime(500);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ text: 'ab', baseRev: 1, path: 'a.md' });
  });

  it('belong to one principal and one target; similar names do not match', () => {
    keepDraft(newDraftKey('alex', 'D1'), draft('one'));
    keepDraft(newDraftKey('alex', 'D10'), draft('ten'));
    keepDraft(newDraftKey('alexa', 'D1'), draft('alexa'));
    keepDraft(newDraftKey('alex","D1', 'D1'), draft('odd'));
    expect(texts('alex', 'D1')).toEqual(['one']);
    expect(texts('alex').sort()).toEqual(['one', 'ten']);
    dropDraftsOf('alex');
    expect(texts('alex')).toEqual([]);
    expect(texts('alexa')).toEqual(['alexa']);
  });

  it('expire after 14 days, whoever they belong to; unreadable ones go too', () => {
    keepDraft(newDraftKey('alex', 'D1'), draft('old', Date.now() - 14 * DAY - 1000));
    keepDraft(newDraftKey('alexa', 'D1'), draft('older', Date.now() - 20 * DAY));
    keepDraft(newDraftKey('alex', 'D1'), draft('fresh', Date.now() - 13 * DAY));
    flushDrafts();
    localStorage.setItem(newDraftKey('alex', 'D1'), '{broken');
    localStorage.setItem('brain.theme', 'dark');
    dropExpiredDrafts();
    expect(texts('alex', 'D1')).toEqual(['fresh']);
    expect(Object.keys(localStorage)).toHaveLength(2);
    expect(localStorage.getItem('brain.theme')).toBe('dark');
  });

  it('a refused write keeps the text in memory, says it is not kept and leaves no outdated copy', () => {
    const key = newDraftKey('alex', 'D1');
    keepDraft(key, draft('first'));
    flushDrafts();
    expect(draftKept(key)).toBe(true);
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    keepDraft(key, draft('second'));
    flushDrafts();
    expect(draftKept(key)).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
    expect(texts('alex', 'D1')).toEqual(['second']);
    set.mockRestore();
    flushDrafts();
    expect(draftKept(key)).toBe(true);
    dropDraft(key);
    expect(texts('alex')).toEqual([]);
  });
});
