// Review fixes of W3 (review-code-w3-w5.md): the page builder bounds the finished REST body with the real cursor
// (512 KiB conversation_get, 256 KiB conversations; spec §9.0.2f, §9.3.6), and a long thread's newest update is found
// without spreading its rows into Math.max (argument-count limit).
import { describe, expect, it } from 'vitest';
import { fitPage, newestUpdate, REST_ENVELOPE_BYTES, threadCore } from '../../src/core/conversations.js';
import type { MessageListRow } from '../../src/core/inbox.js';

describe('fitPage: the byte bound is measured on the finished REST body with the real cursor', () => {
  const shape = (items: string[], c: string | undefined) => ({ items, ...(c !== undefined ? { next_cursor: c } : {}) });
  const body = (items: string[], c: string | undefined) => REST_ENVELOPE_BYTES + Buffer.byteLength(JSON.stringify(shape(items, c)), 'utf8');
  const cursor = 'c'.repeat(171);
  const items = (n: number, size: number) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(size, 'x'));

  it('the exact ceiling: a page of exactly the budget is kept whole, one byte less defers the last item', () => {
    const all = items(10, 1000);
    // Budget for 4 items plus the real cursor (a successor exists), to the byte.
    const exact = body(all.slice(0, 4), cursor);
    const fit = fitPage({ budget: exact, total: all.length, start: 0, limit: 50, item: (i) => all[i]!, shape, cursorAt: () => cursor });
    expect(fit.items).toEqual(all.slice(0, 4));
    expect(fit.next).toBe(4);
    expect(body(fit.items, fit.cursor)).toBe(exact);
    const less = fitPage({ budget: exact - 1, total: all.length, start: 0, limit: 50, item: (i) => all[i]!, shape, cursorAt: () => cursor });
    expect(less.items).toEqual(all.slice(0, 3));
    expect(less.next).toBe(3);
    expect(body(less.items, less.cursor)).toBeLessThanOrEqual(exact - 1);
  });

  it('an item costs the JSON of its view, not of the wrapper the caller keeps (e.g. body bytes for the budget)', () => {
    const all = items(6, 1000).map((text) => ({ item: text, bodyBytes: 1000 }));
    const exact = body(all.slice(0, 3).map((x) => x.item), cursor);
    const fit = fitPage({ budget: exact, total: all.length, start: 0, limit: 50, item: (i) => all[i]!, view: (x) => x.item, shape: (xs, c) => shape(xs.map((x) => x.item), c), cursorAt: () => cursor });
    expect(fit.items.map((x) => x.item)).toEqual(all.slice(0, 3).map((x) => x.item));
    expect(body(fit.items.map((x) => x.item), fit.cursor)).toBe(exact);
  });

  it('a 64-character cursor reservation is not enough: the real 171-character cursor is counted', () => {
    const all = items(3, 2000);
    const budget = body(all.slice(0, 2), 'x'.repeat(64)) + 10; // fits with a 64-character cursor, not with the real one
    const fit = fitPage({ budget, total: all.length, start: 0, limit: 50, item: (i) => all[i]!, shape, cursorAt: () => cursor });
    expect(fit.items).toEqual(all.slice(0, 1));
    expect(body(fit.items, fit.cursor)).toBeLessThanOrEqual(budget);
  });

  it('the last item needs no cursor; one item always fits; the continuation starts at the first deferred item', () => {
    const all = items(2, 500);
    const whole = body(all, undefined);
    const fit = fitPage({ budget: whole, total: 2, start: 0, limit: 50, item: (i) => all[i]!, shape, cursorAt: () => cursor });
    expect([fit.items.length, fit.cursor]).toEqual([2, undefined]);
    const tiny = fitPage({ budget: 10, total: 2, start: 1, limit: 50, item: (i) => all[i]!, shape, cursorAt: () => cursor });
    expect(tiny.items).toEqual([all[1]]);
  });
});

describe('the thread index does not spread a long thread into Math.max', () => {
  it('threadCore and newestUpdate over 300,000 rows', () => {
    const rows = Array.from({ length: 300_000 }, (_, i) => ({
      doc_id: `m${String(i).padStart(7, '0')}`,
      title: 't',
      space_slug: 's',
      sender_name: 'a',
      recipient_name: 'b',
      resolution: 'done',
      resolved_rev: 1,
      content_rev: 1,
      received_rev: 1,
    })) as unknown as MessageListRow[];
    const updated = new Map(rows.map((r, i) => [r.doc_id, 1_000 + i]));
    expect(newestUpdate(rows, updated)).toBe(1_000 + 299_999);
    expect(threadCore('m0000000', rows, updated).last_at).toBe(1_000 + 299_999);
  });
});

