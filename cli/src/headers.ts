// Extra request headers (a Cloudflare Access service token and the like): names and values are checked
// like BRAIN_HEADERS of brain-mcp. Errors name the variable or the header, never a value.
import { usageError } from './exit.js';

const NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Set by the CLI itself; an extra header may not replace them. */
const RESERVED = new Set(['authorization', 'x-brain-client', 'x-brain-render', 'content-type', 'content-length', 'host', 'accept']);

/** Checks a header name; `source` is `BRAIN_HEADERS` or `--header`. */
export function checkHeaderName(name: string, source: string): void {
  if (!NAME_RE.test(name)) throw usageError(`${source} has an invalid header name`);
  if (RESERVED.has(name.toLowerCase())) throw usageError(`${source}: ${name} is set by brain itself and cannot be an extra header`);
}

export function checkHeaderValue(name: string, value: string, source: string): void {
  if (/[\r\n\0]/.test(value)) throw usageError(`${source}: the value of ${name} contains a line break`);
}

/** Names from repeated `--header`: valid, not reserved, no duplicates (case-insensitive). */
export function checkHeaderNames(names: string[], source: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    checkHeaderName(name, source);
    if (seen.has(name.toLowerCase())) throw usageError(`${source}: ${name} is given twice`);
    seen.add(name.toLowerCase());
  }
}

/** BRAIN_HEADERS: a JSON object of header names to string values. */
export function parseHeadersEnv(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const text = raw?.trim();
  if (!text) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw usageError('BRAIN_HEADERS is not valid JSON; expected an object like {"Header-Name":"value"}');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw usageError('BRAIN_HEADERS must be a JSON object of header names to string values');
  }
  checkHeaderNames(Object.keys(parsed), 'BRAIN_HEADERS');
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') throw usageError(`BRAIN_HEADERS: the value of ${name} must be a string`);
    checkHeaderValue(name, value, 'BRAIN_HEADERS');
    out[name] = value;
  }
  return out;
}
