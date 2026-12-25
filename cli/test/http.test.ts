import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CliError } from '../src/exit.js';
import { callOp, classify, REDIRECT_MESSAGE } from '../src/http.js';
import { VERSION } from '../src/version.js';

const envelope = (body: unknown) => JSON.stringify(body);
const err = (code: string, retryable = false) => envelope({ ok: false, error: { code, message: `m-${code}`, retryable } });

function exitOf(status: number, text: string): number {
  const r = classify(status, text);
  return r instanceof CliError ? r.exitCode : 0;
}

describe('classify: HTTP answer → exit code', () => {
  it('maps statuses and envelopes', () => {
    expect(exitOf(200, envelope({ ok: true, result: { a: 1 } }))).toBe(0);
    for (const s of [300, 301, 302, 303, 307, 308]) expect(exitOf(s, '')).toBe(3);
    expect(exitOf(401, err('unauthenticated'))).toBe(3);
    expect(exitOf(401, '<html>login</html>')).toBe(3);
    expect(exitOf(403, '<html>blocked</html>')).toBe(3);
    expect(exitOf(429, err('rate_limited', true))).toBe(4);
    expect(exitOf(500, err('internal', true))).toBe(4);
    expect(exitOf(502, 'Bad gateway')).toBe(4);
    expect(exitOf(503, '')).toBe(4);
    expect(exitOf(200, '<html>not brain</html>')).toBe(4);
    expect(exitOf(200, envelope({ ok: false }))).toBe(4);
    expect(exitOf(404, err('not_found'))).toBe(1);
    expect(exitOf(400, err('invalid_input'))).toBe(1);
    expect(exitOf(403, err('forbidden'))).toBe(1);
    expect(exitOf(409, err('conflict', true))).toBe(4);
  });

  it('never quotes a non-JSON body (JSON.parse messages quote their input)', () => {
    const r = classify(200, '{"secret-looking": brn_dummy-body}');
    expect(r).toBeInstanceOf(CliError);
    expect((r as CliError).message).not.toContain('brn_dummy');
  });

  it('429 says how long to wait: details first, then Retry-After, else the general text; nothing else of the server', () => {
    const limited = (seconds?: unknown) => envelope({ ok: false, error: { code: 'rate_limited', message: 'm-server', retryable: true, details: { retry_after_seconds: seconds } } });
    const says = (status: number, text: string, header: string | null = null) => {
      const r = classify(status, text, header) as CliError;
      expect(r.exitCode).toBe(4);
      return r.message;
    };
    const wait = (s: number) => `Too many requests. Wait ${s} s, then run the command again.`;
    expect(says(429, limited(12), '30')).toBe(wait(12));
    expect(says(429, limited(), '30')).toBe(wait(30));
    expect(says(429, '<html>slow down</html>', '30')).toBe(wait(30));
    const general = 'The server is busy or failing (HTTP 429); try again later.';
    for (const bad of [undefined, '12', 0, -1, 1.5]) expect(says(429, limited(bad)), String(bad)).toBe(general);
    for (const bad of ['Fri, 25 Dec 2026 10:00:00 GMT', '0', 'soon', '-5']) expect(says(429, '', bad), bad).toBe(general);
    expect(says(503, limited(12), '30')).toBe('The server is busy or failing (HTTP 503); try again later.');
  });

  it('a redirect has the fixed message', () => {
    expect((classify(302, '') as CliError).message).toBe(REDIRECT_MESSAGE);
  });
});

describe('callOp', () => {
  let servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    servers = [];
  });

  async function serve(handler: http.RequestListener): Promise<string> {
    const s = http.createServer(handler);
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it('POSTs to /api/v1/ops/{op} with the client header, bearer and extra headers', async () => {
    let seen: http.IncomingHttpHeaders = {};
    let url = '';
    const origin = await serve((req, res) => {
      seen = req.headers;
      url = req.url ?? '';
      res.setHeader('content-type', 'application/json');
      res.end(envelope({ ok: true, result: { hello: 'world' } }));
    });
    const r = await callOp({ origin, token: 'brn_dummy', headers: { 'X-Gw': 'gw' } }, 'whoami', {});
    expect(r.result).toEqual({ hello: 'world' });
    expect(url).toBe('/api/v1/ops/whoami');
    expect(seen['x-brain-client']).toBe(`cli/${VERSION}`);
    expect(seen.authorization).toBe('Bearer brn_dummy');
    expect(seen['x-gw']).toBe('gw');
  });

  it('does not follow a redirect (exit 3) and does not reach its target', async () => {
    let reached = 0;
    const target = await serve((_req, res) => {
      reached++;
      res.end(envelope({ ok: true, result: {} }));
    });
    const origin = await serve((_req, res) => {
      res.writeHead(307, { location: `${target}/api/v1/ops/whoami` });
      res.end();
    });
    const e = await callOp({ origin, token: 'brn_dummy', headers: {} }, 'whoami', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exitCode).toBe(3);
    expect((e as CliError).message).not.toContain(target);
    expect(reached).toBe(0);
  });

  it('reads Retry-After from the answer', async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(429, { 'retry-after': '7' });
      res.end('busy');
    });
    const e = await callOp({ origin, token: 'brn_dummy', headers: {} }, 'whoami', {}).catch((x: unknown) => x);
    expect((e as CliError).message).toBe('Too many requests. Wait 7 s, then run the command again.');
  });

  it('times out with exit 4', async () => {
    const origin = await serve(() => {
      // never answers
    });
    const e = await callOp({ origin, token: 'brn_dummy', headers: {} }, 'whoami', {}, { timeoutMs: 300 }).catch((x: unknown) => x);
    expect((e as CliError).exitCode).toBe(4);
    expect((e as CliError).message).toContain('No answer');
  });
});
