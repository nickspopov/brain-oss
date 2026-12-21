// Sinks of `brain secret request` (design §5): where received values are installed, create-only and atomically.
//   env:<path>   one private file, NAME='value' lines (envfile.ts), published by link(2), which never replaces.
//   files:<dir>  one directory with a file per name, published by one rename(2) of a staged sibling directory.
// Every path is checked at preflight (before the channel is opened), again at install before the lock or any stage is
// created, and a last time right before the publish: every component lstat'ed and no symlinks; each ancestor owned by
// root or the user and not group- or world-writable; the parent owned by the user; not inside a git work tree; not
// under a known synced folder; the destination must not exist. The checked parent is held open and its identity
// re-verified around every create (Node has no openat(2); see Pinned). A sink never returns values, and its errors name
// the path, never a value.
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

/** All path rules for a destination that does not exist yet; returns the parent's lstat. */
export function checkDestination(dest: string): fs.Stats {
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
  const parentStat = fs.lstatSync(parent);
  if (parentStat.uid !== me) throw new SinkError(`${parent} is not owned by the current user`);
  for (let i = chain.length - 1; i >= 0; i--) {
    if (lstatOrNull(path.join(chain[i]!, '.git'))) throw new SinkError(`${dest} is inside a git work tree (${chain[i]}); choose a directory outside it`);
  }
  if (lstatOrNull(dest)) throw new SinkError(`${dest} already exists; secret sinks are create-only`);
  return parentStat;
}

const lockPath = (dest: string) => path.join(path.dirname(dest), `.${path.basename(dest)}.brain-lock`);
const stagePath = (dest: string) => path.join(path.dirname(dest), `.${path.basename(dest)}.brain-stage-${crypto.randomBytes(6).toString('hex')}`);

/** Before secret_open: the destination checks, and no install of the same destination in progress. */
export function preflight(sink: Sink): void {
  checkDestination(sink.path);
  if (lstatOrNull(lockPath(sink.path))) throw new SinkError(`${lockPath(sink.path)} exists: another install is running or crashed; remove it if not`);
}

const CREATE = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
const DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

const sameFile = (a: fs.Stats, b: fs.Stats): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * A checked directory held open. While the fd is open its inode can't be reused, so a path that now leads to another
 * directory (moved away, replaced by a symlink) is detected by dev/ino. Node has no openat(2), so files are still
 * created through the path: each create is bracketed by verify(). Residual race: a swap between a verify() and the
 * create right after it (see docs/cli.md).
 */
class Pinned {
  private constructor(
    readonly dir: string,
    private readonly fd: number,
    private readonly id: fs.Stats,
  ) {}

  static open(dir: string, checked: fs.Stats): Pinned {
    let fd: number;
    try {
      fd = fs.openSync(dir, DIR);
    } catch {
      throw new SinkError(`${dir} changed during the install`);
    }
    const pin = new Pinned(dir, fd, fs.fstatSync(fd));
    if (!sameFile(pin.id, checked)) {
      pin.close();
      throw new SinkError(`${dir} changed during the install`);
    }
    return pin;
  }

  /** The path still leads to this directory, which is still the user's and not writable by group or others. */
  verify(): void {
    const now = fs.fstatSync(this.fd);
    const at = lstatOrNull(this.dir);
    if (!at || !sameFile(at, now) || now.uid !== uid() || (now.mode & 0o022) !== 0) throw new SinkError(`${this.dir} changed during the install`);
  }

  same(st: fs.Stats): boolean {
    return sameFile(st, this.id);
  }

  close(): void {
    fs.closeSync(this.fd);
  }
}

/** A new empty 0600 file, created between two verify()s of its directory. On failure, `left` gets what stays. */
function createIn(dir: Pinned, file: string, left: string[]): number {
  dir.verify();
  const fd = fs.openSync(file, CREATE, 0o600);
  try {
    dir.verify();
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    if (!removeOwn(file, fd)) left.push(file);
    fs.closeSync(fd);
    throw err;
  }
  return fd;
}

/** Unlinks `file` only while it is still the file open as `fd`; false when it could not be removed. */
function removeOwn(file: string, fd: number): boolean {
  try {
    if (!sameFile(fs.lstatSync(file), fs.fstatSync(fd))) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function writeAll(fd: number, text: string): void {
  fs.writeFileSync(fd, text);
  fs.fsyncSync(fd);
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

/** link(2): fails if `dest` exists, so it never replaces. The caller drops the stage name. */
export function linkInto(stage: string, dest: string): void {
  try {
    fs.linkSync(stage, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new SinkError(`${dest} appeared meanwhile; nothing was overwritten`);
    throw new SinkError(`cannot publish ${dest}`);
  }
}

/**
 * One rename(2) of the staged directory: refused onto a non-empty directory or a file. An empty directory created
 * after the last check is replaced (rename allows it); that loses nothing.
 */
export function renameInto(stage: string, dest: string): void {
  try {
    fs.renameSync(stage, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') throw new SinkError(`${dest} appeared meanwhile; nothing was overwritten`);
    throw new SinkError(`cannot publish ${dest}`);
  }
}

/** The staged env file, created empty and written only after the parent is verified; returns its open fd. */
function stageEnv(parent: Pinned, stage: string, entries: [string, string][], left: string[]): number {
  const text = serializeEnv(entries);
  const fd = createIn(parent, stage, left);
  try {
    writeAll(fd, text);
    // The staged file itself must read back exactly through the same strict parser.
    const rd = fs.openSync(stage, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let back: [string, string][];
    try {
      if (!sameFile(fs.fstatSync(rd), fs.fstatSync(fd))) throw new SinkError(`${parent.dir} changed during the install`);
      back = parseEnv(decodeUtf8(fs.readFileSync(rd)));
    } finally {
      fs.closeSync(rd);
    }
    if (back.length !== entries.length || back.some(([k, v], i) => k !== entries[i]![0] || v !== entries[i]![1])) throw new EnvError('the staged file does not read back');
  } catch (err) {
    if (!removeOwn(stage, fd)) left.push(stage);
    fs.closeSync(fd);
    throw err;
  }
  return fd;
}

/** Removes a staged directory only while the path still leads to it (a moved parent leaves it where nothing points). */
function dropStageDir(stage: string, dir: Pinned | null, left: string[]): void {
  try {
    if (!dir?.same(fs.lstatSync(stage))) throw new Error('moved');
    fs.rmSync(stage, { recursive: true });
  } catch {
    left.push(stage);
  }
}

/** The staged directory, pinned itself, then one file per name; returns the open pin. On failure, `left` gets what stays. */
function stageFiles(parent: Pinned, stage: string, entries: [string, string][], left: string[]): Pinned {
  parent.verify();
  fs.mkdirSync(stage, { mode: 0o700 });
  let dir: Pinned | null = null;
  try {
    parent.verify();
    dir = Pinned.open(stage, fs.lstatSync(stage));
    fs.chmodSync(stage, 0o700);
    for (const [name, value] of entries) {
      const fd = createIn(dir, path.join(stage, name), left);
      try {
        writeAll(fd, value);
      } finally {
        fs.closeSync(fd);
      }
    }
    fsyncDir(stage);
    return dir;
  } catch (err) {
    dropStageDir(stage, dir, left);
    dir?.close();
    throw err;
  }
}

/** A failure of install() before the publish. `left` names a stage or lock that could not be removed. */
export class InstallError extends SinkError {
  constructor(
    message: string,
    readonly left: string[],
  ) {
    super(message);
  }
}

/**
 * Installs `entries` (name → value, in this order): the destination checks again, a lock file (O_EXCL, 0600) in the
 * pinned parent, the whole bundle staged next to the destination, the checks a last time, then one no-replace publish.
 * Before the publish any failure throws an InstallError and nothing is published. After the publish nothing throws:
 * the result lists what could not be cleaned up (an env stage, which is a second link to the installed file, or the
 * lock).
 */
export function install(sink: Sink, entries: [string, string][]): string[] {
  const dest = sink.path;
  let parent: Pinned;
  try {
    // Before anything is created: the parent may have changed during the wait.
    parent = Pinned.open(path.dirname(dest), checkDestination(dest));
  } catch (err) {
    throw new InstallError(err instanceof SinkError ? err.message : `cannot inspect ${path.dirname(dest)}`, []);
  }
  const left: string[] = [];
  const lock = lockPath(dest);
  const stage = stagePath(dest);
  let lockFd: number | null = null;
  let stageFd: number | null = null;
  let stageDir: Pinned | null = null;
  try {
    try {
      lockFd = createIn(parent, lock, left);
    } catch (err) {
      if (err instanceof SinkError) throw err;
      throw new SinkError(`${lock} exists or cannot be created: another install is running or crashed; remove it if not`);
    }
    try {
      if (sink.kind === 'env') stageFd = stageEnv(parent, stage, entries, left);
      else stageDir = stageFiles(parent, stage, entries, left);
      // The last check, right before the publish: the destination (and its path) as at preflight, the same parent.
      if (!parent.same(checkDestination(dest))) throw new SinkError(`${parent.dir} changed during the install`);
      parent.verify();
      if (sink.kind === 'env') linkInto(stage, dest);
      else renameInto(stage, dest);
    } catch (err) {
      if (stageFd !== null && !removeOwn(stage, stageFd)) left.push(stage);
      if (stageDir) dropStageDir(stage, stageDir, left);
      throw err;
    }
    fsyncDir(parent.dir);
    if (stageFd !== null && !removeOwn(stage, stageFd)) left.push(stage);
  } catch (err) {
    const message = err instanceof SinkError ? err.message : err instanceof EnvError ? `cannot write ${dest}: ${err.message}` : `cannot write ${dest}`;
    throw new InstallError(message, left);
  } finally {
    if (stageFd !== null) fs.closeSync(stageFd);
    stageDir?.close();
    // A lock that stays is added to `left`, also the InstallError's (the same array).
    if (lockFd !== null) {
      if (!removeOwn(lock, lockFd)) left.push(lock);
      fs.closeSync(lockFd);
    }
    parent.close();
  }
  return left;
}
