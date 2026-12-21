// Built-in commands, then generic operation calls (generic/); built-ins win over any operation name.
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { CliError, EXIT, usageError } from './exit.js';
import { CALL_USAGE, callCommand, OP_USAGE, OPS_USAGE, opsCommand, runOp } from './generic/commands.js';
import { OP_NAME_RE } from './generic/discovery.js';
import { checkHeaderNames, checkHeaderValue } from './headers.js';
import { callOp, type Target } from './http.js';
import { parseOrigin } from './origin.js';
import { print, registerSecret } from './output.js';
import { checkProfileName, checkToken, DEFAULT_PROFILE, removeProfile, resolveSession, saveProfile } from './profile.js';
import { readSecrets } from './prompt.js';
import { runSecret } from './secret/commands.js';
import { VERSION } from './version.js';

type Env = Record<string, string | undefined>;

export interface Command {
  usage: string;
  summary: string;
  run(args: string[], env: Env): Promise<number>;
}

/** parseArgs with fixed error texts: its own messages quote the offending argument, which may be a pasted token. */
function parse<O extends NonNullable<ParseArgsConfig['options']>>(name: string, args: string[], options: O) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
  } catch {
    throw usageError(`invalid arguments; usage: ${COMMANDS[name]!.usage}`);
  }
}

interface WhoamiResult {
  principal?: { name?: unknown; kind?: unknown; trust?: unknown };
  server_version?: unknown;
  contract_version?: unknown;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '?');

async function login(args: string[], env: Env): Promise<number> {
  const v = parse('login', args, {
    profile: { type: 'string' },
    url: { type: 'string' },
    header: { type: 'string', multiple: true },
  });
  const profile = v.profile ?? DEFAULT_PROFILE;
  checkProfileName(profile);
  if (v.url === undefined) throw usageError(`--url is required; usage: ${COMMANDS.login!.usage}`);
  const origin = parseOrigin(v.url, '--url');
  const names = v.header ?? [];
  checkHeaderNames(names, '--header');
  const values = await readSecrets(['Token', ...names]);
  const [token, ...headerValues] = values as [string, ...string[]];
  for (const s of values) registerSecret(s);
  checkToken(token, 'login');
  const headers: Record<string, string> = {};
  names.forEach((n, i) => {
    checkHeaderValue(n, headerValues[i]!, '--header');
    headers[n] = headerValues[i]!;
  });
  const target: Target = { origin, token, headers };
  const me = (await callOp(target, 'whoami', {})).result as WhoamiResult;
  const where = saveProfile(env, profile, target);
  print(`Logged in to ${origin} as ${str(me.principal?.name)} (profile ${profile}; token saved in ${where}).\n`);
  return EXIT.ok;
}

async function logout(args: string[], env: Env): Promise<number> {
  const v = parse('logout', args, { profile: { type: 'string' } });
  const profile = v.profile ?? DEFAULT_PROFILE;
  checkProfileName(profile);
  if (removeProfile(env, profile)) print(`Profile ${profile} removed from this machine (the token itself is still valid until revoked).\n`);
  else print(`No profile ${profile}; nothing to remove.\n`);
  return EXIT.ok;
}

async function whoami(args: string[], env: Env): Promise<number> {
  const v = parse('whoami', args, { profile: { type: 'string' }, json: { type: 'boolean' } });
  const session = resolveSession(env, v.profile);
  const answer = await callOp(session, 'whoami', {});
  if (v.json) {
    print(`${JSON.stringify(answer.envelope, null, 2)}\n`);
    return EXIT.ok;
  }
  const me = answer.result as WhoamiResult;
  const p = me.principal ?? {};
  print(
    `${str(p.name)} (${str(p.kind)}, ${str(p.trust)})\n` +
      `server: ${session.origin} (Brain ${str(me.server_version)}, contract ${str(me.contract_version)})\n` +
      `credentials: ${session.source}\n`,
  );
  return EXIT.ok;
}

export function helpText(): string {
  const lines = Object.values(COMMANDS).map((c) => `  ${c.usage}\n      ${c.summary}\n`);
  lines.push(`  ${OP_USAGE}\n      call an operation; brain <op> --help lists its flags\n`);
  return (
    `usage: brain <command> [options]   (brain ${VERSION})\n\n${lines.join('')}  brain --version\n\n` +
    'Environment: BRAIN_TOKEN (with BRAIN_URL and BRAIN_HEADERS) overrides profiles.\n' +
    'Exit codes: 0 ok, 1 operation error, 2 usage, 3 not authenticated or a redirect, 4 unreachable or try again later.\n'
  );
}

async function help(args: string[]): Promise<number> {
  if (args.length > 0) throw usageError('help takes no arguments');
  print(helpText());
  return EXIT.ok;
}

export const COMMANDS: Record<string, Command> = {
  login: {
    usage: 'brain login --url <origin> [--profile <name>] [--header <name> ...]',
    summary: 'save a profile; the token (then each header value, in order) is read from stdin or a hidden prompt',
    run: login,
  },
  logout: { usage: 'brain logout [--profile <name>]', summary: 'remove a saved profile from this machine', run: logout },
  whoami: { usage: 'brain whoami [--profile <name>] [--json]', summary: 'who the token belongs to', run: whoami },
  secret: {
    usage: 'brain secret request|send|pending|status|cancel|decline ...',
    summary: 'one-shot secret channels; own exit codes, see docs/cli.md (brain secret alone lists the subcommands)',
    run: runSecret,
  },
  help: { usage: 'brain help', summary: 'this text', run: help },
  ops: { usage: OPS_USAGE, summary: 'the operations of this token, as MCP lists them; --all adds REST-only ones ([rest])', run: opsCommand },
  call: { usage: CALL_USAGE, summary: 'call an operation with a JSON input from a file or stdin (-)', run: callCommand },
};

/** Names that are never operation calls, registered or not (built-ins of this or a later version). */
const BUILTIN_NAMES: ReadonlySet<string> = new Set(['login', 'logout', 'whoami', 'help', 'secret', 'file', 'ops', 'call']);

export async function main(argv: string[], env: Env): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === '--version' || cmd === '-V') {
    print(`brain ${VERSION}\n`);
    return EXIT.ok;
  }
  if (cmd === '--help' || cmd === '-h') return help([]);
  if (cmd === undefined) {
    process.stderr.write(helpText());
    return EXIT.usage;
  }
  const command = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : undefined;
  if (command) return command.run(rest, env);
  if (BUILTIN_NAMES.has(cmd) || !OP_NAME_RE.test(cmd)) throw new CliError(EXIT.usage, 'unknown command; see brain help');
  return runOp(cmd, rest, env);
}
