// The server address of a profile: an origin only, https except on loopback.
import { usageError } from './exit.js';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `raw` → the canonical origin (scheme://host[:port]). `source` names where the value came from
 * (`--url`, `BRAIN_URL`); errors name it and never repeat the value, which could carry a credential.
 */
export function parseOrigin(raw: string, source: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw usageError(`${source} is not a URL`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw usageError(`${source} must start with https://`);
  if (u.username || u.password || u.host === '' || /^[a-z]+:\/\/[^/]*@/i.test(raw.trim())) {
    throw usageError(`${source} must not carry credentials; the token is read by brain login`);
  }
  if (raw.includes('?') || raw.includes('#')) throw usageError(`${source} must not have a query or a fragment`);
  if (u.pathname !== '/') throw usageError(`${source} must be the server origin only (scheme, host and port), without a path`);
  if (u.protocol === 'http:' && !LOOPBACK.has(u.hostname)) {
    throw usageError(`${source}: plain http:// is allowed only for 127.0.0.1, ::1 and localhost; use https://`);
  }
  return u.origin;
}
