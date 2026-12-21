import { describe, expect, it } from 'vitest';
import { CliError } from '../src/exit.js';
import { splitLines } from '../src/prompt.js';

describe('stdin lines', () => {
  it('takes one line per label, final newline optional, CRLF accepted', () => {
    expect(splitLines('brn_a\n', ['Token'])).toEqual(['brn_a']);
    expect(splitLines('brn_a\r\nid\r\nsecret', ['Token', 'X-Id', 'X-Secret'])).toEqual(['brn_a', 'id', 'secret']);
  });

  it('refuses too few, too many or empty lines without echoing them', () => {
    for (const text of ['', '\n', 'brn_a\nextra-value\n', 'brn_a\n\n']) {
      let e: unknown;
      try {
        splitLines(text, ['Token']);
      } catch (x) {
        e = x;
      }
      expect(e).toBeInstanceOf(CliError);
      expect((e as CliError).exitCode).toBe(2);
      expect((e as CliError).message).not.toContain('extra-value');
    }
  });
});
