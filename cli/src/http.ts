// The only module that talks to a server: POST /api/v1/ops/{op} on the profile's origin, never anywhere else.
import { CliError, EXIT } from './exit.js';
import { CLIENT_HEADER } from './version.js';

export interface Target {
  /** Canonical origin from parseOrigin. */
  origin: string;
  token: string;
  /** Extra headers (names checked by headers.ts). */
  headers: Record<string, string>;
}

export interface OpAnswer {
  result: unknown;
  /** The whole REST envelope, for --json. */
  envelope: Record<string, unknown>;
}

export const TIMEOUT_MS = 30_000;

export const REDIRECT_MESSAGE =
  'The server answered with a redirect (HTTP 3xx): a Cloudflare Access login or a wrong URL. Nothing was sent to the redirect target.';

const UNAUTHENTICATED_MESSAGE =
  'Not authenticated: the token is wrong, revoked or expired, or a proxy in front of Brain refused the extra headers. Run brain login again.';

interface ErrorBody {
  code: string;
  message: string;
  retryable?: boolean;
}

function envelopeOf(text: string): Record<string, unknown> | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // JSON.parse messages quote their input: never shown.
    return null;
  }
  if (typeof body !== 'object' || body === null || typeof (body as { ok?: unknown }).ok !== 'boolean') return null;
  return body as Record<string, unknown>;
}

function errorOf(envelope: Record<string, unknown>): ErrorBody | null {
  const e = envelope.error as Partial<ErrorBody> | undefined;
  return e && typeof e.code === 'string' && typeof e.message === 'string' ? (e as ErrorBody) : null;
}

/** Whole seconds to wait after a 429: from the error details, else the Retry-After header. Only a number is ever taken. */
function waitSeconds(text: string, retryAfter: string | null): number | undefined {
  const details = (envelopeOf(text)?.error as { details?: { retry_after_seconds?: unknown } | null } | null | undefined)?.details;
  const fromHeader = retryAfter !== null && /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter) : undefined;
  return [details?.retry_after_seconds, fromHeader].find((s): s is number => Number.isSafeInteger(s) && (s as number) > 0);
}

/** HTTP status, body text and Retry-After header → the answer, or the CliError with its exit code. */
export function classify(status: number, text: string, retryAfter: string | null = null): OpAnswer | CliError {
  if (status >= 300 && status < 400) return new CliError(EXIT.auth, REDIRECT_MESSAGE);
  if (status === 401) return new CliError(EXIT.auth, UNAUTHENTICATED_MESSAGE);
  const wait = status === 429 ? waitSeconds(text, retryAfter) : undefined;
  if (wait !== undefined) return new CliError(EXIT.unavailable, `Too many requests. Wait ${wait} s, then run the command again.`);
  if (status === 429 || status >= 500) return new CliError(EXIT.unavailable, `The server is busy or failing (HTTP ${status}); try again later.`);
  const envelope = envelopeOf(text);
  if (!envelope) {
    if (status === 403) return new CliError(EXIT.auth, `Access refused (HTTP 403) by something in front of Brain; check the extra headers of the profile.`);
    return new CliError(EXIT.unavailable, `The answer (HTTP ${status}) is not from Brain: check the URL and any proxy in front of it.`);
  }
  if (envelope.ok === true && status === 200) return { result: envelope.result, envelope };
  const error = envelope.ok === false ? errorOf(envelope) : null;
  if (!error) return new CliError(EXIT.unavailable, `The answer (HTTP ${status}) is not a valid Brain answer.`);
  if (error.code === 'unauthenticated') return new CliError(EXIT.auth, UNAUTHENTICATED_MESSAGE);
  if (error.code === 'rate_limited' || error.retryable === true) {
    return new CliError(EXIT.unavailable, `${error.code}: ${error.message} (temporary; try again later)`, error.code);
  }
  return new CliError(EXIT.opError, `${error.code}: ${error.message}`, error.code);
}

export interface CallOptions {
  timeoutMs?: number;
  /** Ask for the MCP text (`X-Brain-Render: text`): a success envelope then carries `content` instead of `result`. */
  render?: boolean;
}

/** Calls one operation. Redirects are never followed; errors carry fixed texts only. */
export async function callOp(target: Target, op: string, input: unknown, opts: CallOptions = {}): Promise<OpAnswer> {
  const res = await send(target, 'POST', `/api/v1/ops/${encodeURIComponent(op)}`, JSON.stringify(input), opts.render ? { 'x-brain-render': 'text' } : {}, opts.timeoutMs);
  const answer = classify(res.status, res.text, res.retryAfter);
  if (answer instanceof CliError) throw answer;
  return answer;
}

/** GET /api/v1/openapi.json: the caller's operations. Same rules as callOp. */
export async function getOpenApi(target: Target): Promise<Record<string, unknown>> {
  const res = await send(target, 'GET', '/api/v1/openapi.json', undefined, {});
  if (res.status === 200) {
    let doc: unknown;
    try {
      doc = JSON.parse(res.text);
    } catch {
      doc = null;
    }
    const d = doc as { openapi?: unknown; paths?: unknown } | null;
    if (d && typeof d === 'object' && typeof d.openapi === 'string' && d.paths && typeof d.paths === 'object') return d as Record<string, unknown>;
  }
  const answer = res.status === 200 ? null : classify(res.status, res.text, res.retryAfter);
  throw answer instanceof CliError ? answer : new CliError(EXIT.unavailable, `The answer (HTTP ${res.status}) is not from Brain: check the URL and any proxy in front of it.`);
}

/** One request to the profile's origin. */
async function send(target: Target, method: 'GET' | 'POST', path: string, body: string | undefined, extra: Record<string, string>, timeoutMs = TIMEOUT_MS): Promise<{ status: number; text: string; retryAfter: string | null }> {
  const url = new URL(path, target.origin);
  if (url.origin !== target.origin) throw new CliError(EXIT.usage, 'Internal error: the request URL left the profile origin.');
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(target.headers)) headers[k] = v;
  Object.assign(headers, extra);
  if (body !== undefined) headers['content-type'] = 'application/json';
  headers.accept = 'application/json';
  headers['x-brain-client'] = CLIENT_HEADER;
  headers.authorization = `Bearer ${target.token}`;
  try {
    const res = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      // Never follow: fetch would forward the extra headers (CF-Access-Client-Secret) to another origin.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Spec fetch hides a manual redirect as an `opaqueredirect` with status 0; Node returns the 3xx itself.
    return { status: res.type === 'opaqueredirect' ? 302 : res.status, text: await res.text(), retryAfter: res.headers.get('retry-after') };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new CliError(EXIT.unavailable, `No answer from ${target.origin} within ${Math.round(timeoutMs / 1000)} s; try again later.`);
    }
    throw new CliError(EXIT.unavailable, `Cannot reach ${target.origin}; check the URL and the network.`);
  }
}
