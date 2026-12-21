// `brain secret` end to end: the real bundle as receiver (alphabot) and sender (betabot) against the real app.
// Design §3.1, §3.4, §5, §7, §8: drops into env: and files:, canaries, sender checks before any value is read,
// cancel/decline, sink refusals, lost answers, a server restart. The slow, deadline-bound cases are in
// secret-deadline.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { aadBytes, infoBytes, fromB64url, suite, toB64url } from '../../cli/src/secret/seal.js';
import { ensureCliBundle, runCli, startCli, type CliRun } from '../helpers/cli-bundle.js';
import {
  ackOutcomes,
  CHANNEL,
  envFile,
  expectNameOnlyInAudit,
  expectNowhere,
  NAME,
  request,
  sealedOf,
  secretWorld,
  sendArgs,
  sends,
  startProxy,
  VALUE,
  type Proxy,
  type SecretWorld,
} from '../helpers/secret-cli.js';

let sw: SecretWorld;
const proxies: Proxy[] = [];
const runs: CliRun[] = [];
const rec = async (p: Promise<CliRun>): Promise<CliRun> => {
  const r = await p;
  runs.push(r);
  return r;
};

beforeAll(() => {
  ensureCliBundle();
});
afterEach(async () => {
  // Whatever the test did: the value canary and the ciphertexts are nowhere; the name canary is in no stderr and in
  // stdout only as the receiver's result line or the listing of `status`/`pending` (which show names by purpose).
  if (sw) expectNowhere(sw.h, runs, [VALUE, ...proxies.flatMap(sealedOf)]);
  for (const r of runs) {
    expect(r.stderr.includes(NAME)).toBe(false);
    if (r.stdout.includes(NAME)) expect(r.stdout).toMatch(new RegExp(`^(${NAME}, DUMMY_SECOND → .* from betabot\\n|request  |\\S{22}  you )`));
  }
  runs.length = 0;
  for (const p of proxies.splice(0)) await p.close();
  await sw?.close();
});

const NAMES = [NAME, 'DUMMY_SECOND'];
const FILE = envFile([
  ['DUMMY_SECOND', 'dummy-value-0002'],
  [NAME, VALUE],
]);

async function setup(): Promise<{ recvEnv: Record<string, string>; sendEnv: Record<string, string>; dir: string; proxy: Proxy }> {
  sw = await secretWorld();
  const proxy = await startProxy(sw.h.url);
  proxies.push(proxy);
  return { recvEnv: sw.env('alphabot', proxy.url), sendEnv: sw.env('betabot', proxy.url), dir: sw.sinkDir(), proxy };
}

describe('brain secret: a full drop', () => {
  it('into env: one 0600 file, the exact result line; canaries: name only in the audit and the result line', async () => {
    const { recvEnv, sendEnv, dir } = await setup();
    const dest = path.join(dir, 'dummy.env');
    const recv = startCli(request(NAMES, `env:${dest}`), { env: recvEnv });
    const [, id] = await recv.waitStderr(CHANNEL);
    expect(recv.stderr()).toContain(`${sw.h.config.origin}/secrets/${id}`);
    expect(recv.stderr()).toContain(`brain secret send ${id} --to alphabot --name … < file.env`);
    expect(fs.existsSync(dest)).toBe(false);

    const status = await rec(runCli(['secret', 'status', id!], { env: sendEnv }));
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toContain('receiver  alphabot (');
    expect(status.stdout).toContain('internal');
    const pending = await rec(runCli(['secret', 'pending'], { env: sendEnv }));
    expect(pending.stdout).toContain(`${id}  you send  to alphabot  open`);

    const sent = await rec(runCli(sendArgs(id!, ['DUMMY_SECOND', NAME]), { env: sendEnv, input: FILE }));
    expect(sent.code, sent.stderr).toBe(0);
    expect(sent.stdout).toBe(`Sent 2 secret(s) to alphabot (request ${id}).\n`);
    const r = await rec(recv.done);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${NAME}, DUMMY_SECOND → ${dest} (new, 0600) from betabot\n`);
    expect(fs.readFileSync(dest, 'utf8')).toBe(`${NAME}='${VALUE}'\nDUMMY_SECOND='dummy-value-0002'\n`);
    expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['dummy.env']);
    expect(ackOutcomes(sw.h)).toEqual(['installed']);

    expectNameOnlyInAudit(sw.h);
    // The name canary in output: only the receiver's result line (status/pending list names by purpose; not checked).
    expect(r.stderr.includes(NAME)).toBe(false);
    expect(sent.stdout.includes(NAME) || sent.stderr.includes(NAME)).toBe(false);
    // Audit of the CLI calls: route cli.
    const details = (sw.h.core.db.prepare("SELECT detail FROM audit WHERE op LIKE 'secret_%' AND outcome = 'ok'").all() as { detail: string }[]).map((x) => JSON.parse(x.detail) as { route?: string });
    expect(details.length).toBe(4);
    expect(details.every((d) => d.route === 'cli')).toBe(true);
  });

  it('into files: a 0700 directory with one 0600 file per name', async () => {
    const { recvEnv, sendEnv, dir } = await setup();
    const dest = path.join(dir, 'bundle');
    const recv = startCli(request(NAMES, `files:${dest}`), { env: recvEnv });
    const [, id] = await recv.waitStderr(CHANNEL);
    const sent = await rec(runCli(sendArgs(id!, NAMES), { env: sendEnv, input: FILE }));
    expect(sent.code, sent.stderr).toBe(0);
    const r = await rec(recv.done);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${NAME}, DUMMY_SECOND → ${dest}/ (new, 0700, files 0600) from betabot\n`);
    expect(fs.statSync(dest).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(dest).sort()).toEqual(['DUMMY_SECOND', NAME].sort());
    expect(fs.readFileSync(path.join(dest, NAME), 'utf8')).toBe(VALUE);
    expect(fs.readFileSync(path.join(dest, 'DUMMY_SECOND'), 'utf8')).toBe('dummy-value-0002');
    for (const f of fs.readdirSync(dest)) expect(fs.statSync(path.join(dest, f)).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['bundle']);
    expect(ackOutcomes(sw.h)).toEqual(['installed']);
  });
});

describe('brain secret help', () => {
  it('lists the commands and the v1 single-line note; send --help too', async () => {
    const note = 'Single-line values only in v1; multi-line (PEM, JSON keys) planned for v2 via --value-file and a textarea, files: sink only.\n';
    sw = await secretWorld();
    const env = sw.env('betabot');
    const help = await rec(runCli(['secret', 'help'], { env }));
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('brain secret request --from <principal>');
    expect(help.stdout).toContain(note);
    const send = await rec(runCli(['secret', 'send', '--help'], { env }));
    expect([send.code, send.stdout.startsWith('usage: brain secret send <channel> --to <receiver>'), send.stdout.endsWith(note)]).toEqual([0, true, true]);
    const none = await rec(runCli(['secret'], { env }));
    expect(none.code).toBe(2);
  });
});

describe('brain secret request: refused before any network call', () => {
  it('bad names, a bad sink, an unsafe destination: exit 2/5 and no request is opened', async () => {
    const { recvEnv, dir } = await setup();
    const bad = await rec(runCli(request(['lower_name'], `env:${path.join(dir, 'a.env')}`), { env: recvEnv }));
    expect(bad.code).toBe(2);
    expect(bad.stderr).toBe('brain secret: --name #1 must match ^[A-Z_][A-Z0-9_]{0,63}$\n');
    const reserved = await rec(runCli(request(['DUMMY_OK', 'LD_PRELOAD'], `env:${path.join(dir, 'a.env')}`), { env: recvEnv }));
    expect([reserved.code, reserved.stderr]).toEqual([2, 'brain secret: --name #2 is a reserved environment name\n']);
    const sink = await rec(runCli(request(['DUMMY_OK'], `stdout:`), { env: recvEnv }));
    expect(sink.code).toBe(2);
    const tmp = await rec(runCli(request(['DUMMY_OK'], 'env:/tmp/dummy.env'), { env: recvEnv }));
    expect(tmp.code).toBe(5);
    expect(tmp.stderr).toContain('writable by group or others');
    const git = await rec(runCli(request(['DUMMY_OK'], `env:${path.resolve('dummy-in-git.env')}`), { env: recvEnv }));
    expect(git.code).toBe(5);
    expect(git.stderr).toContain('inside a git work tree');
    fs.writeFileSync(path.join(dir, 'exists.env'), 'theirs');
    const exists = await rec(runCli(request(['DUMMY_OK'], `env:${path.join(dir, 'exists.env')}`), { env: recvEnv }));
    expect(exists.code).toBe(5);
    expect(fs.readFileSync(path.join(dir, 'exists.env'), 'utf8')).toBe('theirs');
    expect(sw.h.core.secrets.channels.size).toBe(0);
    expect(sw.h.core.db.prepare("SELECT count(*) AS n FROM audit WHERE op LIKE 'secret_%'").get()).toEqual({ n: 0 });
  });

  it('an unknown sender: exit 2, the same text as one outside the pair rule', async () => {
    const { recvEnv, dir } = await setup();
    const unknown = await rec(runCli(['secret', 'request', '--from', 'no-such-agent', '--name', NAME, '--into', `env:${path.join(dir, 'a.env')}`], { env: recvEnv }));
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toBe('brain secret: the server refused the request: no such sender you can exchange secrets with, or a name it does not allow\n');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refuses to run under the inspector or with report/heap flags', async () => {
    const { recvEnv, dir } = await setup();
    // Flags that write nothing by themselves (--cpu-prof would write a profile of the refusal into the cwd).
    for (const flag of ['--heapsnapshot-near-heap-limit=1', '--report-on-signal', '--heapsnapshot-signal=SIGUSR2']) {
      const r = await rec(runCli(request([NAME], `env:${path.join(dir, 'a.env')}`), { env: { ...recvEnv, NODE_OPTIONS: flag } }));
      expect([flag, r.code]).toEqual([flag, 2]);
      expect(r.stderr).toContain('refusing to run with a debugger, profiler or report flag');
    }
    expect(sw.h.core.secrets.channels.size).toBe(0);
  });
});

describe('brain secret send: the channel is checked before any value is read', () => {
  async function opened(): Promise<{ id: string; sendEnv: Record<string, string>; recv: ReturnType<typeof startCli>; dir: string }> {
    const { recvEnv, sendEnv, dir } = await setup();
    const recv = startCli(request(NAMES, `env:${path.join(dir, 'x.env')}`), { env: recvEnv });
    const [, id] = await recv.waitStderr(CHANNEL);
    return { id: id!, sendEnv, recv, dir };
  }

  it('mismatched --to, mismatched or missing --name, the receiver as sender: exit 6, stdin never read, nothing sent', async () => {
    const { id, sendEnv, recv, dir } = await opened();
    const cases: [string[], Record<string, string>, string][] = [
      [sendArgs(id, NAMES, 'alice-helper'), sendEnv, 'the receiver of this request is not alice-helper; nothing was read or sent'],
      [sendArgs(id, [NAME, 'DUMMY_OTHER']), sendEnv, 'the requested names are not exactly the --name list; nothing was read or sent'],
      [sendArgs(id, [NAME]), sendEnv, 'the requested names are not exactly the --name list; nothing was read or sent'],
      [sendArgs(id, [...NAMES, 'DUMMY_THIRD']), sendEnv, 'the requested names are not exactly the --name list; nothing was read or sent'],
      [sendArgs(id, NAMES), sw.env('alphabot'), 'you are not the sender of this request; nothing was read or sent'],
    ];
    for (const [args, env, msg] of cases) {
      // stdin is a pipe that is never written to or closed: a sender that read it before the check would hang here.
      const p = startCli(args, { env, input: null, timeoutMs: 20_000 });
      const r = await rec(p.done);
      p.endInput(FILE);
      expect([args.join(' '), r.code, r.stderr]).toEqual([args.join(' '), 6, `brain secret: ${msg}\n`]);
    }
    expect(sends(sw.h)).toBe(0);
    expect((await sw.w.client('betabot').call<{ state: string }>('secret_get', { channel_id: id })).state).toBe('open');
    recv.kill();
    await recv.done;
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('an extra, a missing or a duplicate line, or a non-strict file: refused, nothing sent, no value in the output', async () => {
    const { id, sendEnv, recv } = await opened();
    const cases: [string, number, string][] = [
      [FILE + `DUMMY_EXTRA='${VALUE}'\n`, 6, 'stdin line 3: a name that was not requested; nothing was sent'],
      [envFile([[NAME, VALUE]]), 6, 'stdin has no line for --name #2; nothing was sent'],
      [FILE + `${NAME}='${VALUE}'\n`, 2, 'stdin: line 3: the name is given twice; nothing was sent'],
      [`${NAME}="${VALUE}"\nDUMMY_SECOND='x'\n`, 2, "stdin: line 1: not a NAME='value' line; nothing was sent"],
      [`${NAME}='${VALUE}'\r\nDUMMY_SECOND='x'\r\n`, 2, "stdin: line 1: not a NAME='value' line; nothing was sent"],
      [`export ${NAME}='${VALUE}'\n`, 2, "stdin: line 1: not a NAME='value' line; nothing was sent"],
    ];
    for (const [input, code, msg] of cases) {
      const r = await rec(runCli(sendArgs(id, NAMES), { env: sendEnv, input }));
      expect([r.code, r.stderr]).toEqual([code, `brain secret: ${msg}\n`]);
    }
    expect(sends(sw.h)).toBe(0);
    recv.kill();
    await recv.done;
  });

  it('a wrong, malformed or closed channel id: exit 8 / 2', async () => {
    const { id, sendEnv, recv } = await opened();
    const wrong = await rec(runCli(sendArgs('A'.repeat(22), NAMES), { env: sendEnv, input: FILE }));
    expect([wrong.code, wrong.stderr]).toEqual([8, 'brain secret: no such secret request for you: wrong id, expired, closed or not yours\n']);
    const malformed = await rec(runCli(sendArgs('short', NAMES), { env: sendEnv, input: FILE }));
    expect(malformed.code).toBe(2);
    // Stop the receiver from acking: the channel stays delivered, so a second send meets a non-open state.
    const first = await rec(runCli(sendArgs(id, NAMES), { env: sendEnv, input: FILE }));
    expect(first.code, first.stderr).toBe(0);
    const r = await rec(recv.done);
    expect(r.code).toBe(0);
    const again = await rec(runCli(sendArgs(id, NAMES), { env: sendEnv, input: FILE }));
    expect(again.code).toBe(8);
  });
});

describe('brain secret: closing', () => {
  it('the sender declines: the receiver exits 4, nothing written', async () => {
    const { recvEnv, sendEnv, dir } = await setup();
    const recv = startCli(request(NAMES, `env:${path.join(dir, 'x.env')}`), { env: recvEnv });
    const [, id] = await recv.waitStderr(CHANNEL);
    const wrong = await rec(runCli(['secret', 'cancel', id!], { env: sendEnv }));
    expect([wrong.code, wrong.stderr]).toEqual([2, 'brain secret: you are the sender of this request: use brain secret decline\n']);
    const d = await rec(runCli(['secret', 'decline', id!], { env: sendEnv }));
    expect([d.code, d.stdout]).toEqual([0, `Declined request ${id}.\n`]);
    const r = await rec(recv.done);
    expect([r.code, r.stderr.endsWith('brain secret: the sender declined; nothing was written\n')]).toEqual([4, true]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('the receiver cancels (same token, another process): the waiting receiver exits 4', async () => {
    const { recvEnv, dir } = await setup();
    const recv = startCli(request(NAMES, `env:${path.join(dir, 'x.env')}`), { env: recvEnv });
    const [, id] = await recv.waitStderr(CHANNEL);
    const c = await rec(runCli(['secret', 'cancel', id!], { env: recvEnv }));
    expect([c.code, c.stdout]).toEqual([0, `Cancelled request ${id}.\n`]);
    const r = await rec(recv.done);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain('the request was cancelled; nothing was written');
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('brain secret request: install failures and the receiver checks', () => {
  it('the destination is created meanwhile: exit 5, nothing overwritten, ack sink_failed', async () => {
    const { recvEnv, sendEnv, dir } = await setup();
    const dest = path.join(dir, 'late.env');
    const recv = startCli(request(NAMES, `env:${dest}`), { env: recvEnv });
    const [, id] = await recv.waitStderr(CHANNEL);
    fs.writeFileSync(dest, 'theirs');
    const sent = await rec(runCli(sendArgs(id!, NAMES), { env: sendEnv, input: FILE }));
    expect(sent.code).toBe(0);
    const r = await rec(recv.done);
    expect(r.code).toBe(5);
    expect(r.stderr).toContain(`${dest} already exists; secret sinks are create-only; nothing was written`);
    expect(fs.readFileSync(dest, 'utf8')).toBe('theirs');
    expect(fs.readdirSync(dir)).toEqual(['late.env']);
    expect(ackOutcomes(sw.h)).toEqual(['sink_failed']);
  });

  it('the parent changes during the wait (a symlink elsewhere, a .git above, group-writable): exit 5, ack sink_failed, no write in any directory', async () => {
    const { recvEnv, sendEnv, dir } = await setup();
    // A directory's listing and mtime (ns): a stage or lock file created and removed again still changes the mtime.
    const snap = (d: string) => ({ entries: fs.readdirSync(d).sort(), mtime: fs.statSync(d, { bigint: true }).mtimeNs });
    const cases: [string, (parent: string) => string[], string][] = [
      [
        'symlink',
        (parent) => {
          // The checked parent moves away; its name now points to another private directory.
          fs.renameSync(parent, `${parent}-old`);
          fs.mkdirSync(`${parent}-other`, { mode: 0o700 });
          fs.symlinkSync(`${parent}-other`, parent);
          return [`${parent}-old`, `${parent}-other`];
        },
        'is a symlink; use the real path',
      ],
      [
        'git',
        (parent) => {
          fs.mkdirSync(path.join(path.dirname(parent), '.git'));
          return [parent];
        },
        'inside a git work tree',
      ],
      [
        'group-writable',
        (parent) => {
          fs.chmodSync(parent, 0o770);
          return [parent];
        },
        'is writable by group or others',
      ],
    ];
    const outcomes: string[] = [];
    for (const [label, change, msg] of cases) {
      const top = path.join(dir, label);
      fs.mkdirSync(path.join(top, 'parent'), { recursive: true, mode: 0o700 });
      const parent = path.join(top, 'parent');
      const dest = path.join(parent, 'x.env');
      const recv = startCli(request(NAMES, `env:${dest}`), { env: recvEnv });
      const [, id] = await recv.waitStderr(CHANNEL);
      const watched = change(parent);
      const before = watched.map(snap);
      const sent = await rec(runCli(sendArgs(id!, NAMES), { env: sendEnv, input: FILE }));
      expect(sent.code, sent.stderr).toBe(0);
      const r = await rec(recv.done);
      expect([label, r.code]).toEqual([label, 5]);
      expect(r.stderr).toContain(msg);
      expect(r.stderr).toContain('nothing was written');
      expect(r.stdout).toBe('');
      expect([label, watched.map(snap)]).toEqual([label, before]);
      outcomes.push('sink_failed');
    }
    expect(ackOutcomes(sw.h)).toEqual(outcomes);
  });

  /** A sender that seals by hand (as a broken or hostile client could), through REST. */
  async function rawSend(id: string, plaintext: string, opts: { names?: string[]; aadNames?: string[]; garbage?: boolean } = {}): Promise<void> {
    const betabot = sw.w.client('betabot');
    const view = await betabot.call<{ pubkey: string; names: string[] }>('secret_get', { channel_id: id });
    const pk = await suite.kem.deserializePublicKey(fromB64url(view.pubkey)!.buffer);
    const { enc, ct } = await suite.seal({ recipientPublicKey: pk, info: infoBytes(id) }, new Uint8Array(Buffer.from(plaintext)), aadBytes(id, 'alphabot', opts.aadNames ?? view.names));
    const ctText = opts.garbage ? toB64url(Buffer.concat([Buffer.from('zz'), Buffer.from(ct)])) : toB64url(ct);
    await betabot.call('secret_send', { channel_id: id, receiver: 'alphabot', names: opts.names ?? view.names, enc: toB64url(enc), ct: ctText });
    sealedSent.push(ctText, toB64url(enc));
  }
  const sealedSent: string[] = [];

  it('decrypt failure, wrong plaintext names, an env-unsafe value: exits 6/6/5, nothing written, matching acks', async () => {
    const { recvEnv, dir } = await setup();
    const cases: [string, Parameters<typeof rawSend>[2], number, string, string][] = [
      [JSON.stringify({ [NAME]: VALUE, DUMMY_SECOND: 'x' }), { garbage: true }, 6, 'the secrets could not be decrypted', 'decrypt_failed'],
      [JSON.stringify({ [NAME]: VALUE, DUMMY_SECOND: 'x' }), { aadNames: [NAME] }, 6, 'the secrets could not be decrypted', 'decrypt_failed'],
      [JSON.stringify({ [NAME]: VALUE, DUMMY_OTHER: 'x' }), {}, 6, 'the decrypted secrets are not exactly the requested names', 'names_rejected'],
      [JSON.stringify({ [NAME]: VALUE }), {}, 6, 'the decrypted secrets are not exactly the requested names', 'names_rejected'],
      [JSON.stringify({ [NAME]: `${VALUE}\nline2`, DUMMY_SECOND: 'x' }), {}, 5, 'the value for --name #1 has a line break or a control character, so it cannot go into an env file', 'sink_failed'],
      [JSON.stringify({ [NAME]: `${VALUE}'`, DUMMY_SECOND: 'x' }), {}, 5, "the value for --name #1 has a single quote (')", 'sink_failed'],
    ];
    const outcomes: string[] = [];
    for (const [plain, opts, code, msg, outcome] of cases) {
      const recv = startCli(request(NAMES, `env:${path.join(dir, 'x.env')}`), { env: recvEnv });
      const [, id] = await recv.waitStderr(CHANNEL);
      await rawSend(id!, plain, opts);
      const r = await rec(recv.done);
      expect([msg, r.code]).toEqual([msg, code]);
      expect(r.stderr).toContain(msg);
      expect(r.stdout).toBe('');
      expect(fs.readdirSync(dir)).toEqual([]);
      outcomes.push(outcome);
    }
    expect(ackOutcomes(sw.h)).toEqual(outcomes);
    expectNowhere(sw.h, runs, sealedSent.splice(0));
  });
});

describe('brain secret: lost answers, two waits, a restart (§3.4)', () => {
  it('the answers of secret_send, secret_wait and secret_ack lost once each: retried, exit 0, one install', async () => {
    sw = await secretWorld();
    const sendProxy = await startProxy(sw.h.url, (op, _b, n) => (op === 'secret_send' && n === 0 ? 'drop-response' : 'pass'));
    let lostDelivery = false;
    const recvProxy = await startProxy(sw.h.url, (op, _b, n) => {
      // Delivered answers come late (so the sender's retry meets the channel before the ack), and the first is lost.
      if (op === 'secret_wait') return { delayMs: 2000, dropResponseIf: (text) => text.includes('"delivered"') && !lostDelivery && (lostDelivery = true) };
      if (op === 'secret_ack' && n === 0) return 'drop-response';
      return 'pass';
    });
    proxies.push(sendProxy, recvProxy);
    const dir = sw.sinkDir();
    const dest = path.join(dir, 'retry.env');
    const recv = startCli(request(NAMES, `env:${dest}`), { env: sw.env('alphabot', recvProxy.url) });
    const [, id] = await recv.waitStderr(CHANNEL);
    const sent = await rec(runCli(sendArgs(id!, NAMES), { env: sw.env('betabot', sendProxy.url), input: FILE }));
    expect(sent.code, sent.stderr).toBe(0);
    const sendBodies = sendProxy.bodies.filter((b) => b.op === 'secret_send').map((b) => b.body);
    expect(sendBodies.length).toBe(2);
    // The retry is the very same sealed payload.
    expect(sendBodies[1]).toBe(sendBodies[0]);
    const r = await rec(recv.done);
    expect(r.code, r.stderr).toBe(0);
    expect(lostDelivery).toBe(true);
    expect(fs.readFileSync(dest, 'utf8')).toContain(`${NAME}='${VALUE}'`);
    expect(recvProxy.bodies.filter((b) => b.op === 'secret_ack').length).toBe(2);
    expect(ackOutcomes(sw.h)).toEqual(['installed']);
    expect(sends(sw.h)).toBe(1);
  });

  it('another wait with the same token supersedes the CLI: exit 8, nothing written', async () => {
    const { recvEnv, dir } = await setup();
    const recv = startCli(request(NAMES, `env:${path.join(dir, 'x.env')}`), { env: recvEnv });
    const [, id] = await recv.waitStderr(CHANNEL);
    await new Promise((r) => setTimeout(r, 500));
    const other = sw.w.client('alphabot').call('secret_wait', { channel_id: id, wait_seconds: 1 });
    const r = await rec(recv.done);
    await other;
    expect(r.code).toBe(8);
    expect(r.stderr).toContain('another wait with this token took over');
  });

  it('Brain restarts mid-wait (channels gone): exit 8, nothing written', async () => {
    const { recvEnv, dir } = await setup();
    const recv = startCli(request(NAMES, `env:${path.join(dir, 'x.env')}`), { env: recvEnv });
    await recv.waitStderr(CHANNEL);
    await new Promise((r) => setTimeout(r, 500));
    sw.h.core.secrets.closeAll();
    const r = await rec(recv.done);
    expect(r.code).toBe(8);
    expect(r.stderr).toContain('channel lost or server unreachable: the request is gone');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('a crash after install, before the ack: the file stays, and create-only blocks a second install', async () => {
    sw = await secretWorld();
    const proxy = await startProxy(sw.h.url, (op) => (op === 'secret_ack' ? 'hold' : 'pass'));
    proxies.push(proxy);
    const dir = sw.sinkDir();
    const dest = path.join(dir, 'crash.env');
    const recv = startCli(request(NAMES, `env:${dest}`), { env: sw.env('alphabot', proxy.url) });
    const [, id] = await recv.waitStderr(CHANNEL);
    expect((await rec(runCli(sendArgs(id!, NAMES), { env: sw.env('betabot'), input: FILE }))).code).toBe(0);
    for (let i = 0; i < 100 && !proxy.bodies.some((b) => b.op === 'secret_ack'); i++) await new Promise((r) => setTimeout(r, 100));
    recv.kill('SIGKILL');
    await rec(recv.done);
    expect(fs.readFileSync(dest, 'utf8')).toContain(`${NAME}='${VALUE}'`);
    expect(fs.readdirSync(dir)).toEqual(['crash.env']);
    const second = await rec(runCli(request(NAMES, `env:${dest}`), { env: sw.env('alphabot') }));
    expect(second.code).toBe(5);
    expect(second.stderr).toContain('already exists');
    expect(ackOutcomes(sw.h)).toEqual([]);
  });
});
