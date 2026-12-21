// Everything the CLI prints goes through here: control characters are stripped and known secrets redacted.

// C0 and C1 controls except \t and \n, DEL, and bidirectional overrides/isolates (they reorder what a terminal shows).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const secrets = new Set<string>();

/** A token or header value of this run: never printed, even if a server echoes it back. */
export function registerSecret(value: string): void {
  if (value.length > 0) secrets.add(value);
}

export function sanitize(text: string): string {
  let out = text.replace(UNSAFE, '');
  for (const s of secrets) out = out.split(s).join('[redacted]');
  return out;
}

export function print(text: string): void {
  process.stdout.write(sanitize(text));
}

export function printErr(text: string): void {
  process.stderr.write(sanitize(text));
}
