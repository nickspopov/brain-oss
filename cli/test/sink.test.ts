// Sinks (design §5): path checks, create-only at preflight and at publish, atomic publish, modes from creation.
// Test directories live under the home directory (mode 0700): /tmp is world-writable and the work tree is git,
// both refused by the rules under test. There is no test-only bypass.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkDestination, install, linkInto, parseSink, preflight, renameInto } from '../src/secret/sink.js';

let base: string;
let oldUmask: number;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.homedir(), '.brain-cli-test-'));
  // A permissive umask, so the modes are proven to be set by the sink itself.
  oldUmask = process.umask(0o022);
});
afterEach(() => {
  process.umask(oldUmask);
  fs.chmodSync(base, 0o700);
  fs.rmSync(base, { recursive: true, force: true });
});

const refusal = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return 'no error';
};
const mode = (p: string) => fs.statSync(p).mode & 0o777;
const VALUE = 'dummy-value-0001';

describe('sink paths', () => {
  it('parses env:/files:, expands ~/ and refuses other forms', () => {
    expect(parseSink('env:~/x/a.env', { HOME: '/home/u' })).toEqual({ kind: 'env', path: '/home/u/x/a.env' });
    expect(parseSink('files:rel/dir', {}, '/home/u')).toEqual({ kind: 'files', path: '/home/u/rel/dir' });
    for (const bad of ['x.env', 'stdout:', 'env:', 'env:/', 'file:/home/u/x', 'env:/home/u/a\nb']) expect(parseSink(bad, {})).toBeNull();
  });

  it('accepts a new file in a private directory under home', () => {
    expect(refusal(() => checkDestination(path.join(base, 'a.env')))).toBe('no error');
  });

  it('refuses /tmp (world-writable), a symlinked component, a group-writable ancestor, a missing parent', () => {
    expect(refusal(() => checkDestination(path.join(os.tmpdir(), 'x.env')))).toMatch(/writable by group or others/);
    fs.mkdirSync(path.join(base, 'real'), { mode: 0o700 });
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'link'));
    expect(refusal(() => checkDestination(path.join(base, 'link', 'x.env')))).toMatch(/link is a symlink/);
    expect(refusal(() => checkDestination(path.join(base, 'link')))).toMatch(/already exists/);
    fs.mkdirSync(path.join(base, 'shared', 'inner'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(base, 'shared'), 0o770);
    expect(refusal(() => checkDestination(path.join(base, 'shared', 'inner', 'x.env')))).toMatch(/shared is writable by group or others/);
    fs.chmodSync(path.join(base, 'shared'), 0o702);
    expect(refusal(() => checkDestination(path.join(base, 'shared', 'inner', 'x.env')))).toMatch(/writable by group or others/);
    expect(refusal(() => checkDestination(path.join(base, 'nope', 'x.env')))).toMatch(/nope does not exist/);
  });

  it('refuses a parent owned by someone else, even root (the directory above home)', () => {
    const above = path.dirname(os.homedir());
    const st = fs.lstatSync(above);
    // Only meaningful where that directory is root-owned and not writable by others (Linux /home, macOS /Users).
    if (st.uid === process.getuid!() || (st.mode & 0o022) !== 0) return;
    expect(refusal(() => checkDestination(path.join(above, 'x.env')))).toMatch(/is not owned by the current user/);
  });

  it('refuses inside a git work tree (a .git anywhere above) and under synced folders', () => {
    fs.mkdirSync(path.join(base, 'repo', 'sub', 'deeper'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(base, 'repo', '.git'));
    expect(refusal(() => checkDestination(path.join(base, 'repo', 'sub', 'deeper', 'x.env')))).toMatch(/inside a git work tree/);
    // A worktree or submodule has a .git file, not a directory.
    fs.mkdirSync(path.join(base, 'wt'), { mode: 0o700 });
    fs.writeFileSync(path.join(base, 'wt', '.git'), 'gitdir: /elsewhere\n');
    expect(refusal(() => checkDestination(path.join(base, 'wt', 'x.env')))).toMatch(/inside a git work tree/);
    for (const synced of ['Dropbox', 'OneDrive - Example', 'Google Drive', 'CloudStorage', 'Mobile Documents']) {
      fs.mkdirSync(path.join(base, synced), { mode: 0o700 });
      expect(refusal(() => checkDestination(path.join(base, synced, 'x.env')))).toMatch(/under a synced folder/);
    }
  });

  it('preflight refuses an existing destination and a leftover lock', () => {
    fs.writeFileSync(path.join(base, 'a.env'), 'old');
    expect(refusal(() => preflight({ kind: 'env', path: path.join(base, 'a.env') }))).toMatch(/already exists/);
    fs.mkdirSync(path.join(base, 'd'));
    expect(refusal(() => preflight({ kind: 'files', path: path.join(base, 'd') }))).toMatch(/already exists/);
    fs.writeFileSync(path.join(base, '.b.env.brain-lock'), '');
    expect(refusal(() => preflight({ kind: 'env', path: path.join(base, 'b.env') }))).toMatch(/brain-lock exists/);
  });
});

describe('install', () => {
  it('env: one 0600 file of NAME=value lines, nothing else left in the directory', () => {
    const dest = path.join(base, 'a.env');
    install({ kind: 'env', path: dest }, [
      ['DUMMY_B', VALUE],
      ['DUMMY_A', 'dummy-value-0002'],
    ]);
    expect(fs.readFileSync(dest, 'utf8')).toBe(`DUMMY_B='${VALUE}'\nDUMMY_A='dummy-value-0002'\n`);
    expect(mode(dest)).toBe(0o600);
    expect(fs.statSync(dest).nlink).toBe(1);
    expect(fs.readdirSync(base)).toEqual(['a.env']);
  });

  it('files: one 0700 directory with a 0600 file per name, any value; nothing else left', () => {
    const dest = path.join(base, 'bundle');
    const pem = '-----BEGIN DUMMY-----\nnot a key\n-----END DUMMY-----\n';
    install({ kind: 'files', path: dest }, [
      ['DUMMY_PEM', pem],
      ['DUMMY_A', "it's"],
    ]);
    expect(mode(dest)).toBe(0o700);
    expect(fs.readdirSync(dest).sort()).toEqual(['DUMMY_A', 'DUMMY_PEM']);
    expect(fs.readFileSync(path.join(dest, 'DUMMY_PEM'), 'utf8')).toBe(pem);
    expect(mode(path.join(dest, 'DUMMY_PEM'))).toBe(0o600);
    expect(mode(path.join(dest, 'DUMMY_A'))).toBe(0o600);
    expect(fs.readdirSync(base)).toEqual(['bundle']);
  });

  it('env: a value the format refuses writes nothing (stage and lock removed)', () => {
    const dest = path.join(base, 'a.env');
    expect(refusal(() => install({ kind: 'env', path: dest }, [['DUMMY_A', 'a\nb']]))).toMatch(/value #1 has a line break/);
    expect(fs.readdirSync(base)).toEqual([]);
  });

  it('refuses at publish a destination that appeared after preflight; nothing overwritten, stage and lock removed', () => {
    for (const kind of ['env', 'files'] as const) {
      const dest = path.join(base, `late-${kind}`);
      preflight({ kind, path: dest });
      if (kind === 'env') fs.writeFileSync(dest, 'theirs');
      else {
        fs.mkdirSync(dest);
        fs.writeFileSync(path.join(dest, 'keep'), 'theirs');
      }
      expect(refusal(() => install({ kind, path: dest }, [['DUMMY_A', VALUE]]))).toMatch(/already exists/);
      expect(kind === 'env' ? fs.readFileSync(dest, 'utf8') : fs.readdirSync(dest).join()).toBe(kind === 'env' ? 'theirs' : 'keep');
    }
    expect(fs.readdirSync(base).sort()).toEqual(['late-env', 'late-files']);
  });

  it('the publish step itself never replaces (a destination that appears after the last check)', () => {
    const stage = path.join(base, '.stage');
    fs.writeFileSync(stage, 'new', { mode: 0o600 });
    const dest = path.join(base, 'a.env');
    fs.writeFileSync(dest, 'theirs');
    expect(refusal(() => linkInto(stage, dest))).toMatch(/appeared meanwhile; nothing was overwritten/);
    expect(fs.readFileSync(dest, 'utf8')).toBe('theirs');
    const sdir = path.join(base, '.sdir');
    fs.mkdirSync(sdir);
    fs.writeFileSync(path.join(sdir, 'DUMMY_A'), VALUE);
    const ddir = path.join(base, 'dir');
    fs.mkdirSync(ddir);
    fs.writeFileSync(path.join(ddir, 'keep'), 'theirs');
    expect(refusal(() => renameInto(sdir, ddir))).toMatch(/appeared meanwhile; nothing was overwritten/);
    expect(fs.readdirSync(ddir)).toEqual(['keep']);
    fs.writeFileSync(path.join(base, 'file'), 'theirs');
    expect(refusal(() => renameInto(sdir, path.join(base, 'file')))).toMatch(/appeared meanwhile/);
    expect(fs.readFileSync(path.join(base, 'file'), 'utf8')).toBe('theirs');
  });

  it('a lock held by another install refuses the second one', () => {
    const dest = path.join(base, 'a.env');
    fs.writeFileSync(path.join(base, '.a.env.brain-lock'), '');
    expect(refusal(() => install({ kind: 'env', path: dest }, [['DUMMY_A', VALUE]]))).toMatch(/another install is running/);
    expect(fs.existsSync(dest)).toBe(false);
  });
});
