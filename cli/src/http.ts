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

/** HTTP status and body text → the answer, or the CliError with its exit code. */
export function classify(status: number, text: string): OpAnswer | CliError {
  if (status >= 300 && status < 400) return new CliError(EXIT.auth, REDIRECT_MESSAGE);
  if (status === 401) return new CliError(EXIT.auth, UNAUTHENTICATED_MESSAGE);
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
    return new CliError(EXIT.unavailable, `${error.code}: ${error.message} (temporary; try again later)`);
  }
  return new CliError(EXIT.opError, `${error.code}: ${error.message}`);
}

/** Calls one operation. Redirects are never followed; errors carry fixed texts only. */
export async function callOp(target: Target, op: string, input: unknown, opts: { timeoutMs?: number } = {}): Promise<OpAnswer> {
  const url = new URL(`/api/v1/ops/${encodeURIComponent(op)}`, target.origin);
  if (url.origin !== target.origin) throw new CliError(EXIT.usage, 'Internal error: the request URL left the profile origin.');
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(target.headers)) headers[k] = v;
  headers['content-type'] = 'application/json';
  headers.accept = 'application/json';
  headers['x-brain-client'] = CLIENT_HEADER;
  headers.authorization = `Bearer ${target.token}`;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  let status: number;
  let text: string;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
      // Never follow: fetch would forward the extra headers (CF-Access-Client-Secret) to another origin.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Spec fetch hides a manual redirect as an `opaqueredirect` with status 0; Node returns the 3xx itself.
    status = res.type === 'opaqueredirect' ? 302 : res.status;
    text = await res.text();
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new CliError(EXIT.unavailable, `No answer from ${target.origin} within ${Math.round(timeoutMs / 1000)} s; try again later.`);
    }
    throw new CliError(EXIT.unavailable, `Cannot reach ${target.origin}; check the URL and the network.`);
  }
  const answer = classify(status, text);
  if (answer instanceof CliError) throw answer;
  return answer;
}
