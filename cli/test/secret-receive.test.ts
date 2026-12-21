// `brain secret request` after the publish (design §3.4, §5): a cleanup that fails once the values are installed is
// still an install: the result line, a fixed warning naming what was left, ack `installed`, exit 0 (7 unconfirmed).
// A fake server answers the four calls; the sealing is the real one.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSecret } from '../src/secret/commands.js';
import { seal } from '../src/secret/seal.js';

const ID = 'DummyChannel0000000001';
const NAMES = ['DUMMY_A', 'DUMMY_B'];
const VALUES = { DUMMY_A: 'dummy-value-0001', DUMMY_B: 'dummy-value-0002' };
const party = (name: string) => ({ name, display_name: name, external: false, manager: null });

let server: http.Server | undefined;
let base: string;
let out: string;
let err: string;
const listeners = { u: process.listeners('uncaughtException'), r: process.listeners('unhandledRejection') };
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.homedir(), '.brain-cli-test-'));
  out = '';
  err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => ((out += s), true)) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => ((err += s), true)) as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  // runSecret's hardening adds process handlers; keep the worker's own.
  for (const l of process.listeners('uncaughtException')) if (!listeners.u.includes(l)) process.off('uncaughtException', l);
  for (const l of process.listeners('unhandledRejection')) if (!listeners.r.includes(l)) process.off('unhandledRejection', l);
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
  fs.rmSync(base, { recursive: true, force: true });
});

/** The receiver's server: open, get, one delivery sealed for the CLI's key, then the ack (refused if `refuseAck`). */
async function fakeServer(refuseAck: boolean): Promise<{ url: string; acks: unknown[] }> {
  let pubkey = '';
  const acks: unknown[] = [];
  const view = () => ({ channel_id: ID, state: 'open', role: 'receiver', receiver: party('dummy-recv'), sender: party('dummy-sender'), names: NAMES, pubkey, expires_at: '2099-01-01T00:00:00Z' });
  server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d: Buffer) => (b += d.toString()));
    req.on('end', () => {
      void (async () => {
        const op = decodeURIComponent(req.url!.split('/').pop()!);
        const input = JSON.parse(b) as Record<string, unknown>;
        let result: unknown;
        if (op === 'secret_open') {
          pubkey = input.pubkey as string;
          result = { channel_id: ID, expires_at: '2099-01-01T00:00:00Z', url: 'http://127.0.0.1/secrets/x' };
        } else if (op === 'secret_get') result = view();
        else if (op === 'secret_wait') result = { state: 'delivered', expires_at: '2099-01-01T00:00:00Z', sender: 'dummy-sender', names: NAMES, ...(await seal(pubkey, ID, 'dummy-recv', NAMES, VALUES)) };
        else if (op === 'secret_ack') {
          acks.push(input);
          if (refuseAck) {
            res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'x', retryable: false } }));
            return;
          }
          result = { state: 'closed' };
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
      })();
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, acks };
}

/** Every removal of a staged file fails, as on a file system that refuses the unlink after the link. */
function stageUnremovable(): void {
  for (const m of ['unlinkSync', 'rmSync'] as const) {
    const orig = fs[m] as (...a: unknown[]) => unknown;
    vi.spyOn(fs, m).mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p).includes('.brain-stage-')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return orig(p, ...rest);
    }) as never);
  }
}

describe('brain secret request: cleanup fails after the publish', () => {
  for (const refuseAck of [false, true]) {
    it(`reports installed with a warning naming the stage, ack installed, exit ${refuseAck ? 7 : 0}${refuseAck ? ' (ack refused)' : ''}`, async () => {
      const s = await fakeServer(refuseAck);
      const dest = path.join(base, 'a.env');
      stageUnremovable();
      const env = { BRAIN_URL: s.url, BRAIN_TOKEN: 'brn_dummytoken0001', HOME: base };
      const code = await runSecret(['request', '--from', 'dummy-sender', ...NAMES.flatMap((n) => ['--name', n]), '--into', `env:${dest}`, '--ttl', '1m'], env);
      expect([code, err]).toEqual([refuseAck ? 7 : 0, expect.any(String)]);
      expect(out).toBe(`DUMMY_A, DUMMY_B → ${dest} (new, 0600) from dummy-sender\n`);
      expect(fs.readFileSync(dest, 'utf8')).toBe("DUMMY_A='dummy-value-0001'\nDUMMY_B='dummy-value-0002'\n");
      const stage = fs.readdirSync(base).find((f) => f.startsWith('.a.env.brain-stage-'));
      expect(stage).toBeDefined();
      expect(err).toContain(`brain secret: installed, but could not remove ${path.join(base, stage!)}; remove it by hand (a stage is a second name of the installed file)\n`);
      expect(err).not.toContain('nothing was written');
      expect(err).not.toMatch(/retry|try again/i);
      expect(err).not.toContain('dummy-value');
      expect(s.acks).toEqual([{ channel_id: ID, outcome: 'installed', sink: 'env' }]);
    });
  }
});
