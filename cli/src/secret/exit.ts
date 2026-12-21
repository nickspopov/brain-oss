// Exit codes of `brain secret …` (design §7) and its one error type. They differ from the generic CLI's on purpose:
// 4 is "cancelled or declined" here, and a server that stays unreachable is 8 ("channel lost or server unreachable").
export const SECRET_EXIT = {
  ok: 0,
  /** An operation refused for another reason (conflict, quota, already sent). */
  opError: 1,
  usage: 2,
  auth: 3,
  /** The receiver cancelled or the sender declined. */
  closed: 4,
  /** The destination failed its checks (preflight or publish) or could not be written. */
  sink: 5,
  /** Decryption failed, or the names did not match (receiver); the channel does not match --to/--name (sender). */
  rejected: 6,
  /** Installed, but the server never confirmed the ack. */
  unacked: 7,
  /** The channel is gone (not found, superseded, server restarted) or the server stayed unreachable. */
  lost: 8,
  /** The local deadline passed: nothing was decrypted. */
  expired: 9,
} as const;

/**
 * An expected failure of a secret command. `message` is a fixed text of this CLI: it may name a path, a channel id, a
 * principal or a position (`--name #2`, `line 3`), never a value, a secret name or an exception's message.
 */
export class SecretError extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
  ) {
    super(message);
  }
}
