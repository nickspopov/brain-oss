// Transfer capacity (design media.md, Astra R1 blocker 3): upload bodies are reserved from Content-Length after
// authentication and before any body byte is read; body streams are capped per principal and globally. Requests here
// send headers only and never the body: an answer that needs the body would never come, and the request times out.
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { TransferLimits } from '../../src/adapters/http/transfer.js';
import type { WriteResult } from '../helpers/api.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
const open: http.ClientRequest[] = [];

async function start(transfer?: Partial<TransferLimits>, env?: Record<string, string>) {
  h = await startHarness({ ...(transfer ? { transfer } : {}), ...(env ? { env } : {}) });
  w = buildWorld(h, 'rest');
}
afterEach(async () => {
  for (const r of open.splice(0)) r.destroy();
  await until(() => h.app.transfer.uploads.inUse().slots === 0 && h.app.transfer.streams.inUse().slots === 0, 'all released');
  expect(h.auditedCalls()).toBe(h.opCalls());
  await h.close();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Sent {
  req: http.ClientRequest;
  /** The answer, if the server gives one without the body. */
  answer: Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; ms: number }>;
  /** The connection closed (by either side). */
  closed: Promise<void>;
}

/** A PUT whose headers are sent and whose body is never written (and the request never ended). */
function headersOnly(token: string, path: string, headers: Record<string, string>): Sent {
  const started = performance.now();
  const req = http.request(`${h.url}/api/v1/files/shared/${path}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', ...headers },
  });
  open.push(req);
  req.on('error', () => {});
  const answer = new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; ms: number }>((resolve) => {
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body, ms: performance.now() - started }));
    });
  });
  const closed = new Promise<void>((resolve) => req.on('close', () => resolve()));
  req.flushHeaders();
  return { req, answer, closed };
}

/** The answer, or a failure if none comes in time (a server waiting for the body). */
async function answered(s: Sent, ms = 3000) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('no answer without the body')), ms)));
  try {
    return await Promise.race([s.answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const put = (token: string, path: string, body: Buffer) =>
  fetch(`${h.url}/api/v1/files/shared/${path}`, { method: 'PUT', headers: { authorization: `Bearer ${token}` }, body });

describe('uploads: decided from the headers, before the body', () => {
  it('Content-Length is required (chunked is refused at once, audited as invalid_input)', async () => {
    await start();
    const s = headersOnly(w.tokens['alice-helper'], 'a.bin', { 'transfer-encoding': 'chunked' });
    s.req.write('5\r\nhello\r\n');
    const a = await answered(s);
    expect(a.status).toBe(400);
    expect(JSON.parse(a.body)).toMatchObject({ ok: false, error: { code: 'invalid_input', details: { issues: [{ path: 'content-length' }] } } });
    const row = h.core.db.prepare("SELECT outcome FROM audit WHERE op = 'file_upload' ORDER BY id DESC LIMIT 1").get() as { outcome: string };
    expect(row.outcome).toBe('invalid_input');
  });

  it('a declared size above the file limit is too_large without reading it', async () => {
    await start();
    const a = await answered(headersOnly(w.tokens['alice-helper'], 'big.bin', { 'content-length': String(h.config.limits.maxFileBytes + 1) }));
    expect(a.status).toBe(413);
    expect(JSON.parse(a.body)).toMatchObject({ error: { code: 'too_large', details: { limit: h.config.limits.maxFileBytes } } });
  });

  it('two uploads per principal in flight; the third is rate_limited at once; aborting releases the reservations', async () => {
    await start();
    const token = w.tokens['alice-helper'];
    const held = [headersOnly(token, 'h1.bin', { 'content-length': '1000' }), headersOnly(token, 'h2.bin', { 'content-length': '1000' })];
    await until(() => h.app.transfer.uploads.inUse().slots === 2, 'two uploads admitted');
    const third = await answered(headersOnly(token, 'h3.bin', { 'content-length': '1000' }));
    expect(third.status).toBe(429);
    expect(third.ms).toBeLessThan(2000);
    expect(third.headers['retry-after']).toBe('1');
    expect(JSON.parse(third.body)).toMatchObject({ ok: false, error: { code: 'rate_limited', details: { retry_after_ms: 1000 } } });
    // Another principal is not held up by alice-helper's uploads.
    expect((await put(w.tokens['alice-assistant'], 'other.bin', Buffer.from('other'))).status).toBe(200);
    // The client goes away mid-upload: each reservation is released once.
    for (const s of held) s.req.destroy();
    await until(() => h.app.transfer.uploads.inUse().slots === 0, 'aborted uploads released');
    expect(h.app.transfer.uploads.inUse().units).toBe(0);
    expect((await put(token, 'after.bin', Buffer.from('after'))).status).toBe(200);
    expect(h.app.transfer.uploads.inUse()).toEqual({ units: 0, slots: 0 });
  });

  it('the process budget (BRAIN_UPLOAD_INFLIGHT_MB) is reserved from Content-Length across principals', async () => {
    await start({ uploadInflightBytes: 1000 });
    const held = headersOnly(w.tokens['alice-helper'], 'h1.bin', { 'content-length': '800' });
    await until(() => h.app.transfer.uploads.inUse().units === 800, 'first upload admitted');
    const over = await answered(headersOnly(w.tokens['alice-assistant'], 'h2.bin', { 'content-length': '300' }));
    expect(over.status).toBe(429);
    expect((await put(w.tokens['alice-assistant'], 'small.bin', Buffer.alloc(150, 1))).status).toBe(200);
    held.req.destroy();
    await until(() => h.app.transfer.uploads.inUse().units === 0, 'released');
  });

  it('a body that does not arrive in time loses its socket and its reservation', async () => {
    await start({ uploadBodyMs: 300 });
    const s = headersOnly(w.tokens['alice-helper'], 'slow.bin', { 'content-length': '1000' });
    s.req.write(Buffer.alloc(10));
    let answeredAtAll = false;
    void s.answer.then(() => (answeredAtAll = true));
    await Promise.race([s.closed, new Promise((_, reject) => setTimeout(() => reject(new Error('socket not destroyed')), 5000))]);
    expect(answeredAtAll).toBe(false);
    await until(() => h.app.transfer.uploads.inUse().slots === 0, 'released after the deadline');
  });

  it('a complete upload releases its reservation', async () => {
    await start();
    expect((await put(w.tokens['alice-helper'], 'ok.bin', Buffer.from('fine'))).status).toBe(200);
    expect(h.app.transfer.uploads.inUse()).toEqual({ units: 0, slots: 0 });
  });
});

describe('body streams (doc_raw)', () => {
  /** A body large enough that a client that stops reading keeps the response open. */
  const BIG = 16 * 1024 * 1024;

  async function bigFile(): Promise<string> {
    const res = await put(w.tokens['alice-helper'], 'big/movie.bin', Buffer.alloc(BIG, 7));
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: WriteResult }).result.doc!.id;
  }

  /** A GET whose response is paused after the headers: the server's stream stays open. */
  function stalled(token: string, id: string): Promise<{ status: number; req: http.ClientRequest; res: http.IncomingMessage }> {
    return new Promise((resolve, reject) => {
      const req = http.get(`${h.url}/api/v1/docs/${id}/raw`, { headers: { authorization: `Bearer ${token}` } }, (res) => {
        if (res.statusCode === 200) res.pause();
        else res.resume();
        resolve({ status: res.statusCode ?? 0, req, res });
      });
      open.push(req);
      req.on('error', reject);
    });
  }

  it('at most N per principal and M in the process; refused as rate_limited and audited; released on close', async () => {
    await start({ streamsGlobal: 3, streamsPerPrincipal: 2 });
    const id = await bigFile();
    const a1 = await stalled(w.tokens['alice-helper'], id);
    const a2 = await stalled(w.tokens['alice-helper'], id);
    expect([a1.status, a2.status]).toEqual([200, 200]);
    const a3 = await stalled(w.tokens['alice-helper'], id);
    expect(a3.status).toBe(429);
    const b1 = await stalled(w.tokens.alphabot, id);
    expect(b1.status).toBe(200);
    expect(h.app.transfer.streams.inUse().slots).toBe(3);
    // The process is full: another principal is refused too.
    const b2 = await stalled(w.tokens.alphabot, id);
    expect(b2.status).toBe(429);
    const refusals = h.core.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE op = 'doc_raw' AND outcome = 'rate_limited'").get() as { n: number };
    expect(refusals.n).toBe(2);
    a1.req.destroy();
    await until(() => h.app.transfer.streams.inUse().slots === 2, 'closed stream released');
    const b3 = await stalled(w.tokens.alphabot, id);
    expect(b3.status).toBe(200);
  });

  it('an idle stream is destroyed and releases its slot', async () => {
    await start({ streamIdleMs: 300 });
    const id = await bigFile();
    const s = await stalled(w.tokens.alphabot, id);
    expect(s.status).toBe(200);
    expect(h.app.transfer.streams.inUse().slots).toBe(1);
    // The server gives up on the stalled reader: its stream slot is released and the client gets a cut-off body.
    await until(() => h.app.transfer.streams.inUse().slots === 0, 'idle stream released');
    let got = 0;
    s.res.on('data', (c: Buffer) => (got += c.length));
    s.res.on('error', () => {});
    s.res.resume();
    await new Promise<void>((resolve) => s.res.on('close', () => resolve()));
    expect(s.res.complete).toBe(false);
    expect(got).toBeLessThan(BIG);
  });
});
