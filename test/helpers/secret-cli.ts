// Shared pieces of the `brain secret` end-to-end tests: a world where alphabot (receiver) and betabot (sender) can mail
// each other, CLI environments for both, sink directories under home, a recording proxy that can lose answers, and
// the canary checks (design §8).
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { expect } from 'vitest';
import type { CliRun } from './cli-bundle.js';
import { buildWorld, type World } from './fixtures.js';
import { startHarness, type Harness } from './harness.js';

export const tag = randomBytes(4).toString('hex');
/** A name canary: in the audit and the receiver's result line, nowhere else. */
export const NAME = `ZQNAME_${tag.toUpperCase()}`;
/** A value canary: nowhere at all (outputs, server log, DB, WAL). */
export const VALUE = `zqvalue${tag}`;

export interface SecretWorld {
  h: Harness;
  w: World;
  /** CLI environment of a principal, optionally against another origin (a proxy). */
  env(name: 'alphabot' | 'betabot' | 'alice-helper', url?: string): Record<string, string>;
  /** A fresh 0700 directory under home (sinks refuse /tmp and git work trees). */
  sinkDir(): string;
  close(): Promise<void>;
}

export async function secretWorld(): Promise<SecretWorld> {
  const h = await startHarness();
  const w = buildWorld(h, 'rest');
  const homes: string[] = [];
  const dirs: string[] = [];
  return {
    h,
    w,
    env(name, url = h.url) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-secret-home-'));
      homes.push(home);
      return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, 'xdg'), BRAIN_URL: url, BRAIN_TOKEN: w.tokens[name] };
    },
    sinkDir() {
      const d = fs.mkdtempSync(path.join(os.homedir(), '.brain-cli-test-'));
      dirs.push(d);
      return d;
    },
    async close() {
      await h.close();
      for (const d of [...homes, ...dirs]) fs.rmSync(d, { recursive: true, force: true });
    },
  };
}

/**
 * pass; drop (cut before forwarding); drop-response (forward, then cut instead of answering); hold (never answer);
 * or forward and answer late (`delayMs`/`delayUntil`) or cut the answer when `dropResponseIf(text)` says so.
 */
export type ProxyAction = 'pass' | 'drop' | 'drop-response' | 'hold' | { delayMs?: number; delayUntil?: number; dropResponseIf?: (text: string) => boolean };

export interface Proxy {
  url: string;
  /** Request bodies by operation, in order. */
  bodies: { op: string; body: string }[];
  /** From now on: every connection is cut, open ones included. */
  cutAll(): void;
  close(): Promise<void>;
}

/** An HTTP proxy in front of the harness. `rule(op, body, n)` (n = earlier calls of that op) decides each request. */
export async function startProxy(target: string, rule: (op: string, body: string, n: number) => ProxyAction = () => 'pass'): Promise<Proxy> {
  const sockets = new Set<Socket>();
  const bodies: { op: string; body: string }[] = [];
  const counts = new Map<string, number>();
  let cut = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d: string) => (body += d));
    req.on('end', () => {
      const op = (req.url ?? '').split('/').pop() ?? '';
      bodies.push({ op, body });
      const n = counts.get(op) ?? 0;
      counts.set(op, n + 1);
      if (cut) return req.socket.destroy();
      const action = rule(op, body, n);
      if (action === 'drop') return req.socket.destroy();
      if (action === 'hold') return;
      const headers: Record<string, string> = {};
      for (const k of ['authorization', 'content-type', 'accept', 'x-brain-client']) {
        const v = req.headers[k];
        if (typeof v === 'string') headers[k] = v;
      }
      fetch(`${target}${req.url}`, { method: req.method, headers, body, redirect: 'manual' }).then(
        async (up) => {
          const text = await up.text();
          if (action === 'drop-response' || cut) return req.socket.destroy();
          const answer = () => {
            if (cut || (typeof action === 'object' && action.dropResponseIf?.(text))) return req.socket.destroy();
            res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' }).end(text);
          };
          if (typeof action === 'object') setTimeout(answer, Math.max(action.delayMs ?? 0, (action.delayUntil ?? 0) - Date.now()));
          else answer();
        },
        () => req.socket.destroy(),
      );
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bodies,
    cutAll() {
      cut = true;
      for (const s of sockets) s.destroy();
    },
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

/** The ciphertexts (and enc) that went through `secret_send` (as base64url and as raw bytes). */
export function sealedOf(p: Proxy): string[] {
  const out: string[] = [];
  for (const b of p.bodies.filter((x) => x.op === 'secret_send')) {
    const { enc, ct } = JSON.parse(b.body) as { enc: string; ct: string };
    out.push(enc, ct, Buffer.from(ct, 'base64url').toString('latin1'));
  }
  return out;
}

/** The database and its WAL as text. */
export function diskText(h: Harness): string {
  h.core.db.pragma('wal_checkpoint(PASSIVE)');
  return fs
    .readdirSync(h.dataDir)
    .filter((f) => f.startsWith('brain.db'))
    .map((f) => fs.readFileSync(path.join(h.dataDir, f)).toString('latin1'))
    .join('\n');
}

/** The value canary and every ciphertext: nowhere in CLI output, the server log, the DB or the WAL. */
export function expectNowhere(h: Harness, runs: CliRun[], needles: string[]): void {
  const disk = diskText(h);
  const logs = h.logs.join('');
  for (const n of needles) {
    expect(n.length).toBeGreaterThan(5);
    for (const r of runs) {
      expect(r.stdout.includes(n), 'stdout').toBe(false);
      expect(r.stderr.includes(n), 'stderr').toBe(false);
    }
    expect(logs.includes(n), 'server log').toBe(false);
    expect(disk.includes(n), 'database or WAL').toBe(false);
  }
}

/** The name canary: in the audit (on purpose), not in the server log or any other table. */
export function expectNameOnlyInAudit(h: Harness): void {
  const audit = (h.core.db.prepare('SELECT detail FROM audit').all() as { detail: string }[]).map((x) => x.detail).join('\n');
  expect(audit.includes(NAME)).toBe(true);
  const other = (h.core.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('audit') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%fts%'").all() as { name: string }[])
    .map((t) => JSON.stringify(h.core.db.prepare(`SELECT * FROM "${t.name}"`).all()))
    .join('\n');
  expect(other.includes(NAME)).toBe(false);
  expect(h.logs.join('').includes(NAME)).toBe(false);
}

export const ackOutcomes = (h: Harness): string[] =>
  (h.core.db.prepare("SELECT detail FROM audit WHERE op = 'secret_ack' AND outcome = 'ok' ORDER BY id").all() as { detail: string }[]).map((x) => (JSON.parse(x.detail) as { outcome: string }).outcome);

export const sends = (h: Harness): number => (h.core.db.prepare("SELECT count(*) AS n FROM audit WHERE op = 'secret_send' AND outcome = 'ok'").get() as { n: number }).n;

export const CHANNEL = /Secret request ([A-Za-z0-9_-]{22}):/;

export const request = (names: string[], into: string, ttl = '10m'): string[] => ['secret', 'request', '--from', 'betabot', ...names.flatMap((n) => ['--name', n]), '--into', into, '--ttl', ttl];
export const sendArgs = (id: string, names: string[], to = 'alphabot'): string[] => ['secret', 'send', id, '--to', to, ...names.flatMap((n) => ['--name', n])];
export const envFile = (entries: [string, string][]): string => entries.map(([k, v]) => `${k}='${v}'\n`).join('');
