// plainText: inline markdown out of one-line previews (0.5.0 acceptance: `Coder: Brain **v0.5.0** is deployed…` on the
// agent page). One helper for every preview: Today's rows, conversation rows, the palette and the inbox.
import { describe, expect, it } from 'vitest';
import { plainSnippet, plainText } from '../src/lib/plaintext';

describe('plainText', () => {
  it('removes inline markup and keeps the words', () => {
    expect(plainText('Brain **v0.5.0** is deployed')).toBe('Brain v0.5.0 is deployed');
    expect(plainText('a __strong__ and *em* and _em_ and ~~gone~~ word')).toBe('a strong and em and em and gone word');
    expect(plainText('see [the notes](notes/plan.md "Plan") and ![a chart](x.png)')).toBe('see the notes and a chart');
    expect(plainText('ref [link][1] and <https://example.com/a>')).toBe('ref link and https://example.com/a');
    expect(plainText('***both***')).toBe('both');
  });

  it('keeps code spans verbatim, snake_case, arithmetic and escaped markers', () => {
    expect(plainText('run `npm run **ci**` now')).toBe('run npm run **ci** now');
    expect(plainText('set max_open_proposals and 2 * 3 * 4')).toBe('set max_open_proposals and 2 * 3 * 4');
    expect(plainText('a \\*literal\\* star and \\_x\\_')).toBe('a *literal* star and _x_');
  });

  it('drops block markers, folds whitespace and handles a cut-off marker', () => {
    expect(plainText('# Title\n\n- one\n- two\n> quoted\n1. first')).toBe('Title one two quoted first');
    expect(plainText('Brain **v0.5.0 is deploy')).toBe('Brain v0.5.0 is deploy');
    expect(plainText('')).toBe('');
    expect(plainText(undefined)).toBe('');
    expect(plainText('plain text stays')).toBe('plain text stays');
  });
});

describe('plainSnippet', () => {
  /** The highlighted words of a cleaned snippet; \u2039word\u203a in the input marks a highlight. */
  const clean = (s: string) => {
    let text = '';
    const highlights: [number, number][] = [];
    for (const ch of s) {
      if (ch === '\u2039') highlights.push([text.length, -1]);
      else if (ch === '\u203a') highlights[highlights.length - 1]![1] = text.length;
      else text += ch;
    }
    const out = plainSnippet(text, highlights);
    return { text: out.text, words: out.highlights.map(([a, b]) => out.text.slice(a, b)) };
  };

  it('a folded table, heading and fence read as text; the highlights stay on their words', () => {
    expect(clean('| | `finish_later` | banner “Finish ‹payouts› setup” | yes, ‹payouts› held | | `active` | nothing | — | ## Webhook ```ts')).toEqual({
      text: 'finish_later · banner “Finish payouts setup” · yes, payouts held · active · nothing · — · Webhook',
      words: ['payouts', 'payouts'],
    });
    expect(clean('| ‹Step› | Owner | | --- | :---: | | one | ops |')).toEqual({ text: 'Step · Owner · one · ops', words: ['Step'] });
  });

  it('strong, links, code and list boxes: markup goes, highlighted words stay, a highlight inside a removed address goes with it', () => {
    expect(clean('# Plan the **‹payout› hold** in [the ‹ledger›](notes/‹ledger›.md) with `‹hold›_days` - [ ] ‹check›')).toEqual({
      text: 'Plan the payout hold in the ledger with hold_days check',
      words: ['payout', 'ledger', 'hold', 'check'],
    });
    expect(clean('_‹soon›_ and **‹bold›**')).toEqual({ text: 'soon and bold', words: ['soon', 'bold'] });
  });

  it('snake_case, a shell pipe, a number sign and HTML-looking text are not markup', () => {
    for (const s of ['‹max›_open_‹proposals› = 3', 'run ps aux | grep ‹node› now', 'issue #12 of ‹hive›', 'for <b>‹handover›</b> tasks']) {
      expect(clean(s).text).toBe(s.replace(/[‹›]/g, ''));
    }
    expect(clean('‹max›_open_‹proposals› = 3').words).toEqual(['max', 'proposals']);
  });

  it('the title a snippet opens with is not repeated; a longer word that starts like it stays', () => {
    expect(plainSnippet('# Payout hold The **payout** waits', [[2, 8], [20, 26]], 'Payout hold')).toEqual({ text: 'The payout waits', highlights: [[4, 10]] });
    expect(plainSnippet('Payouts wait', [[0, 7]], 'Payout')).toEqual({ text: 'Payouts wait', highlights: [[0, 7]] });
  });

  it('without highlights, and with ranges outside the text', () => {
    expect(plainSnippet('a **b**')).toEqual({ text: 'a b', highlights: [] });
    expect(plainSnippet('abc', [[2, 9]])).toEqual({ text: 'abc', highlights: [] });
  });
});
