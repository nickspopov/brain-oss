// The strict env format shared by `brain secret send` (its input) and the `env:` sink (its output), the same rule as
// the web sender page: one `NAME='value'` per line, LF only, one trailing LF allowed, nothing else (no blank lines,
// comments, `export`, spaces around `=` or double quotes). Not meant to be `source`d. Errors cite line numbers or
// positions only, never a value.
import { secretNameProblem } from '../../../src/core/secrets/names.js';

export const MAX_VALUE_BYTES = 16 * 1024;

const LINE_RE = /^([A-Z_][A-Z0-9_]{0,63})='([^']*)'$/;
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export class EnvError extends Error {}

/** Why a value can't be a line of an env file, or null. Never quotes the value. */
export function envValueProblem(v: string): string | null {
  if (v.length === 0) return 'is empty';
  if (LONE_SURROGATE_RE.test(v)) return 'is not valid UTF-8';
  if (Buffer.byteLength(v, 'utf8') > MAX_VALUE_BYTES) return 'is longer than 16 KiB';
  if (v.includes("'")) return "has a single quote (')";
  if (CONTROL_RE.test(v)) return 'has a line break or a control character';
  return null;
}

/** Bytes → text; refuses invalid UTF-8 (no line number: the position would be a byte offset into the values). */
export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EnvError('the input is not valid UTF-8');
  }
}

/** Parses the whole text; names must pass the shared name rule and appear once. Returns entries in file order. */
export function parseEnv(text: string): [string, string][] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const out: [string, string][] = [];
  const seen = new Set<string>();
  lines.forEach((line, i) => {
    const n = i + 1;
    const m = LINE_RE.exec(line);
    if (!m) throw new EnvError(`line ${n}: not a NAME='value' line`);
    const [, name, value] = m as unknown as [string, string, string];
    if (secretNameProblem(name)) throw new EnvError(`line ${n}: the name is not allowed`);
    if (seen.has(name)) throw new EnvError(`line ${n}: the name is given twice`);
    const p = envValueProblem(value);
    if (p) throw new EnvError(`line ${n}: the value ${p}`);
    seen.add(name);
    out.push([name, value]);
  });
  return out;
}

/** Entries → the file text, checked to round-trip exactly through parseEnv. */
export function serializeEnv(entries: readonly (readonly [string, string])[]): string {
  entries.forEach(([, v], i) => {
    const p = envValueProblem(v);
    if (p) throw new EnvError(`value #${i + 1} ${p}`);
  });
  const text = entries.map(([k, v]) => `${k}='${v}'\n`).join('');
  const back = parseEnv(text);
  if (back.length !== entries.length || back.some(([k, v], i) => k !== entries[i]![0] || v !== entries[i]![1])) throw new EnvError('the env file does not read back');
  return text;
}
