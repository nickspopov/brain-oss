// The credentials file: $XDG_CONFIG_HOME/brain/credentials (default ~/.config/brain/credentials).
// Directory 0700, file 0600 from creation (O_EXCL), replaced atomically (temp file + rename in the same
// directory). Refused when it is a symlink, not owned by the user, or readable by group or others.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CliError, EXIT } from './exit.js';

export interface StoredProfile {
  origin: string;
  header_names: string[];
  /** Where the token and header values are: here in the file, or in the OS keystore. */
  store: 'file' | 'secret-tool';
  token?: string;
  headers?: Record<string, string>;
}

export interface CredentialsData {
  version: 1;
  profiles: Record<string, StoredProfile>;
}

type Env = Record<string, string | undefined>;

export function credentialsPath(env: Env): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME || os.homedir(), '.config');
  return path.join(base, 'brain', 'credentials');
}

const fail = (message: string) => new CliError(EXIT.usage, message);

/** Owner and mode rules for the directory and the file; `uid` is the current user (absent on Windows). */
export function checkPrivate(st: fs.Stats, kind: 'dir' | 'file', where: string, uid: number | undefined): void {
  if (st.isSymbolicLink()) throw fail(`${where} is a symlink; refusing to use it`);
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) throw fail(`${where} is not a ${kind === 'dir' ? 'directory' : 'regular file'}`);
  if (uid !== undefined && st.uid !== uid) throw fail(`${where} is not owned by the current user; refusing to use it`);
  if ((st.mode & 0o077) !== 0) {
    throw fail(`${where} is accessible by group or others; refusing to use it (chmod ${kind === 'dir' ? '700' : '600'} ${where})`);
  }
}

const currentUid = (): number | undefined => (typeof process.getuid === 'function' ? process.getuid() : undefined);

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw fail(`cannot inspect ${p}`);
  }
}

function emptyData(): CredentialsData {
  return { version: 1, profiles: {} };
}

function parseData(text: string, file: string): CredentialsData {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw fail(`${file} is not valid; remove it and run brain login again`);
  }
  const d = data as Partial<CredentialsData> | null;
  if (!d || d.version !== 1 || typeof d.profiles !== 'object' || d.profiles === null || Array.isArray(d.profiles)) {
    throw fail(`${file} is not valid; remove it and run brain login again`);
  }
  return d as CredentialsData;
}

export function readCredentials(env: Env): CredentialsData {
  const file = credentialsPath(env);
  const dir = path.dirname(file);
  const dirStat = lstatOrNull(dir);
  if (!dirStat) return emptyData();
  checkPrivate(dirStat, 'dir', dir, currentUid());
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return emptyData();
    if (code === 'ELOOP') throw fail(`${file} is a symlink; refusing to use it`);
    throw fail(`cannot open ${file}`);
  }
  try {
    checkPrivate(fs.fstatSync(fd), 'file', file, currentUid());
    return parseData(fs.readFileSync(fd, 'utf8'), file);
  } finally {
    fs.closeSync(fd);
  }
}

/** Creates the directory 0700 if missing; an existing one must pass checkPrivate. */
function ensureDir(dir: string): void {
  if (!lstatOrNull(dir)) {
    try {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch {
      throw fail(`cannot create ${dir}`);
    }
  }
  checkPrivate(fs.lstatSync(dir), 'dir', dir, currentUid());
}

export function writeCredentials(env: Env, data: CredentialsData): void {
  const file = credentialsPath(env);
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(dir, `.credentials.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw fail(`cannot write ${file}`);
  }
  try {
    const dfd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(dfd);
    fs.closeSync(dfd);
  } catch {
    // The rename is done; a directory fsync is best effort (not supported everywhere).
  }
}
