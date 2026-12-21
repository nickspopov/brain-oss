// `brain secret request|send|pending|status|cancel|decline` (design §3.1, §7). One top-level handler prints fixed
// texts only (never an exception's message, never a value or a secret name), with the secret exit codes (exit.ts).
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { secretNamesProblems } from '../../../src/core/secrets/names.js';
import { CliError, EXIT } from '../exit.js';
import type { Target } from '../http.js';
import { print, printErr } from '../output.js';
import { resolveSession } from '../profile.js';
import { readSecrets } from '../prompt.js';
import { LOST, OpRefused, secretCall } from './client.js';
import { decodeUtf8, EnvError, envValueProblem, parseEnv } from './envfile.js';
import { SECRET_EXIT, SecretError } from './exit.js';
import { harden } from './harden.js';
import { fromB64url, newReceiverKey, openSealed, seal, SealFailure, type CryptoKeyPair } from './seal.js';
import { install, InstallError, parseSink, preflight, SinkError, type Sink } from './sink.js';

type Env = Record<string, string | undefined>;

const PROFILE = { profile: { type: 'string' } } as const;

export const SECRET_USAGE: Record<string, string> = {
  request: 'brain secret request --from <principal> --name <NAME> [--name <NAME> ...] --into env:<file>|files:<dir> [--ttl 10m] [--profile <name>]',
  send: 'brain secret send <channel> --to <receiver> --name <NAME> [--name <NAME> ...] [--profile <name>] [< file.env]',
  pending: 'brain secret pending [--profile <name>]',
  status: 'brain secret status <channel> [--profile <name>]',
  cancel: 'brain secret cancel <channel> [--profile <name>]',
  decline: 'brain secret decline <channel> [--profile <name>]',
};

const usage = (message: string) => new SecretError(SECRET_EXIT.usage, message);
const fail = (code: number, message: string) => new SecretError(code, message);

/** parseArgs with fixed error texts (its own messages quote the argument). */
function parse<O extends NonNullable<ParseArgsConfig['options']>>(cmd: string, args: string[], options: O, positionals: number) {
  let r;
  try {
    r = parseArgs({ args, options, strict: true, allowPositionals: positionals > 0 });
  } catch {
    throw usage(`invalid arguments; usage: ${SECRET_USAGE[cmd]}`);
  }
  if (r.positionals.length !== positionals) throw usage(`invalid arguments; usage: ${SECRET_USAGE[cmd]}`);
  return r;
}

function checkNames(names: string[]): void {
  const p = secretNamesProblems(names)[0];
  if (p) throw usage(p.index === null ? `--name ${p.reason}` : `--name #${p.index + 1} ${p.reason}`);
}

const CHANNEL_RE = /^[A-Za-z0-9_-]{22}$/;
function checkChannel(id: string | undefined): string {
  if (id === undefined || !CHANNEL_RE.test(id)) throw usage('the channel id is 22 characters of A-Z, a-z, 0-9, _ and -');
  return id;
}

/** `90s`, `10m`, `1h` or plain seconds → seconds, 60–3600 (the server's range). */
export function parseTtl(raw: string): number {
  const m = /^([1-9][0-9]{0,4})([smh]?)$/.exec(raw);
  const s = m ? Number(m[1]) * (m[2] === 'h' ? 3600 : m[2] === 'm' ? 60 : 1) : NaN;
  if (!(s >= 60 && s <= 3600)) throw usage('--ttl must be between 1m and 1h (e.g. 90s, 10m, 1h)');
  return s;
}

const sameNames = (a: readonly string[], b: readonly string[]): boolean => {
  const x = [...a].sort();
  const y = [...b].sort();
  return x.length === y.length && x.every((n, i) => n === y[i]);
};

interface Party {
  name: string;
  display_name: string;
  external: boolean;
  manager: string | null;
  kind?: string;
}

interface View {
  channel_id: string;
  state: 'open' | 'accepted' | 'delivered';
  role: 'receiver' | 'sender';
  receiver: Party;
  sender: Party;
  names: string[];
  pubkey: string;
  expires_at: string;
}

interface WaitAnswer {
  state: 'open' | 'superseded' | 'cancelled' | 'declined' | 'delivered';
  expires_at: string;
  sender?: string;
  names?: string[];
  enc?: string;
  ct?: string;
}

const isView = (v: unknown): v is View => {
  const x = v as View | null;
  return (
    !!x &&
    typeof x.channel_id === 'string' &&
    typeof x.state === 'string' &&
    (x.role === 'receiver' || x.role === 'sender') &&
    typeof x.receiver?.name === 'string' &&
    typeof x.sender?.name === 'string' &&
    Array.isArray(x.names) &&
    x.names.every((n) => typeof n === 'string') &&
    typeof x.pubkey === 'string' &&
    typeof x.expires_at === 'string'
  );
};

const BAD_ANSWER = 'the server sent an answer this CLI does not understand';

/** secret_get with the uniform mapping: not_found → 8. */
async function getView(session: Target, id: string, until: number): Promise<View> {
  let v: unknown;
  try {
    v = await secretCall(session, 'secret_get', { channel_id: id }, { until });
  } catch (err) {
    if (err instanceof OpRefused) {
      if (err.code === 'not_found') throw fail(SECRET_EXIT.lost, 'no such secret request for you: wrong id, expired, closed or not yours');
      throw fail(SECRET_EXIT.opError, `secret_get refused (${err.code})`);
    }
    throw err;
  }
  if (!isView(v)) throw fail(SECRET_EXIT.opError, BAD_ANSWER);
  return v;
}

const party = (p: Party): string => `${p.name} (${p.display_name}, ${p.kind ? `${p.kind}, ` : ''}${p.external ? 'external' : 'internal'}${p.manager ? `, managed by ${p.manager}` : ''})`;

const sinkFail = (err: unknown): SecretError => {
  if (err instanceof SinkError) return fail(SECRET_EXIT.sink, err.message);
  throw err;
};

// --- request ---------------------------------------------------------------------------------------------------

async function request(args: string[], env: Env): Promise<number> {
  const { values: v } = parse('request', args, { ...PROFILE, from: { type: 'string' }, name: { type: 'string', multiple: true }, into: { type: 'string' }, ttl: { type: 'string' } }, 0);
  if (v.from === undefined || v.name === undefined || v.into === undefined) throw usage(`--from, --name and --into are required; usage: ${SECRET_USAGE.request}`);
  const names = v.name;
  checkNames(names);
  const ttl = parseTtl(v.ttl ?? '10m');
  const sink = parseSink(v.into, env);
  if (!sink) throw usage('--into must be env:<file> or files:<dir>');
  try {
    preflight(sink);
  } catch (err) {
    throw sinkFail(err);
  }
  const session = resolveSession(env, v.profile);
  const key = await newReceiverKey();
  // The local deadline: opened_at + ttl on this machine's monotonic clock, taken before the server's own.
  const deadline = performance.now() + ttl * 1000;
  let opened: { channel_id?: unknown; expires_at?: unknown; url?: unknown };
  try {
    // Not retried: a lost answer would leave an orphan request that expires on its own.
    opened = await secretCall(session, 'secret_open', { pubkey: key.pubkey, names, sender: v.from, ttl_seconds: ttl }, { until: 0 });
  } catch (err) {
    if (!(err instanceof OpRefused)) throw err;
    if (err.code === 'invalid_input') throw usage('the server refused the request: no such sender you can exchange secrets with, or a name it does not allow');
    if (err.code === 'quota_exceeded') throw fail(SECRET_EXIT.opError, 'you have too many open secret requests; cancel one first');
    throw fail(SECRET_EXIT.opError, `secret_open refused (${err.code})`);
  }
  if (typeof opened.channel_id !== 'string' || !CHANNEL_RE.test(opened.channel_id) || typeof opened.url !== 'string' || typeof opened.expires_at !== 'string') {
    throw fail(SECRET_EXIT.opError, BAD_ANSWER);
  }
  const id = opened.channel_id;
  const view = await getView(session, id, deadline);
  const receiver = view.receiver.name;
  printErr(
    `Secret request ${id}: ${names.length} secret(s) from ${view.sender.name}, until ${opened.expires_at}.\n` +
      `The sender opens ${opened.url}\n` +
      `  or runs: brain secret send ${id} --to ${receiver} --name … < file.env\n` +
      `Waiting; will install into ${sink.kind}:${sink.path}\n`,
  );
  return receive(session, id, receiver, names, sink, key.pair, deadline);
}

async function ack(session: Target, id: string, outcome: string, sink: Sink, until: number): Promise<boolean> {
  try {
    await secretCall(session, 'secret_ack', { channel_id: id, outcome, sink: sink.kind }, { until });
    return true;
  } catch (err) {
    if (err instanceof OpRefused || err instanceof SecretError) return false;
    throw err;
  }
}

/** A failure after delivery: tell the server (best effort, briefly), then end with `code`. */
async function refuse(session: Target, id: string, outcome: string, sink: Sink, code: number, message: string): Promise<never> {
  await ack(session, id, outcome, sink, performance.now() + 10_000);
  throw fail(code, message);
}

async function receive(session: Target, id: string, receiver: string, names: string[], sink: Sink, key: CryptoKeyPair, deadline: number): Promise<number> {
  let got: WaitAnswer;
  for (;;) {
    const left = deadline - performance.now();
    if (left < 1000) throw fail(SECRET_EXIT.expired, 'the request expired here before anything arrived; nothing was written');
    const wait = Math.min(50, Math.floor(left / 1000));
    try {
      got = await secretCall<WaitAnswer>(session, 'secret_wait', { channel_id: id, wait_seconds: wait }, { until: deadline, timeoutMs: (wait + 15) * 1000 });
    } catch (err) {
      if (!(err instanceof OpRefused)) throw err;
      if (err.code === 'not_found') throw fail(SECRET_EXIT.lost, `${LOST}: the request is gone (server restarted, revoked or expired); nothing was written`);
      throw fail(SECRET_EXIT.opError, `secret_wait refused (${err.code})`);
    }
    if (got.state === 'open') continue;
    if (got.state === 'cancelled') throw fail(SECRET_EXIT.closed, 'the request was cancelled; nothing was written');
    if (got.state === 'declined') throw fail(SECRET_EXIT.closed, 'the sender declined; nothing was written');
    if (got.state === 'superseded') throw fail(SECRET_EXIT.lost, `${LOST}: another wait with this token took over; nothing was written`);
    if (got.state === 'delivered') break;
    throw fail(SECRET_EXIT.opError, BAD_ANSWER);
  }
  if (performance.now() >= deadline) {
    await ack(session, id, 'expired_locally', sink, performance.now() + 10_000);
    throw fail(SECRET_EXIT.expired, 'the secrets arrived after the local deadline; nothing was decrypted or written');
  }
  const sender = typeof got.sender === 'string' ? got.sender : '?';
  if (!Array.isArray(got.names) || !sameNames(got.names, names) || typeof got.enc !== 'string' || typeof got.ct !== 'string') {
    return refuse(session, id, 'names_rejected', sink, SECRET_EXIT.rejected, 'the delivery does not carry the requested names; nothing was written');
  }
  let values: Record<string, string>;
  try {
    values = await openSealed(key, id, receiver, names, got.enc, got.ct);
  } catch (err) {
    if (!(err instanceof SealFailure)) throw err;
    if (err.kind === 'names') return refuse(session, id, 'names_rejected', sink, SECRET_EXIT.rejected, 'the decrypted secrets are not exactly the requested names; nothing was written');
    return refuse(session, id, 'decrypt_failed', sink, SECRET_EXIT.rejected, 'the secrets could not be decrypted; nothing was written');
  }
  const entries = names.map((n): [string, string] => [n, values[n]!]);
  if (sink.kind === 'env') {
    const bad = entries.findIndex(([, val]) => envValueProblem(val) !== null);
    if (bad >= 0) {
      const why = envValueProblem(entries[bad]![1]);
      return refuse(session, id, 'sink_failed', sink, SECRET_EXIT.sink, `the value for --name #${bad + 1} ${why}, so it cannot go into an env file; ask for it with --into files:<dir>. Nothing was written`);
    }
  }
  let left: string[];
  try {
    left = install(sink, entries);
  } catch (err) {
    // Nothing was published. A stage or lock that could not be removed is named; it is not an install.
    if (err instanceof InstallError) {
      const stays = err.left.length > 0 ? `; nothing was installed, but these could not be removed (remove them by hand): ${err.left.join(', ')}` : '; nothing was written';
      return refuse(session, id, 'sink_failed', sink, SECRET_EXIT.sink, `${err.message}${stays}. The values need a new request`);
    }
    throw err;
  }
  const line = `${names.join(', ')} → ${sink.path}${sink.kind === 'files' ? '/' : ''} (new, ${sink.kind === 'env' ? '0600' : '0700, files 0600'}) from ${sender}\n`;
  // Retried until the local deadline, and for at least a few seconds when the install ended close to it.
  const confirmed = await ack(session, id, 'installed', sink, Math.max(deadline, performance.now() + 15_000));
  print(line);
  // Published: what could not be cleaned up afterwards is named, and the install stands.
  for (const p of left) printErr(`brain secret: installed, but could not remove ${p}; remove it by hand (a stage is a second name of the installed file)\n`);
  if (!confirmed) {
    printErr('brain secret: installed, but the server did not confirm the ack (it will record the request as unknown)\n');
    return SECRET_EXIT.unacked;
  }
  return SECRET_EXIT.ok;
}

// --- send ------------------------------------------------------------------------------------------------------

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_CT_BYTES = 64 * 1024;

async function readStdin(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += (chunk as Buffer).length;
    if (size > MAX_INPUT_BYTES) throw usage('the input is larger than 1 MiB');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** The values, read only after the channel check: hidden prompts on a terminal, else NAME='value' lines on stdin. */
async function readValues(names: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (process.stdin.isTTY) {
    const vals = await readSecrets(names);
    vals.forEach((val, i) => {
      const p = envValueProblem(val);
      if (p) throw usage(`the value for --name #${i + 1} ${p}`);
      out[names[i]!] = val;
    });
    return out;
  }
  let entries: [string, string][];
  try {
    entries = parseEnv(decodeUtf8(await readStdin()));
  } catch (err) {
    if (err instanceof EnvError) throw usage(`stdin: ${err.message}; nothing was sent`);
    throw err;
  }
  const wanted = new Set(names);
  entries.forEach(([n, val], i) => {
    if (!wanted.has(n)) throw fail(SECRET_EXIT.rejected, `stdin line ${i + 1}: a name that was not requested; nothing was sent`);
    out[n] = val;
  });
  const missing = names.findIndex((n) => !Object.hasOwn(out, n));
  if (missing >= 0) throw fail(SECRET_EXIT.rejected, `stdin has no line for --name #${missing + 1}; nothing was sent`);
  return out;
}

async function send(args: string[], env: Env): Promise<number> {
  const { values: v, positionals } = parse('send', args, { ...PROFILE, to: { type: 'string' }, name: { type: 'string', multiple: true } }, 1);
  const id = checkChannel(positionals[0]);
  if (v.to === undefined || v.name === undefined) throw usage(`--to and --name are required; usage: ${SECRET_USAGE.send}`);
  const names = v.name;
  checkNames(names);
  const session = resolveSession(env, v.profile);
  const view = await getView(session, id, performance.now() + 30_000);
  // The request alone never authorizes a release: receiver and names are stated independently and compared first.
  if (view.role !== 'sender') throw fail(SECRET_EXIT.rejected, 'you are not the sender of this request; nothing was read or sent');
  if (view.receiver.name !== v.to) throw fail(SECRET_EXIT.rejected, `the receiver of this request is not ${v.to}; nothing was read or sent`);
  if (!sameNames(view.names, names)) throw fail(SECRET_EXIT.rejected, 'the requested names are not exactly the --name list; nothing was read or sent');
  if (view.state !== 'open') throw fail(SECRET_EXIT.opError, 'this request was already answered; nothing was read or sent');
  const values = await readValues(names);
  let sealed;
  try {
    sealed = await seal(view.pubkey, id, view.receiver.name, names, values);
  } catch (err) {
    if (err instanceof SealFailure) throw fail(SECRET_EXIT.opError, 'the request carries an unusable key; nothing was sent');
    throw err;
  }
  if ((fromB64url(sealed.ct)?.length ?? Infinity) > MAX_CT_BYTES) throw usage('the secrets are larger than 64 KiB together; nothing was sent');
  // A retry after a lost answer repeats the very same sealed payload, which the server accepts again.
  const payload = { channel_id: id, receiver: v.to, names, enc: sealed.enc, ct: sealed.ct };
  let retried = false;
  try {
    await secretCall(session, 'secret_send', payload, { until: performance.now() + 60_000, onRetry: () => (retried = true) });
  } catch (err) {
    if (!(err instanceof OpRefused)) throw err;
    if (err.code === 'not_found') {
      throw fail(SECRET_EXIT.lost, `${LOST}: the request is gone${retried ? ' (an earlier attempt whose answer was lost may have arrived; ask the receiver)' : ''}`);
    }
    if (err.code === 'invalid_input') throw fail(SECRET_EXIT.rejected, 'the server says the receiver or the names do not match the request');
    if (err.code === 'conflict') throw fail(SECRET_EXIT.opError, 'a different answer was already sent for this request');
    throw fail(SECRET_EXIT.opError, `secret_send refused (${err.code})`);
  }
  print(`Sent ${names.length} secret(s) to ${view.receiver.name} (request ${id}).\n`);
  return SECRET_EXIT.ok;
}

// --- pending, status, cancel, decline ---------------------------------------------------------------------------

async function pending(args: string[], env: Env): Promise<number> {
  const { values: v } = parse('pending', args, PROFILE, 0);
  const session = resolveSession(env, v.profile);
  let r: { channels?: unknown };
  try {
    r = await secretCall(session, 'secret_list', {}, { until: performance.now() + 30_000 });
  } catch (err) {
    if (err instanceof OpRefused) throw fail(SECRET_EXIT.opError, `secret_list refused (${err.code})`);
    throw err;
  }
  if (!Array.isArray(r.channels) || !r.channels.every(isView)) throw fail(SECRET_EXIT.opError, BAD_ANSWER);
  if (r.channels.length === 0) print('No open secret requests.\n');
  for (const c of r.channels) {
    const who = c.role === 'receiver' ? `from ${c.sender.name}` : `to ${c.receiver.name}${c.receiver.external ? ' (external)' : ''}`;
    print(`${c.channel_id}  ${c.role === 'receiver' ? 'you receive' : 'you send'}  ${who}  ${c.state}  ${c.names.join(', ')}  until ${c.expires_at}\n`);
  }
  return SECRET_EXIT.ok;
}

async function status(args: string[], env: Env): Promise<number> {
  const { values: v, positionals } = parse('status', args, PROFILE, 1);
  const id = checkChannel(positionals[0]);
  const c = await getView(resolveSession(env, v.profile), id, performance.now() + 30_000);
  print(
    `request   ${c.channel_id}\nstate     ${c.state}\nyou are   the ${c.role}\nreceiver  ${party(c.receiver)}\nsender    ${party(c.sender)}\n` +
      `names     ${c.names.join(', ')}\nuntil     ${c.expires_at}\n`,
  );
  return SECRET_EXIT.ok;
}

async function close(cmd: 'cancel' | 'decline', args: string[], env: Env): Promise<number> {
  const { values: v, positionals } = parse(cmd, args, PROFILE, 1);
  const id = checkChannel(positionals[0]);
  const session = resolveSession(env, v.profile);
  const until = performance.now() + 30_000;
  const c = await getView(session, id, until);
  if (cmd === 'cancel' && c.role !== 'receiver') throw usage('you are the sender of this request: use brain secret decline');
  if (cmd === 'decline' && c.role !== 'sender') throw usage('you are the receiver of this request: use brain secret cancel');
  try {
    await secretCall(session, 'secret_cancel', { channel_id: id }, { until });
  } catch (err) {
    if (!(err instanceof OpRefused)) throw err;
    if (err.code === 'not_found') throw fail(SECRET_EXIT.lost, 'no such secret request for this token (only the token that opened a request can cancel it)');
    if (err.code === 'conflict') throw fail(SECRET_EXIT.opError, 'already sent: only the receiver can stop it now');
    throw fail(SECRET_EXIT.opError, `secret_cancel refused (${err.code})`);
  }
  print(`${cmd === 'cancel' ? 'Cancelled' : 'Declined'} request ${id}.\n`);
  return SECRET_EXIT.ok;
}

const SUBCOMMANDS: Record<string, (args: string[], env: Env) => Promise<number>> = {
  request,
  send,
  pending,
  status,
  cancel: (a, e) => close('cancel', a, e),
  decline: (a, e) => close('decline', a, e),
};

export const MULTILINE_NOTE = 'Single-line values only in v1; multi-line (PEM, JSON keys) planned for v2 via --value-file and a textarea, files: sink only.';

export const secretHelp = (): string =>
  `usage:\n${Object.values(SECRET_USAGE).map((u) => `  ${u}\n`).join('')}\n${MULTILINE_NOTE}\n` +
  'Exit codes: 0 ok, 1 refused, 2 usage, 3 not authenticated, 4 cancelled or declined, 5 sink failed, 6 decrypt failed or names rejected (send: receiver or names mismatch), 7 installed but not confirmed, 8 channel lost or server unreachable, 9 expired. See docs/cli.md.\n';

const sendHelp = (): string =>
  `usage: ${SECRET_USAGE.send}\nValues: NAME='value' lines on stdin, or one hidden prompt per name on a terminal; never from the command line.\n${MULTILINE_NOTE}\n`;

/** The one handler of `brain secret …`: fixed texts only. CliErrors of the profile code are CLI-authored texts too. */
export async function runSecret(args: string[], env: Env): Promise<number> {
  try {
    harden(env);
    const [sub, ...rest] = args;
    if (sub === 'help' || sub === '--help' || sub === '-h') {
      if (rest.length > 0) throw usage('help takes no arguments');
      print(secretHelp());
      return SECRET_EXIT.ok;
    }
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h') && sub !== undefined && Object.hasOwn(SECRET_USAGE, sub)) {
      print(sub === 'send' ? sendHelp() : `usage: ${SECRET_USAGE[sub]}\n`);
      return SECRET_EXIT.ok;
    }
    const run = sub !== undefined && Object.hasOwn(SUBCOMMANDS, sub) ? SUBCOMMANDS[sub] : undefined;
    if (!run) throw usage(`unknown or missing subcommand\n${secretHelp()}`);
    return await run(rest, env);
  } catch (err) {
    if (err instanceof SecretError) {
      printErr(`brain secret: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof CliError && (err.exitCode === EXIT.usage || err.exitCode === EXIT.auth)) {
      printErr(`brain secret: ${err.message}\n`);
      return err.exitCode;
    }
    printErr('brain secret: unexpected internal error\n');
    return SECRET_EXIT.opError;
  }
}
