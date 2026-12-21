// Exit codes of the client CLI, and the one error type that carries one.
export const EXIT = {
  ok: 0,
  /** The operation answered with an error. */
  opError: 1,
  /** Wrong arguments, a refused URL or bad local input. */
  usage: 2,
  /** Not authenticated, or any redirect (a Cloudflare Access login, a wrong URL). */
  auth: 3,
  /** Unreachable, timed out, 5xx, 429 or a retryable error: try again later. */
  unavailable: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * An expected failure. `message` is a fixed text written by this CLI: it may name a variable, a header,
 * a profile, a file or the origin, never a token or a header value, and never an exception's message.
 */
export class CliError extends Error {
  constructor(
    readonly exitCode: ExitCode,
    message: string,
    /** The operation's error code, for an answer of the operation (exit 1, or 4 when retryable). */
    readonly code?: string,
  ) {
    super(message);
  }
}

export const usageError = (message: string): CliError => new CliError(EXIT.usage, message);
