// The client CLI end to end: the real bundle (cli/dist/brain.mjs) against the real app.
// Security rules: origin binding, no redirects, exit codes, credentials 0600/0700, secrets never printed or on argv.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrincipal, createSuperadmin } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import { RestClient } from '../helpers/clients/rest.js';
import { ensureCliBundle, runCli, type CliRun } from '../helpers/cli-bundle.js';
import { ALICE_PASSWORD } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const REDIRECT = 'The server answered with a redirect (HTTP 3xx): a Cloudflare Access login or a wrong URL. Nothing was sent to the redirect target.';
const GW_ID = 'gateway-id-dummy-7c1e';
const GW_SECRET = 'gateway-secret-dummy-93ab';

let h: Harness;
let token: string;
let principalId: string;
let home: string;
let env: Record<string, string>;
let oldUmask: number;

const credFile = () => path.join(home, 'xdg', 'brain', 'credentials');
const brain = (args: string[], input?: string, extra: Record<string, string> = {}) =>
  runCli(args, { env: { ...env, ...extra }, ...(input !== undefined ? { input } : {}) });

function expectNoSecrets(runs: CliRun[], secrets: string[]): void {
  for (const r of runs) for (const s of secrets) {
    expect(r.stdout).not.toContain(s);
    expect(r.stderr).not.toContain(s);
  }
}

async function listen(handler: http.RequestListener): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function lastAuditDetail(op: string): Record<string, unknown> {
  const row = h.core.db
    .prepare('SELECT detail FROM audit WHERE op = ? AND principal_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(op, principalId) as { detail: string };
  return JSON.parse(row.detail) as Record<string, unknown>;
}

beforeAll(async () => {
  ensureCliBundle();
  // A permissive umask, so the 0600/0700 checks prove the CLI sets the modes itself.
  oldUmask = process.umask(0o022);
  h = await startHarness();
  const alice = createSuperadmin(h.core, 'alice', ALICE_PASSWORD, 'Alice');
  const agent = createPrincipal(h.core, { name: 'test-agent', kind: 'agent', trust: 'trusted', ownerId: alice.id }, alice.id);
  principalId = agent.id;
  token = issueToken(h.core, agent.id, { label: 'cli test', createdBy: alice.id }).token;
});
afterAll(async () => {
  await h.close();
  process.umask(oldUmask);
});
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-client-'));
  // No DBUS_SESSION_BUS_ADDRESS: the credentials file, never the real keystore.
  env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, 'xdg') };
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('brain client CLI', () => {
  it('login from stdin, then whoami: exit 0; credentials 0600 in a 0700 directory; the token is never printed', async () => {
    const login = await brain(['login', '--url', h.url], `${token}\n`);
    expect(login.code, login.stderr).toBe(0);
    expect(login.stdout).toContain(`Logged in to ${h.url} as test-agent (profile default`);
    expect(fs.statSync(credFile()).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(credFile())).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.dirname(credFile()))).toEqual(['credentials']);

    const me = await brain(['whoami']);
    expect(me.code, me.stderr).toBe(0);
    expect(me.stdout).toContain('test-agent (agent, trusted)');
    expect(me.stdout).toContain(`server: ${h.url}`);
    expect(me.stdout).toContain('credentials: profile default');

    const json = await brain(['whoami', '--json']);
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, result: { principal: { name: 'test-agent' } } });

    const other = await brain(['whoami', '--profile', 'work']);
    expect(other.code).toBe(3);
    expect(other.stderr).toContain('No profile work');

    const out = await brain(['logout']);
    expect(out.code).toBe(0);
    const gone = await brain(['whoami']);
    expect(gone.code).toBe(3);
    expectNoSecrets([login, me, json, other, out, gone], [token]);
  });

  it('a CLI call is audited with route cli; a plain REST call stays rest', async () => {
    const me = await brain(['whoami'], undefined, { BRAIN_URL: h.url, BRAIN_TOKEN: token });
    expect(me.code, me.stderr).toBe(0);
    expect(me.stdout).toContain('credentials: environment (BRAIN_TOKEN)');
    expect(lastAuditDetail('whoami').route).toBe('cli');
    await new RestClient(h.url, token).call('whoami');
    expect(lastAuditDetail('whoami').route).toBe('rest');
    expectNoSecrets([me], [token]);
  });

  it('a wrong token: exit 3 and nothing is saved', async () => {
    const wrong = `brn_${'x'.repeat(43)}`;
    const r = await brain(['login', '--url', h.url], `${wrong}\n`);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('Not authenticated');
    expect(fs.existsSync(credFile())).toBe(false);
    const env3 = await brain(['whoami'], undefined, { BRAIN_URL: h.url, BRAIN_TOKEN: wrong });
    expect(env3.code).toBe(3);
    expectNoSecrets([r, env3], [wrong]);
  });

  it('an unreachable port: exit 4 and nothing is saved', async () => {
    const s = await listen(() => {});
    const url = s.url;
    await s.close();
    const r = await brain(['login', '--url', url], `${token}\n`);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain(`Cannot reach ${url}`);
    expect(fs.existsSync(credFile())).toBe(false);
    const e = await brain(['whoami'], undefined, { BRAIN_URL: url, BRAIN_TOKEN: token });
    expect(e.code).toBe(4);
    expectNoSecrets([r, e], [token]);
  });

  it('plain http off loopback: exit 2 before anything is read or sent', async () => {
    const r = await brain(['login', '--url', 'http://brain.example.com'], `${token}\n`);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('plain http:// is allowed only for 127.0.0.1, ::1 and localhost');
    const e = await brain(['whoami'], undefined, { BRAIN_URL: 'http://brain.example.com', BRAIN_TOKEN: token });
    expect(e.code).toBe(2);
    expect(fs.existsSync(credFile())).toBe(false);
    expectNoSecrets([r, e], [token]);
  });

  it('a 3xx pointing at a second server: exit 3, the second server gets no request, no secret is printed', async () => {
    let reached = 0;
    const second = await listen((_req, res) => {
      reached++;
      res.end('{"ok":true,"result":{}}');
    });
    const seen: http.IncomingHttpHeaders[] = [];
    let status = 302;
    const first = await listen((req, res) => {
      seen.push(req.headers);
      res.writeHead(status, { location: `${second.url}/api/v1/ops/whoami` });
      res.end();
    });
    try {
      const login = await brain(['login', '--url', first.url, '--header', 'CF-Access-Client-Id', '--header', 'CF-Access-Client-Secret'], `${token}\n${GW_ID}\n${GW_SECRET}\n`);
      expect(login.code).toBe(3);
      expect(login.stderr).toBe(`brain: ${REDIRECT}\n`);
      expect(fs.existsSync(credFile())).toBe(false);
      // The extra headers went to the origin only, with the client header.
      expect(seen[0]!['cf-access-client-secret']).toBe(GW_SECRET);
      expect(seen[0]!['x-brain-client']).toMatch(/^cli\/\d+\.\d+\.\d+/);
      const runs = [login];
      for (status of [301, 302, 303, 307, 308]) {
        const r = await brain(['whoami'], undefined, {
          BRAIN_URL: first.url,
          BRAIN_TOKEN: token,
          BRAIN_HEADERS: JSON.stringify({ 'CF-Access-Client-Id': GW_ID, 'CF-Access-Client-Secret': GW_SECRET }),
        });
        expect(r.code, `HTTP ${status}`).toBe(3);
        expect(r.stderr).toBe(`brain: ${REDIRECT}\n`);
        runs.push(r);
      }
      expect(reached).toBe(0);
      expect(seen).toHaveLength(6);
      expectNoSecrets(runs, [token, GW_ID, GW_SECRET, second.url]);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it('BRAIN_HEADERS errors name the header, never the value', async () => {
    const r = await brain(['whoami'], undefined, { BRAIN_URL: h.url, BRAIN_TOKEN: token, BRAIN_HEADERS: JSON.stringify({ 'X-Gw': `${GW_SECRET}\n` }) });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('BRAIN_HEADERS: the value of X-Gw contains a line break');
    // Unquoted: V8's JSON.parse message would quote the input.
    const bad = await brain(['whoami'], undefined, { BRAIN_URL: h.url, BRAIN_TOKEN: token, BRAIN_HEADERS: `{"X-Gw": ${GW_SECRET}}` });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toBe('brain: BRAIN_HEADERS is not valid JSON; expected an object like {"Header-Name":"value"}\n');
    expectNoSecrets([r, bad], [token, GW_SECRET]);
  });

  it('with secret-tool and a session bus, the secrets go to the keystore over stdin, never on argv or in the file', async () => {
    const bin = path.join(home, 'bin');
    const ring = path.join(home, 'ring');
    fs.mkdirSync(bin);
    fs.mkdirSync(ring);
    fs.writeFileSync(
      path.join(bin, 'secret-tool'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> '${ring}/argv.log'`,
        'case "$1" in',
        `  store) cat > '${ring}/secret' ;;`,
        `  lookup) cat '${ring}/secret' 2>/dev/null || exit 1 ;;`,
        `  clear) rm -f '${ring}/secret' ;;`,
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const keyEnv = { PATH: `${bin}:${env.PATH}`, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/bus' };
    const login = await brain(['login', '--url', h.url, '--header', 'X-Gw'], `${token}\n${GW_SECRET}\n`, keyEnv);
    expect(login.code, login.stderr).toBe(0);
    expect(login.stdout).toContain('token saved in the OS keystore (secret-tool)');
    const argv = fs.readFileSync(path.join(ring, 'argv.log'), 'utf8');
    expect(argv).toContain('store');
    expect(argv).not.toContain(token);
    expect(argv).not.toContain(GW_SECRET);
    const stored = fs.readFileSync(path.join(ring, 'secret'), 'utf8');
    expect(stored).toContain(token);
    expect(stored).toContain(GW_SECRET);
    const file = fs.readFileSync(credFile(), 'utf8');
    expect(file).not.toContain(token);
    expect(file).not.toContain(GW_SECRET);
    expect(JSON.parse(file)).toMatchObject({ profiles: { default: { store: 'secret-tool', header_names: ['X-Gw'] } } });

    const me = await brain(['whoami'], undefined, keyEnv);
    expect(me.code, me.stderr).toBe(0);
    expect(me.stdout).toContain('test-agent');
    const out = await brain(['logout'], undefined, keyEnv);
    expect(out.code).toBe(0);
    expect(fs.existsSync(path.join(ring, 'secret'))).toBe(false);
    expect(fs.readFileSync(path.join(ring, 'argv.log'), 'utf8')).not.toContain(token);
    expectNoSecrets([login, me, out], [token, GW_SECRET]);
  });
});

// The keystore item of a profile is keyed by config root, origin and profile, and its payload names its origin and
// profile: a login to another origin, an interrupted one or another config root never sends one origin's credentials
// to another. A fake secret-tool keeps one item per attribute set, as libsecret does.
describe('brain client CLI: OS keystore binding', () => {
  const KEYSTORE_REFUSAL =
    'brain: The OS keystore has no valid entry for profile default and its server (missing, from an older brain, or saved for another server); run brain login again.\n';
  const TA = 'brn_dummy_token_a_5d1f';
  const TB = 'brn_dummy_token_b_8e2c';
  const TC = 'brn_dummy_token_c_1a7b';
  const GA = 'gateway-dummy-a-41f0';
  const GB = 'gateway-dummy-b-77c3';

  interface Origin {
    url: string;
    /** `<bearer token> <X-Gw>` of every request since the last reset. */
    seen: string[];
    close(): Promise<void>;
  }
  const origins: Origin[] = [];
  afterEach(async () => {
    for (const o of origins.splice(0)) await o.close();
  });

  async function origin(): Promise<Origin> {
    const seen: string[] = [];
    const s = await listen((req, res) => {
      seen.push(`${String(req.headers.authorization ?? '').replace(/^Bearer /, '')} ${String(req.headers['x-gw'] ?? '')}`);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, result: { principal: { name: 'dummy-agent', kind: 'agent', trust: 'trusted' } } }));
    });
    const o = { ...s, seen };
    origins.push(o);
    return o;
  }

  function keyring() {
    const bin = path.join(home, 'kbin');
    const ring = path.join(home, 'kring');
    fs.mkdirSync(bin);
    fs.mkdirSync(ring);
    fs.writeFileSync(
      path.join(bin, 'secret-tool'),
      [
        '#!/bin/sh',
        'cmd="$1"; shift',
        '[ "$cmd" = store ] && shift',
        `key=$(printf '%s' "$*" | tr -c 'A-Za-z0-9' '_')`,
        'case "$cmd" in',
        `  store) [ -e '${ring}/fail-store' ] && exit 1; cat > "${ring}/item.$key" ;;`,
        `  lookup) cat "${ring}/item.$key" 2>/dev/null || exit 1 ;;`,
        `  clear) [ -e '${ring}/fail-clear' ] && exit 1; rm -f "${ring}/item.$key" ;;`,
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return {
      ring,
      env: { PATH: `${bin}:${env.PATH}`, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/bus' },
      items: () => fs.readdirSync(ring).filter((f) => f.startsWith('item.')).sort(),
      /** The item a v0.6.0 brain wrote: keyed by the profile alone, no origin in the payload. */
      legacyItem: path.join(ring, `item.${'service brain-cli profile default'.replace(/[^A-Za-z0-9]/g, '_')}`),
    };
  }

  const login = (o: Origin, t: string, g: string, extra: Record<string, string>) => brain(['login', '--url', o.url, '--header', 'X-Gw'], `${t}\n${g}\n`, extra);
  const reset = (...os: Origin[]) => os.forEach((o) => o.seen.splice(0));

  it('an interrupted replacement of a profile by another origin never sends one origin the other one\'s credentials', async () => {
    const a = await origin();
    const b = await origin();
    const k = keyring();
    expect((await login(a, TA, GA, k.env)).code).toBe(0);
    const runs: CliRun[] = [];

    // The credentials file cannot be written after the new item was stored: the old profile stays whole.
    fs.chmodSync(path.dirname(credFile()), 0o500);
    const failed = await login(b, TB, GB, k.env);
    fs.chmodSync(path.dirname(credFile()), 0o700);
    expect(failed.code).toBe(2);
    reset(a, b);
    const old = await brain(['whoami'], undefined, k.env);
    expect(old.code, old.stderr).toBe(0);
    expect(a.seen).toEqual([`${TA} ${GA}`]);
    expect(b.seen).toEqual([]);
    runs.push(failed, old);

    // Removing the old item fails after the file was committed: the new profile is whole, the old item is never read.
    fs.writeFileSync(path.join(k.ring, 'fail-clear'), '');
    expect((await login(b, TB, GB, k.env)).code).toBe(0);
    fs.rmSync(path.join(k.ring, 'fail-clear'));
    reset(a, b);
    const now = await brain(['whoami'], undefined, k.env);
    expect(now.code, now.stderr).toBe(0);
    expect(now.stdout).toContain(`server: ${b.url}`);
    expect(a.seen).toEqual([]);
    expect(b.seen).toEqual([`${TB} ${GB}`]);
    runs.push(now);

    // What an interrupted v0.6.0 replacement left behind (the file still names A, the profile-only item holds B's
    // token): refused before any request to either origin.
    fs.writeFileSync(credFile(), JSON.stringify({ version: 1, profiles: { default: { origin: a.url, header_names: ['X-Gw'], store: 'secret-tool' } } }), { mode: 0o600 });
    for (const f of k.items()) fs.rmSync(path.join(k.ring, f));
    fs.writeFileSync(k.legacyItem, JSON.stringify({ token: TB, headers: { 'X-Gw': GB } }));
    reset(a, b);
    const half = await brain(['whoami'], undefined, k.env);
    expect(half.code).toBe(3);
    expect(half.stderr).toBe(KEYSTORE_REFUSAL);
    expect(a.seen).toEqual([]);
    expect(b.seen).toEqual([]);
    runs.push(half);

    // Without a keystore, token and origin are one atomically written file: a failed write keeps the old pair.
    fs.rmSync(path.join(home, 'xdg'), { recursive: true });
    expect((await login(a, TA, GA, {})).code).toBe(0);
    fs.chmodSync(path.dirname(credFile()), 0o500);
    const fileFailed = await login(b, TB, GB, {});
    fs.chmodSync(path.dirname(credFile()), 0o700);
    expect(fileFailed.code).toBe(2);
    expect(JSON.parse(fs.readFileSync(credFile(), 'utf8'))).toMatchObject({ profiles: { default: { origin: a.url, store: 'file', token: TA, headers: { 'X-Gw': GA } } } });
    reset(a, b);
    const fileOld = await brain(['whoami']);
    expect(fileOld.code, fileOld.stderr).toBe(0);
    expect(a.seen).toEqual([`${TA} ${GA}`]);
    expect(b.seen).toEqual([]);
    runs.push(fileFailed, fileOld);
    expectNoSecrets(runs, [TA, TB, GA, GB]);
  });

  it('a keystore entry for another origin or profile, without an origin, or unreadable: exit 3 before any request', async () => {
    const a = await origin();
    const b = await origin();
    const k = keyring();
    expect((await login(a, TA, GA, k.env)).code).toBe(0);
    const [item] = k.items();
    expect(k.items()).toHaveLength(1);
    const runs: CliRun[] = [];
    for (const payload of [
      JSON.stringify({ origin: b.url, profile: 'default', token: TB, headers: { 'X-Gw': GB } }),
      JSON.stringify({ origin: a.url, profile: 'work', token: TB, headers: { 'X-Gw': GB } }),
      JSON.stringify({ token: TB, headers: { 'X-Gw': GB } }),
      `{"origin": "${a.url}", "token": ${TB}`,
    ]) {
      fs.writeFileSync(path.join(k.ring, item!), payload);
      reset(a, b);
      const r = await brain(['whoami'], undefined, k.env);
      expect(r.code, payload).toBe(3);
      expect(r.stderr).toBe(KEYSTORE_REFUSAL);
      expect(a.seen).toEqual([]);
      expect(b.seen).toEqual([]);
      runs.push(r);
    }
    expectNoSecrets(runs, [TA, TB, GA, GB]);
  });

  it('two config roots with the same profile name sharing one keystore never read each other\'s item', async () => {
    const a = await origin();
    const b = await origin();
    const k = keyring();
    const root1 = { ...k.env, XDG_CONFIG_HOME: path.join(home, 'root1') };
    const root2 = { ...k.env, XDG_CONFIG_HOME: path.join(home, 'root2') };
    expect((await login(a, TA, GA, root1)).code).toBe(0);
    expect((await login(b, TB, GB, root2)).code).toBe(0);
    reset(a, b);
    expect((await brain(['whoami'], undefined, root1)).code).toBe(0);
    expect(a.seen).toEqual([`${TA} ${GA}`]);
    expect(b.seen).toEqual([]);
    reset(a, b);
    expect((await brain(['whoami'], undefined, root2)).code).toBe(0);
    expect(a.seen).toEqual([]);
    expect(b.seen).toEqual([`${TB} ${GB}`]);

    // The same origin under the other root (another principal's token): still separate items, and a logout there
    // leaves this root's item alone.
    expect((await login(a, TC, GB, root2)).code).toBe(0);
    reset(a, b);
    expect((await brain(['whoami'], undefined, root1)).code).toBe(0);
    expect(a.seen).toEqual([`${TA} ${GA}`]);
    expect((await brain(['logout'], undefined, root2)).code).toBe(0);
    reset(a, b);
    expect((await brain(['whoami'], undefined, root1)).code).toBe(0);
    expect(a.seen).toEqual([`${TA} ${GA}`]);
    expect(b.seen).toEqual([]);
  });
});

