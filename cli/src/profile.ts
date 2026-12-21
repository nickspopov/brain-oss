// Where the target of a call comes from: BRAIN_TOKEN (+ BRAIN_URL, BRAIN_HEADERS) override profiles,
// as for brain-mcp; otherwise the named profile (default "default").
import { readCredentials, writeCredentials, type StoredProfile } from './credentials.js';
import { CliError, EXIT, usageError } from './exit.js';
import { checkHeaderNames, checkHeaderValue, parseHeadersEnv } from './headers.js';
import type { Target } from './http.js';
import { keystoreAvailable, keystoreClear, keystoreLoad, keystoreSave } from './keystore.js';
import { parseOrigin } from './origin.js';
import { registerSecret } from './output.js';

type Env = Record<string, string | undefined>;

export const DEFAULT_PROFILE = 'default';
/** Same default as brain-mcp. */
export const DEFAULT_URL = 'http://127.0.0.1:7460';

const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export function checkProfileName(name: string): void {
  if (!PROFILE_RE.test(name)) throw usageError('--profile: letters, digits, ".", "_" and "-" only (at most 64)');
}

/** Bearer token: visible ASCII only (Brain tokens are brn_…). */
export function checkToken(token: string, source: string): void {
  if (!/^[\x21-\x7e]+$/.test(token)) throw usageError(`${source}: the token is empty or has spaces or control characters`);
}

export interface Session extends Target {
  /** For messages: `environment` or `profile <name>`. */
  source: string;
}

interface Secret {
  token: string;
  headers: Record<string, string>;
}

function secretOf(name: string, p: StoredProfile, env: Env): Secret {
  if (p.store === 'secret-tool') {
    const raw = keystoreLoad(name, env);
    let s: Partial<Secret> | null = null;
    try {
      s = raw === null ? null : (JSON.parse(raw) as Partial<Secret>);
    } catch {
      s = null;
    }
    if (!s || typeof s.token !== 'string') throw new CliError(EXIT.auth, `Cannot read the token of profile ${name} from the OS keystore; run brain login again.`);
    return { token: s.token, headers: s.headers ?? {} };
  }
  if (typeof p.token !== 'string') throw new CliError(EXIT.auth, `Profile ${name} has no token; run brain login again.`);
  return { token: p.token, headers: p.headers ?? {} };
}

export function resolveSession(env: Env, profile: string | undefined): Session {
  if (env.BRAIN_TOKEN) {
    checkToken(env.BRAIN_TOKEN, 'BRAIN_TOKEN');
    const origin = parseOrigin(env.BRAIN_URL || DEFAULT_URL, 'BRAIN_URL');
    const headers = parseHeadersEnv(env.BRAIN_HEADERS);
    registerSecret(env.BRAIN_TOKEN);
    for (const v of Object.values(headers)) registerSecret(v);
    return { origin, token: env.BRAIN_TOKEN, headers, source: 'environment (BRAIN_TOKEN)' };
  }
  if (env.BRAIN_URL || env.BRAIN_HEADERS) throw usageError('BRAIN_URL or BRAIN_HEADERS is set but BRAIN_TOKEN is not');
  const name = profile ?? DEFAULT_PROFILE;
  checkProfileName(name);
  const stored = readCredentials(env).profiles[name];
  if (!stored) throw new CliError(EXIT.auth, `No profile ${name}: run brain login --url <origin>${name === DEFAULT_PROFILE ? '' : ` --profile ${name}`}.`);
  const origin = parseOrigin(stored.origin, `profile ${name}`);
  const secret = secretOf(name, stored, env);
  registerSecret(secret.token);
  for (const v of Object.values(secret.headers)) registerSecret(v);
  checkToken(secret.token, `profile ${name}`);
  checkHeaderNames(stored.header_names, `profile ${name}`);
  const headers: Record<string, string> = {};
  for (const h of stored.header_names) {
    const v = secret.headers[h];
    if (typeof v !== 'string') throw new CliError(EXIT.auth, `Profile ${name} has no value for ${h}; run brain login again.`);
    checkHeaderValue(h, v, `profile ${name}`);
    headers[h] = v;
  }
  return { origin, token: secret.token, headers, source: `profile ${name}` };
}

/** Saves a verified profile; returns where the token went. */
export function saveProfile(env: Env, name: string, target: Target): string {
  const data = readCredentials(env);
  const previous = data.profiles[name];
  const secret: Secret = { token: target.token, headers: target.headers };
  const entry: StoredProfile = { origin: target.origin, header_names: Object.keys(target.headers), store: 'file' };
  let where: string;
  if (keystoreAvailable(env) && keystoreSave(name, JSON.stringify(secret), env)) {
    entry.store = 'secret-tool';
    where = 'the OS keystore (secret-tool)';
  } else {
    entry.token = secret.token;
    entry.headers = secret.headers;
    where = 'the credentials file';
  }
  data.profiles[name] = entry;
  writeCredentials(env, data);
  if (previous?.store === 'secret-tool' && entry.store === 'file') keystoreClear(name, env);
  return where;
}

/** Removes a profile; false if there was none. */
export function removeProfile(env: Env, name: string): boolean {
  const data = readCredentials(env);
  const previous = data.profiles[name];
  if (!previous) return false;
  delete data.profiles[name];
  writeCredentials(env, data);
  if (previous.store === 'secret-tool') keystoreClear(name, env);
  return true;
}
