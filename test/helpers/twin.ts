// Twin worlds for the UI v2 differential tests (spec §9.4.1 T1): a second server on a copy of a first one's data, so
// every common row keeps its id; the worlds then differ only in the hidden thing under test. Responses are compared
// as complete public envelopes — status, the headers the API sets, the whole body and every continuation — with only
// cursor values masked (their presence is kept).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client, RawResponse } from './clients/index.js';
import { startHarness, type Harness } from './harness.js';

/**
 * A second server on a copy of `a`'s data directory (database via `VACUUM INTO`, server key and files copied): the
 * same rows with the same ids, the same tokens. `close()` also removes the copy.
 */
export async function cloneHarness(a: Harness, env: Record<string, string> = {}): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-twin-'));
  a.core.db.exec(`VACUUM INTO '${path.join(dir, 'brain.db')}'`);
  for (const f of fs.readdirSync(a.dataDir)) {
    if (!f.startsWith('brain.db')) fs.cpSync(path.join(a.dataDir, f), path.join(dir, f), { recursive: true });
  }
  const h = await startHarness({ env: { ...env, BRAIN_DATA_DIR: dir } });
  const close = h.close.bind(h);
  h.close = async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return h;
}

/** Headers of the connection or the clock, not set by the API. */
const TRANSPORT_HEADERS = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);

/** The complete public envelope of one response; only cursor values are masked. */
export function envelopeOf(r: RawResponse): { status: number; headers: Record<string, string>; body: unknown } {
  const mask = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(mask);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, /cursor$/.test(k) && typeof x === 'string' ? '<cursor>' : mask(x)]));
    }
    return v;
  };
  const headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !TRANSPORT_HEADERS.has(k)).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return { status: r.status, headers, body: mask(JSON.parse(r.text)) };
}

/** The first page and every continuation, each followed with the credential that received the cursor, as envelopes. */
export async function allPageEnvelopes(c: Client, op: string, input: Record<string, unknown>): Promise<ReturnType<typeof envelopeOf>[]> {
  const out: ReturnType<typeof envelopeOf>[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const r = await c.raw(op, cursor === undefined ? input : { ...input, cursor });
    out.push(envelopeOf(r));
    const result = (r.body as { result?: { next_cursor?: unknown } }).result;
    cursor = typeof result?.next_cursor === 'string' ? result.next_cursor : undefined;
    if (cursor === undefined) return out;
  }
  throw new Error(`${op}: more than 100 pages`);
}
