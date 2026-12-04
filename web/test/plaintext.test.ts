// plainText: inline markdown out of one-line previews (0.5.0 acceptance: `Coder: Brain **v0.5.0** is deployed…` on the
// agent page). One helper for every preview: Today's rows, conversation rows, the palette and the inbox.
import { describe, expect, it } from 'vitest';
import { plainText } from '../src/lib/plaintext';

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
