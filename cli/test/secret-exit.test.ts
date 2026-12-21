// Exit-code mapping of `brain secret …`: transport failures are retried until the deadline, then 8 (never the generic
// 4); 401/3xx → 3; an operation's refusal keeps only its code. Plus the process-hardening flag check and --ttl.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpRefused, secretCall } from '../src/secret/client.js';
import { parseTtl } from '../src/secret/commands.js';
import { SecretError } from '../src/secret/exit.js';
import { disableReports, forbiddenFlags } from '../src/secret/harden.js';

let server: http.Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function serve(answers: [number, string][]): Promise<{ url: string; calls: () => number; bodies: string[] }> {
  let n = 0;
  const bodies: string[] = [];
  server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d: Buffer) => (b += d.toString()));
    req.on('end', () => {
      bodies.push(b);
      const [status, body] = answers[Math.min(n++, answers.length - 1)]!;
      res.writeHead(status, { 'content-type': 'application/json' }).end(body);
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls: () => n, bodies };
}

const target = (origin: string) => ({ origin, token: 'brn_dummytoken0001', headers: {} });
const err = (code: string, message: string, retryable = false) => JSON.stringify({ ok: false, error: { code, message, retryable } });
const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

describe('secretCall', () => {
  it('retries 5xx, 429 and retryable errors with the same body, then succeeds', async () => {
    const s = await serve([
      [503, 'busy'],
      [429, err('rate_limited', 'slow down')],
      [500, err('internal', 'x', true)],
      [200, JSON.stringify({ ok: true, result: { state: 'accepted' } })],
    ]);
    expect(await secretCall(target(s.url), 'secret_send', { ct: 'same' }, { until: performance.now() + 20_000 })).toEqual({ state: 'accepted' });
    expect(s.calls()).toBe(4);
    expect(new Set(s.bodies)).toEqual(new Set(['{"ct":"same"}']));
  });

  it('an unreachable server past the deadline is exit 8, not 4', async () => {
    const s = await serve([[200, '{}']]);
    await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    const e = await caught(secretCall(target(s.url), 'secret_wait', {}, { until: performance.now() + 1500 }));
    expect(e).toBeInstanceOf(SecretError);
    expect((e as SecretError).exitCode).toBe(8);
    expect((e as SecretError).message).toBe('channel lost or server unreachable');
  });

  it('401 and 3xx are exit 3; a refusal keeps its code only, never the server message', async () => {
    let s = await serve([[401, err('unauthenticated', 'no')]]);
    expect(((await caught(secretCall(target(s.url), 'secret_get', {}, { until: 0 }))) as SecretError).exitCode).toBe(3);
    await new Promise<void>((r) => server!.close(() => r()));
    s = await serve([[302, '']]);
    expect(((await caught(secretCall(target(s.url), 'secret_get', {}, { until: 0 }))) as SecretError).exitCode).toBe(3);
    await new Promise<void>((r) => server!.close(() => r()));
    s = await serve([[404, err('not_found', 'zqservermessage')]]);
    const e = await caught(secretCall(target(s.url), 'secret_get', {}, { until: performance.now() + 5000 }));
    expect(e).toBeInstanceOf(OpRefused);
    expect((e as OpRefused).code).toBe('not_found');
    expect((e as OpRefused).message).not.toContain('zqservermessage');
    expect(s.calls()).toBe(1);
  });
});

describe('process hardening and arguments', () => {
  it('refuses inspector, heap, CPU, report and profiler flags in execArgv and NODE_OPTIONS', () => {
    for (const f of ['--inspect', '--inspect-brk=9229', '--inspect-port=1', '--debug', '--heapsnapshot-signal=SIGUSR2', '--heapsnapshot-near-heap-limit=1', '--heap-prof', '--cpu-prof', '--prof', '--report-on-signal', '--report-uncaught-exception', '--diagnostic-dir=/x', '--perf-basic-prof']) {
      expect([f, forbiddenFlags([f], undefined).length]).toEqual([f, 1]);
      expect([f, forbiddenFlags([], `--max-old-space-size=100 ${f}`).length]).toEqual([f, 1]);
    }
    expect(forbiddenFlags(['--max-old-space-size=192', '--enable-source-maps', '--process-mode'], '--no-warnings')).toEqual([]);
  });

  it('turns diagnostic reports off', () => {
    process.report.reportOnFatalError = true;
    process.report.reportOnSignal = true;
    process.report.reportOnUncaughtException = true;
    disableReports();
    expect([process.report.reportOnFatalError, process.report.reportOnSignal, process.report.reportOnUncaughtException, process.report.excludeEnv]).toEqual([false, false, false, true]);
  });

  it('--ttl: 60 s to 1 h', () => {
    expect([parseTtl('10m'), parseTtl('90s'), parseTtl('60'), parseTtl('1h')]).toEqual([600, 90, 60, 3600]);
    for (const bad of ['59s', '61m', '2h', '0', '10 m', '-5m', '1.5m', 'm']) expect(() => parseTtl(bad)).toThrow(/--ttl/);
  });
});
