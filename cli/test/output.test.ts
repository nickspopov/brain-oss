import { describe, expect, it } from 'vitest';
import { registerSecret, sanitize } from '../src/output.js';

describe('sanitize', () => {
  it('strips control characters except \\n and \\t', () => {
    expect(sanitize('a\u001b[31mred\u001b[0m\tb\nc\r\u0000\u0007\u007f\u009b')).toBe('a[31mred[0m\tb\nc');
  });

  it('strips bidirectional overrides and isolates', () => {
    expect(sanitize('x\u202eevil\u202cy\u2066z\u2069')).toBe('xevilyz');
  });

  it('keeps ordinary Unicode', () => {
    expect(sanitize('Grüße → 日本 ✓')).toBe('Grüße → 日本 ✓');
  });

  it('redacts registered secrets wherever they appear', () => {
    registerSecret('brn_dummy-token-for-output-test');
    expect(sanitize('echo: brn_dummy-token-for-output-test!')).toBe('echo: [redacted]!');
    // A secret split by a control character is joined by stripping and still redacted.
    expect(sanitize('brn_dummy-\u001btoken-for-output-test')).toBe('[redacted]');
  });
});
