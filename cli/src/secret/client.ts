// Server calls of `brain secret …`: callOp with retries for transport failures and busy answers until a deadline,
// then exit 8 (never the generic CLI's 4). An operation's refusal becomes OpRefused with its code only; the server's
// message is never printed.
import { CliError, EXIT } from '../exit.js';
import { callOp, type Target } from '../http.js';
import { SECRET_EXIT, SecretError } from './exit.js';

export class OpRefused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export const LOST = 'channel lost or server unreachable';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface CallOptions {
  /** performance.now() after which a failed attempt is not retried. */
  until: number;
  timeoutMs?: number;
  /** Called before each retry (the earlier attempt may have reached the server). */
  onRetry?: () => void;
}

export async function secretCall<T>(target: Target, op: string, input: Record<string, unknown>, opts: CallOptions): Promise<T> {
  let backoff = 500;
  for (;;) {
    try {
      return (await callOp(target, op, input, opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {})).result as T;
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      if (err.exitCode === EXIT.auth) throw new SecretError(SECRET_EXIT.auth, err.message);
      if (err.exitCode === EXIT.opError) throw new OpRefused(err.code ?? 'unknown');
      if (err.exitCode !== EXIT.unavailable) throw new SecretError(SECRET_EXIT.opError, `${op} failed`);
      const left = opts.until - performance.now();
      if (left <= 0) throw new SecretError(SECRET_EXIT.lost, LOST);
      opts.onRetry?.();
      await sleep(Math.min(backoff, left));
      backoff = Math.min(backoff * 2, 5000);
    }
  }
}
