// Generic commands over the caller's discovery: `brain ops`, `brain <op> [--field value …]`, `brain call <op> --input`.
// Built-in commands win over op names (commands.ts dispatches here only for names it does not own).
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { CliError, EXIT, usageError } from '../exit.js';
import { callOp, getOpenApi, type OpAnswer } from '../http.js';
import { print } from '../output.js';
import { resolveSession } from '../profile.js';
import { fieldsOf, parseOpArgs } from './args.js';
import { OP_NAME_RE, opsOf, projection, refusal, refusalByName, sensitiveKey, sensitiveNames, sensitiveRefusal, type OpInfo } from './discovery.js';

type Env = Record<string, string | undefined>;

/** handoff_wait parks up to 50 s on the server. */
const CALL_TIMEOUT_MS = 70_000;

export const NOT_FOUND = 'not_found: no such operation for this token (brain ops lists yours).';

export const OPS_USAGE = 'brain ops [--all] [--json] [--profile <name>]';
export const CALL_USAGE = 'brain call <op> --input <file.json|-> [--json] [--profile <name>]';
export const OP_USAGE = 'brain <op> [--<field> <value> | --no-<field> | --<field>-json <JSON>] ... [--json] [--profile <name>]';

function fail(message: string): never {
  throw usageError(message);
}

export async function opsCommand(args: string[], env: Env): Promise<number> {
  let v: { all?: boolean; json?: boolean; profile?: string };
  try {
    v = parseArgs({ args, options: { all: { type: 'boolean' }, json: { type: 'boolean' }, profile: { type: 'string' } }, strict: true, allowPositionals: false }).values;
  } catch {
    fail(`invalid arguments; usage: ${OPS_USAGE}`);
  }
  const doc = await getOpenApi(resolveSession(env, v.profile));
  const ops = projection(doc, v.all === true);
  if (v.json) {
    const list = ops.map((o) => ({ name: o.name, summary: o.summary, adapters: o.adapters, rest_only: !o.adapters.includes('mcp'), callable: refusal(o) === null }));
    print(`${JSON.stringify(list, null, 2)}\n`);
    return EXIT.ok;
  }
  const width = Math.max(0, ...ops.map((o) => o.name.length));
  const lines = ops.map((o) => {
    const labels = [o.adapters.includes('mcp') ? '' : '[rest] ', refusal(o) === null ? '' : '[not callable here] '].join('');
    return `${o.name.padEnd(width)}  ${labels}${o.summary}\n`;
  });
  print(lines.join(''));
  return EXIT.ok;
}

/** Discovery lookup and every refusal that does not need the input. */
async function resolveOp(name: string, env: Env, profile: string | undefined) {
  const byName = refusalByName(name);
  if (byName) fail(byName);
  const session = resolveSession(env, profile);
  const op = opsOf(await getOpenApi(session)).find((o) => o.name === name);
  // As over MCP: an operation outside the caller's set does not exist for it. Nothing is sent.
  if (!op) throw new CliError(EXIT.opError, NOT_FOUND);
  const refused = refusal(op);
  if (refused) fail(refused);
  return { session, op };
}

async function send(session: Parameters<typeof callOp>[0], op: OpInfo, input: unknown, json: boolean): Promise<number> {
  const field = sensitiveKey(input, sensitiveNames(op.input));
  if (field) fail(sensitiveRefusal(field));
  const answer = await callOp(session, op.name, input, { render: !json, timeoutMs: CALL_TIMEOUT_MS });
  print(json ? `${JSON.stringify(answer.envelope, null, 2)}\n` : renderedText(answer));
  return EXIT.ok;
}

/** The MCP text blocks of a rendered answer, a blank line between them. */
export function renderedText(answer: OpAnswer): string {
  const content = answer.envelope.content;
  const text = Array.isArray(content)
    ? content.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('\n\n')
    : JSON.stringify(answer.result ?? null, null, 2);
  return text.endsWith('\n') ? text : `${text}\n`;
}

function opHelp(op: OpInfo): string {
  const names = sensitiveNames(op.input);
  const flags = fieldsOf(op.input).map((f) => {
    const flag = f.kind === 'json' ? `--${f.name}-json <JSON>` : f.kind === 'boolean' ? `--${f.name} | --no-${f.name}` : `--${f.name} <${f.kind}>`;
    const notes = [f.required ? 'required' : '', names.has(f.name.toLowerCase()) ? 'sensitive: not settable from brain' : ''].filter(Boolean).join(', ');
    return `  ${flag}${notes ? `  (${notes})` : ''}${f.description ? `\n      ${f.description}` : ''}\n`;
  });
  return `${op.name}: ${op.summary}\n\n${op.description}\n\nusage: brain ${op.name} [flags] [--json] [--profile <name>]\n${flags.join('')}`;
}

export async function runOp(name: string, args: string[], env: Env): Promise<number> {
  // --profile is needed before the flags can be parsed (they come from that profile's discovery).
  let profile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--profile') profile = args[i + 1];
    else if (a.startsWith('--profile=')) profile = a.slice('--profile='.length);
  }
  const { session, op } = await resolveOp(name, env, profile);
  const parsed = parseOpArgs(args, op.input, OP_USAGE.replace('<op>', op.name));
  if (parsed.help) {
    print(opHelp(op));
    return EXIT.ok;
  }
  return send(session, op, parsed.input, parsed.json);
}

export async function callCommand(args: string[], env: Env): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined || !OP_NAME_RE.test(name)) fail(`usage: ${CALL_USAGE}`);
  let v: { input?: string; json?: boolean; profile?: string };
  try {
    v = parseArgs({ args: rest, options: { input: { type: 'string' }, json: { type: 'boolean' }, profile: { type: 'string' } }, strict: true, allowPositionals: false }).values;
  } catch {
    fail(`invalid arguments; usage: ${CALL_USAGE}`);
  }
  if (v.input === undefined) fail(`--input is required; usage: ${CALL_USAGE}`);
  const byName = refusalByName(name);
  if (byName) fail(byName);
  let text: string;
  try {
    text = fs.readFileSync(v.input === '-' ? 0 : v.input, 'utf8');
  } catch {
    fail('--input: cannot read the file');
  }
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    // JSON.parse messages quote their input: never shown.
    fail('--input: not valid JSON');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('--input: expected a JSON object');
  const { session, op } = await resolveOp(name, env, v.profile);
  return send(session, op, input, v.json === true);
}
