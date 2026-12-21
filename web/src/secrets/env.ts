// The strict `.env` form of a secret drop (design §5, the `env:` sink): one `NAME='value'` line per name. The same rule
// as the `brain secret` CLI, so a file the receiver's CLI wrote, or a sender's `.env`, pastes into the page as is.
// Errors name a line number only, never a value or a name (a mis-pasted key could be either).

/** A value: 1 byte … 16 KiB of UTF-8 (design §3.3, the seal format). */
export const VALUE_MAX_BYTES = 16 * 1024;

const LINE_RE = /^([A-Z_][A-Z0-9_]{0,63})='([^']*)'$/;
/** C0 controls (CR, LF, NUL, tab …), DEL and C1 controls. */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
/** A lone UTF-16 surrogate: not encodable as UTF-8. */
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export type EnvResult = { ok: true; values: Map<string, string> } | { ok: false; line: number | null; reason: string };

/** Why a value can't be sent, or `null` (also used for values typed into the fields). */
export function valueProblem(value: string): string | null {
  if (value.length === 0) return 'is empty';
  if (LONE_SURROGATE_RE.test(value)) return 'is not valid text';
  if (new TextEncoder().encode(value).length > VALUE_MAX_BYTES) return 'is longer than 16 KiB';
  return null;
}

/** Whether pasted text is meant as `.env` lines rather than one value: its first line starts `NAME='`. */
export function looksLikeEnv(text: string): boolean {
  return /^[A-Z_][A-Z0-9_]*='/.test(text);
}

/**
 * Parses `.env` text strictly: LF-separated lines, one trailing LF allowed, every line exactly `NAME='value'` (no blank
 * lines, comments, `export`, spaces or double quotes); a value without `'` or control characters; no duplicates.
 */
export function parseEnv(text: string): EnvResult {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const values = new Map<string, string>();
  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    const m = LINE_RE.exec(line);
    if (!m) return { ok: false, line: n, reason: "is not NAME='value'" };
    const [, name, value] = m as unknown as [string, string, string];
    if (CONTROL_RE.test(value)) return { ok: false, line: n, reason: 'has a control character in the value' };
    const p = valueProblem(value);
    if (p) return { ok: false, line: n, reason: `value ${p}` };
    if (values.has(name)) return { ok: false, line: n, reason: 'repeats a name' };
    values.set(name, value);
  }
  return { ok: true, values };
}
