// The client CLI bundle (cli/dist/brain.mjs) for tests that spawn it: rebuilt when a source is newer,
// so `npm test` alone works. The build renames into place, so parallel builds never expose a partial file.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
export const CLI_BUNDLE = path.join(ROOT, 'cli/dist/brain.mjs');

function newestSource(): number {
  let newest = 0;
  const visit = (p: string) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) for (const e of fs.readdirSync(p)) visit(path.join(p, e));
    else newest = Math.max(newest, st.mtimeMs);
  };
  // The CLI also bundles the shared secret-name rule (src/core/secrets/names.ts and the scanner it uses).
  for (const p of ['cli/src', 'cli/build.mjs', 'cli/package.json', 'cli/package-lock.json', 'src/core/secrets', 'src/core/errors.ts']) visit(path.join(ROOT, p));
  return newest;
}

export function ensureCliBundle(): string {
  const built = fs.existsSync(CLI_BUNDLE) ? fs.statSync(CLI_BUNDLE).mtimeMs : 0;
  if (built <= newestSource()) {
    const r = spawnSync('npm', ['run', '--silent', 'build:cli'], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
    if (r.status !== 0) throw new Error(`npm run build:cli failed:\n${r.stdout}\n${r.stderr}`);
  }
  return CLI_BUNDLE;
}

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `node brain.mjs …` asynchronously (the test server lives in this process: spawnSync would block it). */
export function runCli(args: string[], opts: { env: Record<string, string>; input?: string }): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BUNDLE, ...args], { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(opts.input ?? '');
  });
}

export interface CliProcess {
  pid: number | undefined;
  stdout(): string;
  stderr(): string;
  /** Resolves with the first match of `re` in stderr; rejects after `ms` or when the process ends without it. */
  waitStderr(re: RegExp, ms?: number): Promise<RegExpMatchArray>;
  /** stdin stays open (never read, never ended) when `input` is null; end it with this. */
  endInput(text?: string): void;
  kill(signal?: NodeJS.Signals): void;
  done: Promise<CliRun>;
}

/** Starts `node brain.mjs …` in the background, for commands that wait (a receiver) or read stdin late (a sender). */
export function startCli(args: string[], opts: { env: Record<string, string>; input?: string | null; timeoutMs?: number }): CliProcess {
  const child = spawn(process.execPath, [CLI_BUNDLE, ...args], { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const listeners = new Set<() => void>();
  child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => {
    stderr += d;
    for (const l of listeners) l();
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 60_000);
  let ended = false;
  const done = new Promise<CliRun>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      ended = true;
      for (const l of listeners) l();
      resolve({ code, stdout, stderr });
    });
  });
  // A sender that exits without reading its stdin: writing to it later is not an error of the test.
  child.stdin.on('error', () => {});
  if (opts.input !== null) child.stdin.end(opts.input ?? '');
  return {
    pid: child.pid,
    stdout: () => stdout,
    stderr: () => stderr,
    waitStderr: (re, ms = 30_000) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => finish(new Error(`no ${re} in stderr within ${ms} ms: ${stderr}`)), ms);
        const check = () => {
          const m = stderr.match(re);
          if (m) finish(undefined, m);
          else if (ended) finish(new Error(`process ended without ${re} in stderr: ${stderr}`));
        };
        const finish = (err?: Error, m?: RegExpMatchArray) => {
          clearTimeout(t);
          listeners.delete(check);
          if (err) reject(err);
          else resolve(m!);
        };
        listeners.add(check);
        check();
      }),
    endInput: (text = '') => child.stdin.end(text),
    kill: (signal = 'SIGKILL') => child.kill(signal),
    done,
  };
}
