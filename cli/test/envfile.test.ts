// The strict env format (shared with the web sender page): parse, serialize, round-trip, refusals by line number only.
import { describe, expect, it } from 'vitest';
import { decodeUtf8, envValueProblem, parseEnv, serializeEnv } from '../src/secret/envfile.js';

const errorOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('no error');
};

describe('env format', () => {
  it("parses NAME='value' lines with one optional trailing LF, in file order", () => {
    expect(parseEnv("DUMMY_B='dummy-value-0002'\nDUMMY_A='with \"double\" and spaces = ok'\n")).toEqual([
      ['DUMMY_B', 'dummy-value-0002'],
      ['DUMMY_A', 'with "double" and spaces = ok'],
    ]);
    expect(parseEnv("DUMMY_A='x'")).toEqual([['DUMMY_A', 'x']]);
    expect(parseEnv('')).toEqual([]);
  });

  it('refuses anything else, citing the line number and never the value', () => {
    const secret = 'dummyvalue7731';
    const cases: [string, string][] = [
      [`DUMMY_A='${secret}'\n\n`, 'line 2: not a'],
      [`\nDUMMY_A='${secret}'`, 'line 1: not a'],
      [`# comment ${secret}\n`, 'line 1: not a'],
      [`export DUMMY_A='${secret}'\n`, 'line 1: not a'],
      [`DUMMY_A = '${secret}'\n`, 'line 1: not a'],
      [`DUMMY_A="${secret}"\n`, 'line 1: not a'],
      [`DUMMY_A=${secret}\n`, 'line 1: not a'],
      [` DUMMY_A='${secret}'\n`, 'line 1: not a'],
      [`DUMMY_A='${secret}'\r\n`, 'line 1: not a'],
      [`DUMMY_A='${secret}'\nDUMMY_B='it''s'\n`, 'line 2: not a'],
      [`dummy_a='${secret}'\n`, 'line 1: not a'],
      [`DUMMY_A='${secret}'\nPATH='${secret}'\n`, 'line 2: the name is not allowed'],
      [`DUMMY_A='${secret}'\nDUMMY_A='${secret}'\n`, 'line 2: the name is given twice'],
      [`DUMMY_A=''\n`, 'line 1: the value is empty'],
      [`DUMMY_A='${secret}\u0007'\n`, 'line 1: the value has a line break or a control character'],
      [`DUMMY_A='${secret}\u0000'\n`, 'line 1: the value has a line break or a control character'],
      [`DUMMY_A='${secret}\u0085'\n`, 'line 1: the value has a line break or a control character'],
      [`DUMMY_A='${secret}\r'\n`, 'line 1: the value has a line break or a control character'],
      [`DUMMY_A='${'x'.repeat(16 * 1024 + 1)}'\n`, 'line 1: the value is longer than 16 KiB'],
      [`DUMMY_A='${secret}\ud800'\n`, 'line 1: the value is not valid UTF-8'],
    ];
    for (const [text, want] of cases) {
      const msg = errorOf(() => parseEnv(text));
      expect([text.slice(0, 30), msg]).toEqual([text.slice(0, 30), expect.stringContaining(want)]);
      expect(msg).not.toContain(secret);
    }
    expect(parseEnv(`DUMMY_A='${'x'.repeat(16 * 1024)}'`)[0]![1]).toHaveLength(16 * 1024);
  });

  it('refuses invalid UTF-8 bytes', () => {
    expect(errorOf(() => decodeUtf8(new Uint8Array([0x41, 0xff, 0x42])))).toBe('the input is not valid UTF-8');
    expect(decodeUtf8(new Uint8Array(Buffer.from("A='é'")))).toBe("A='é'");
  });

  it("serializes and round-trips exactly; values with ', CR, LF, NUL or control characters are refused (use files:)", () => {
    const entries: [string, string][] = [
      ['DUMMY_B', 'dummy-value-0001'],
      ['DUMMY_A', 'ünï "côdé" = $HOME `x` \\ \t-not-allowed'.replace('\t', ' ')],
    ];
    const text = serializeEnv(entries);
    expect(text).toBe(`DUMMY_B='dummy-value-0001'\nDUMMY_A='${entries[1]![1]}'\n`);
    expect(parseEnv(text)).toEqual(entries);
    for (const bad of ["it's", 'a\nb', 'a\rb', 'a\0b', 'a\tb', '\u001b[31m', '']) {
      expect(envValueProblem(bad)).not.toBeNull();
      expect(() => serializeEnv([['DUMMY_A', bad]])).toThrow(/value #1/);
    }
  });
});
