import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkPrivate, credentialsPath, readCredentials, writeCredentials, type CredentialsData } from '../src/credentials.js';
import { CliError } from '../src/exit.js';

let home: string;
let env: Record<string, string>;

const DATA: CredentialsData = {
  version: 1,
  profiles: { default: { origin: 'http://127.0.0.1:7460', header_names: [], store: 'file', token: 'brn_dummy' } },
};

function refusal(fn: () => unknown): CliError {
  try {
    fn();
  } catch (err) {
    if (err instanceof CliError) return err;
    throw err;
  }
  throw new Error('accepted');
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-cli-cred-'));
  env = { HOME: home, XDG_CONFIG_HOME: path.join(home, 'xdg') };
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('credentials file', () => {
  it('lives under XDG_CONFIG_HOME, else ~/.config; a relative XDG_CONFIG_HOME is ignored', () => {
    expect(credentialsPath(env)).toBe(path.join(home, 'xdg', 'brain', 'credentials'));
    expect(credentialsPath({ HOME: home })).toBe(path.join(home, '.config', 'brain', 'credentials'));
    expect(credentialsPath({ HOME: home, XDG_CONFIG_HOME: 'rel' })).toBe(path.join(home, '.config', 'brain', 'credentials'));
  });

  it('is written 0600 in a 0700 directory, atomically (no temp file left), and read back', () => {
    const old = process.umask(0o022);
    try {
      writeCredentials(env, DATA);
    } finally {
      process.umask(old);
    }
    const file = credentialsPath(env);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['credentials']);
    expect(readCredentials(env)).toEqual(DATA);
    writeCredentials(env, { version: 1, profiles: {} });
    expect(readCredentials(env).profiles).toEqual({});
    expect(fs.readdirSync(path.dirname(file))).toEqual(['credentials']);
  });

  it('a missing file reads as no profiles', () => {
    expect(readCredentials(env)).toEqual({ version: 1, profiles: {} });
  });

  it('refuses a group- or world-readable file, and a group-accessible directory', () => {
    writeCredentials(env, DATA);
    const file = credentialsPath(env);
    fs.chmodSync(file, 0o640);
    expect(refusal(() => readCredentials(env)).message).toContain('accessible by group or others');
    fs.chmodSync(file, 0o604);
    expect(refusal(() => readCredentials(env)).message).toContain('chmod 600');
    fs.chmodSync(file, 0o600);
    fs.chmodSync(path.dirname(file), 0o750);
    expect(refusal(() => readCredentials(env)).message).toContain('chmod 700');
    expect(refusal(() => writeCredentials(env, DATA)).message).toContain('chmod 700');
  });

  it('refuses a symlinked file', () => {
    writeCredentials(env, DATA);
    const file = credentialsPath(env);
    const real = path.join(home, 'elsewhere');
    fs.renameSync(file, real);
    fs.symlinkSync(real, file);
    expect(refusal(() => readCredentials(env)).message).toContain('symlink');
  });

  it('refuses a file of another user (checkPrivate)', () => {
    writeCredentials(env, DATA);
    const st = fs.lstatSync(credentialsPath(env));
    expect(() => checkPrivate(st, 'file', 'f', st.uid)).not.toThrow();
    expect(refusal(() => checkPrivate(st, 'file', 'f', st.uid + 1)).message).toContain('not owned by the current user');
  });

  it('refuses a malformed file without quoting it', () => {
    writeCredentials(env, DATA);
    fs.writeFileSync(credentialsPath(env), '{"token": brn_dummy-in-broken-json}');
    const e = refusal(() => readCredentials(env));
    expect(e.message).toContain('is not valid');
    expect(e.message).not.toContain('brn_dummy');
  });
});
