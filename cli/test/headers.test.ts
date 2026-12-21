import { describe, expect, it } from 'vitest';
import { CliError } from '../src/exit.js';
import { checkHeaderNames, parseHeadersEnv } from '../src/headers.js';

const VALUE = 'gateway-value-not-real';

function refusal(fn: () => unknown): CliError {
  try {
    fn();
  } catch (err) {
    if (err instanceof CliError) return err;
    throw err;
  }
  throw new Error('accepted');
}

describe('BRAIN_HEADERS', () => {
  it('parses a JSON object of string values; empty or unset is no headers', () => {
    expect(parseHeadersEnv(JSON.stringify({ 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': VALUE }))).toEqual({
      'CF-Access-Client-Id': 'id',
      'CF-Access-Client-Secret': VALUE,
    });
    expect(parseHeadersEnv(undefined)).toEqual({});
    expect(parseHeadersEnv('  ')).toEqual({});
  });

  it('refuses bad input with exit 2 and texts that name the header, never the value', () => {
    const cases: [string, string][] = [
      [`{"X-Gw": "${VALUE}"`, 'BRAIN_HEADERS is not valid JSON'],
      // V8 quotes the input in "Unexpected token" messages.
      [`{"X-Gw": ${VALUE}}`, 'BRAIN_HEADERS is not valid JSON'],
      [JSON.stringify([VALUE]), 'must be a JSON object'],
      [JSON.stringify(VALUE), 'must be a JSON object'],
      [JSON.stringify({ [`bad name ${VALUE}`]: 'x' }), 'invalid header name'],
      [JSON.stringify({ 'X-Gw': 42 }), 'the value of X-Gw must be a string'],
      [JSON.stringify({ 'X-Gw': `${VALUE}\r\nX-Evil: 1` }), 'the value of X-Gw contains a line break'],
      [JSON.stringify({ Authorization: `Bearer ${VALUE}` }), 'Authorization is set by brain itself'],
      [JSON.stringify({ 'x-brain-client': VALUE }), 'x-brain-client is set by brain itself'],
      [JSON.stringify({ 'X-Gw': VALUE, 'x-gw': VALUE }), 'given twice'],
    ];
    for (const [raw, text] of cases) {
      const e = refusal(() => parseHeadersEnv(raw));
      expect(e.exitCode, raw).toBe(2);
      expect(e.message, raw).toContain(text);
      expect(e.message, raw).not.toContain(VALUE);
      // JSON.parse messages quote only the first characters of the input.
      expect(e.message, raw).not.toContain(VALUE.slice(0, 6));
    }
  });

  it('--header names follow the same rules', () => {
    expect(() => checkHeaderNames(['CF-Access-Client-Id', 'CF-Access-Client-Secret'], '--header')).not.toThrow();
    expect(refusal(() => checkHeaderNames(['authorization'], '--header')).message).toContain('set by brain itself');
    expect(refusal(() => checkHeaderNames(['X-A', 'x-a'], '--header')).message).toContain('given twice');
    expect(refusal(() => checkHeaderNames(['a:b'], '--header')).message).toContain('invalid header name');
  });
});
