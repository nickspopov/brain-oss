// OS keystore through `secret-tool` (libsecret) on Linux, when it is installed and a session bus exists.
// The secret goes over stdin, never argv. macOS is not supported here: `security add-generic-password -w`
// would put the secret on argv, so macOS uses the credentials file.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

type Env = Record<string, string | undefined>;

const TIMEOUT_MS = 10_000;

function onPath(cmd: string, env: Env): boolean {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, cmd), fs.constants.X_OK);
      return true;
    } catch {
      // next
    }
  }
  return false;
}

export function keystoreAvailable(env: Env): boolean {
  return process.platform === 'linux' && !!env.DBUS_SESSION_BUS_ADDRESS && onPath('secret-tool', env);
}

/**
 * Which keystore item: the config root (the credentials file), the canonical origin and the profile name. A login to
 * another origin, or the same profile name under another config root, is another item and never reads this one.
 */
export interface KeystoreItem {
  config: string;
  origin: string;
  profile: string;
}

const attrs = (k: KeystoreItem) => ['service', 'brain-cli', 'config', k.config, 'origin', k.origin, 'profile', k.profile];

function run(args: string[], env: Env, input?: string) {
  return spawnSync('secret-tool', args, { env, input, encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['pipe', 'pipe', 'ignore'] });
}

/** Stores `secret` for the item; false when the keystore refused (no daemon, locked, timed out). */
export function keystoreSave(k: KeystoreItem, secret: string, env: Env): boolean {
  return run(['store', `--label=Brain CLI (${k.profile} at ${k.origin})`, ...attrs(k)], env, secret).status === 0;
}

export function keystoreLoad(k: KeystoreItem, env: Env): string | null {
  const r = run(['lookup', ...attrs(k)], env);
  return r.status === 0 && r.stdout ? r.stdout.replace(/\n$/, '') : null;
}

export function keystoreClear(k: KeystoreItem, env: Env): void {
  run(['clear', ...attrs(k)], env);
}
