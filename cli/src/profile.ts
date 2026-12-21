// Where the target of a call comes from: BRAIN_TOKEN (+ BRAIN_URL, BRAIN_HEADERS) override profiles,
// as for brain-mcp; otherwise the named profile (default "default").
import { credentialsPath, readCredentials, writeCredentials, type StoredProfile } from './credentials.js';
import { CliError, EXIT, usageError } from './exit.js';
import { checkHeaderNames, checkHeaderValue, parseHeadersEnv } from './headers.js';
import type { Target } from './http.js';
import { keystoreAvailable, keystoreClear, keystoreLoad, keystoreSave, type KeystoreItem } from './keystore.js';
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

/** The keystore payload: the secret bound to the origin and profile it was saved for. */
interface KeystorePayload extends Secret {
  origin: string;
  profile: string;
}

const itemOf = (env: Env, profile: string, origin: string): KeystoreItem => ({ config: credentialsPath(env), origin, profile });

/** One text for a missing, unreadable, older (no origin) or mismatched keystore entry; nothing has been sent yet. */
export const keystoreRefusal = (name: string): string =>
  `The OS keystore has no valid entry for profile ${name} and its server (missing, from an older brain, or saved for another server); run brain login again.`;

function secretOf(name: string, p: StoredProfile, origin: string, env: Env): Secret {
  if (p.store === 'secret-tool') {
    const raw = keystoreLoad(itemOf(env, name, origin), env);
    let s: Partial<KeystorePayload> | null = null;
    try {
      s = raw === null ? null : (JSON.parse(raw) as Partial<KeystorePayload>);
    } catch {
      s = null;
    }
    const headers = s?.headers;
    if (!s || typeof s !== 'object' || s.origin !== origin || s.profile !== name || typeof s.token !== 'string' || !headers || typeof headers !== 'object' || Array.isArray(headers)) {
      throw new CliError(EXIT.auth, keystoreRefusal(name));
    }
    return { token: s.token, headers };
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
  const secret = secretOf(name, stored, origin, env);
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

/**
 * Saves a verified profile; returns where the token went. Order: the new keystore item (under the new origin), then
 * the file (atomic), then the old item. An interruption leaves either the old profile with its own item or the new one
 * with its own; the keystore payload names its origin, so no other state is ever used.
 */
export function saveProfile(env: Env, name: string, target: Target): string {
  const data = readCredentials(env);
  const previous = data.profiles[name];
  const payload: KeystorePayload = { origin: target.origin, profile: name, token: target.token, headers: target.headers };
  const entry: StoredProfile = { origin: target.origin, header_names: Object.keys(target.headers), store: 'file' };
  let where: string;
  if (keystoreAvailable(env) && keystoreSave(itemOf(env, name, target.origin), JSON.stringify(payload), env)) {
    entry.store = 'secret-tool';
    where = 'the OS keystore (secret-tool)';
  } else {
    entry.token = target.token;
    entry.headers = target.headers;
    where = 'the credentials file';
  }
  data.profiles[name] = entry;
  writeCredentials(env, data);
  if (previous?.store === 'secret-tool' && (entry.store === 'file' || previous.origin !== entry.origin)) keystoreClear(itemOf(env, name, previous.origin), env);
  return where;
}

/** Removes a profile; false if there was none. */
export function removeProfile(env: Env, name: string): boolean {
  const data = readCredentials(env);
  const previous = data.profiles[name];
  if (!previous) return false;
  delete data.profiles[name];
  writeCredentials(env, data);
  if (previous.store === 'secret-tool') keystoreClear(itemOf(env, name, previous.origin), env);
  return true;
}
