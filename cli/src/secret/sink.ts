// Sinks of `brain secret request` (design §5): where received values are installed, create-only and atomically.
//   env:<path>   one private file, NAME='value' lines (envfile.ts), published by link(2), which never replaces.
//   files:<dir>  one directory with a file per name, published by one rename(2) of a staged sibling directory.
// Every path is checked at preflight (before the channel is opened) and again at publish: every component lstat'ed and
// no symlinks; each ancestor owned by root or the user and not group- or world-writable; the parent owned by the user;
// not inside a git work tree; not under a known synced folder; the destination must not exist. A sink never returns
// values, and its errors name the path, never a value.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EnvError, parseEnv, serializeEnv, decodeUtf8 } from './envfile.js';

export type SinkKind = 'env' | 'files';

export interface Sink {
  kind: SinkKind;
  /** Absolute, normalized. */
  path: string;
}

export class SinkError extends Error {}

type Env = Record<string, string | undefined>;

/** `env:<path>` or `files:<dir>`; a leading `~/` is the home directory. Null when the syntax is wrong. */
export function parseSink(raw: string, env: Env, cwd = process.cwd()): Sink | null {
  const m = /^(env|files):(.+)$/s.exec(raw);
  if (!m) return null;
  const kind = m[1] as SinkKind;
  let p = m[2]!;
  // eslint-disable-next-line no-control-regex -- a control character in a path is refused
  if (/[\u0000-\u001f\u007f]/.test(p)) return null;
  if (p === '~' || p.startsWith('~/')) p = path.join(env.HOME || os.homedir(), p.slice(1));
  const abs = path.resolve(cwd, p);
  if (abs === path.parse(abs).root) return null;
  return { kind, path: abs };
}

/** Folders that a sync client uploads (Dropbox, iCloud, Google Drive, OneDrive), matched as path components. */
const SYNCED = [/^dropbox$/i, /^onedrive/i, /^google ?drive$/i, /^my drive$/i, /^icloud ?drive$/i, /^mobile documents$/i, /^cloudstorage$/i];

const uid = (): number => {
  if (typeof process.getuid !== 'function') throw new SinkError('secret sinks need a POSIX system (Linux, macOS)');
  return process.getuid();
};

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new SinkError(`cannot inspect ${p}`);
  }
}

/** All path rules for a destination that does not exist yet. */
export function checkDestination(dest: string): void {
  const me = uid();
  const parent = path.dirname(dest);
  const parts = parent.split(path.sep).filter(Boolean);
  for (const part of [...parts, path.basename(dest)]) {
    if (SYNCED.some((re) => re.test(part))) throw new SinkError(`${dest} is under a synced folder (${part}); choose a local private directory`);
  }
  let cur = path.parse(parent).root;
  const chain = [cur, ...parts.map((part) => (cur = path.join(cur, part)))];
  for (const dir of chain) {
    const st = lstatOrNull(dir);
    if (!st) throw new SinkError(`${dir} does not exist; create the directory first (install -d -m 700 ${parent})`);
    if (st.isSymbolicLink()) throw new SinkError(`${dir} is a symlink; use the real path`);
    if (!st.isDirectory()) throw new SinkError(`${dir} is not a directory`);
    if (st.uid !== 0 && st.uid !== me) throw new SinkError(`${dir} belongs to another user`);
    if ((st.mode & 0o022) !== 0) throw new SinkError(`${dir} is writable by group or others`);
  }
  if (fs.lstatSync(parent).uid !== me) throw new SinkError(`${parent} is not owned by the current user`);
  for (let i = chain.length - 1; i >= 0; i--) {
    if (lstatOrNull(path.join(chain[i]!, '.git'))) throw new SinkError(`${dest} is inside a git work tree (${chain[i]}); choose a directory outside it`);
  }
  if (lstatOrNull(dest)) throw new SinkError(`${dest} already exists; secret sinks are create-only`);
}

const lockPath = (dest: string) => path.join(path.dirname(dest), `.${path.basename(dest)}.brain-lock`);
const stagePath = (dest: string) => path.join(path.dirname(dest), `.${path.basename(dest)}.brain-stage-${crypto.randomBytes(6).toString('hex')}`);

/** Before secret_open: the destination checks, and no install of the same destination in progress. */
export function preflight(sink: Sink): void {
  checkDestination(sink.path);
  if (lstatOrNull(lockPath(sink.path))) throw new SinkError(`${lockPath(sink.path)} exists: another install is running or crashed; remove it if not`);
}

const CREATE = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;

function writeNew(file: string, text: string): void {
  const fd = fs.openSync(file, CREATE, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Best effort: not every file system supports a directory fsync.
  }
}

/** link(2): fails if `dest` exists, so it never replaces; then the stage name is dropped. */
export function linkInto(stage: string, dest: string): void {
  try {
    fs.linkSync(stage, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new SinkError(`${dest} appeared meanwhile; nothing was overwritten`);
    throw new SinkError(`cannot publish ${dest}`);
  }
  fs.rmSync(stage, { force: true });
  fsyncDir(path.dirname(dest));
}

/** One rename(2) of the staged directory: refused onto a non-empty directory or a file. */
export function renameInto(stage: string, dest: string): void {
  try {
    fs.renameSync(stage, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') throw new SinkError(`${dest} appeared meanwhile; nothing was overwritten`);
    throw new SinkError(`cannot publish ${dest}`);
  }
  fsyncDir(path.dirname(dest));
}

function stageEnv(stage: string, entries: [string, string][]): void {
  const text = serializeEnv(entries);
  writeNew(stage, text);
  // The staged file itself must read back exactly through the same strict parser.
  const fd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let back: [string, string][];
  try {
    back = parseEnv(decodeUtf8(fs.readFileSync(fd)));
  } finally {
    fs.closeSync(fd);
  }
  if (back.length !== entries.length || back.some(([k, v], i) => k !== entries[i]![0] || v !== entries[i]![1])) throw new EnvError('the staged file does not read back');
}

function stageFiles(stage: string, entries: [string, string][]): void {
  fs.mkdirSync(stage, { mode: 0o700 });
  fs.chmodSync(stage, 0o700);
  for (const [name, value] of entries) writeNew(path.join(stage, name), value);
  fsyncDir(stage);
}

/**
 * Installs `entries` (name → value, in this order): a lock file (O_EXCL, 0600) in the parent, the whole bundle staged
 * next to the destination, then one no-replace publish. On any failure before the publish nothing is visible: the
 * stage is removed and a SinkError is thrown.
 */
export function install(sink: Sink, entries: [string, string][]): void {
  const dest = sink.path;
  // The path was checked at preflight; it is checked again right before the publish, after staging.
  const lock = lockPath(dest);
  let lockFd: number;
  try {
    lockFd = fs.openSync(lock, CREATE, 0o600);
  } catch {
    throw new SinkError(`${lock} exists or cannot be created: another install is running or crashed; remove it if not`);
  }
  const stage = stagePath(dest);
  try {
    if (sink.kind === 'env') {
      stageEnv(stage, entries);
      // Re-checked at publish: the destination (and its path) as at preflight.
      checkDestination(dest);
      linkInto(stage, dest);
    } else {
      stageFiles(stage, entries);
      checkDestination(dest);
      renameInto(stage, dest);
    }
  } catch (err) {
    fs.rmSync(stage, { recursive: true, force: true });
    if (err instanceof SinkError) throw err;
    if (err instanceof EnvError) throw new SinkError(`cannot write ${dest}: ${err.message}`);
    throw new SinkError(`cannot write ${dest}`);
  } finally {
    fs.closeSync(lockFd);
    fs.rmSync(lock, { force: true });
  }
}
