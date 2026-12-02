// Webhooks were removed in contract 1.17. The five admin_webhook_* operations stay registered with their
// v1 schemas, are not advertised (MCP tools/list, OpenAPI) and answer `gone` (410, not retryable) for an
// admin over REST and MCP, whatever the input. For a caller without the admin capability they stay invisible
// (not_found, as before). Nothing writes the webhook queue any more.
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readOpNames } from '../../src/app.js';
import { runJanitor } from '../../src/core/janitor.js';
import { getOp } from '../../src/ops/registry.js';
import { deleteOutboxForDoc } from '../../src/store/janitor.js';
import { ADAPTERS } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const GONE_MESSAGE = 'Webhooks were removed (contract 1.17). Wake-ups: GET /api/v1/inbox?wait=… (inbox-poll.sh) or handoff_wait.';

/** A v1-valid input for each operation, and an invalid one: both answer `gone`. */
const CALLS: [op: string, input: Record<string, unknown>][] = [
  ['admin_webhook_create', { url: 'https://hooks.example/x', request_id: 'r-create' }],
  ['admin_webhook_update', { id: 'w_0000000000000000', enabled: false, request_id: 'r-update' }],
  ['admin_webhook_delete', { id: 'w_0000000000000000', request_id: 'r-delete' }],
  ['admin_webhook_list', {}],
  ['admin_webhook_test', { id: 'w_0000000000000000' }],
];
const NAMES = CALLS.map(([op]) => op);

let h: Harness;
let w: World;

beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.close();
});

describe('admin_webhook_* stay registered with their schemas', () => {
  it('each operation is in the registry and marked removed', () => {
    for (const name of NAMES) expect(getOp(name)?.removed, name).toBe(true);
  });
});

describe.each(ADAPTERS)('admin_webhook_* answer gone via %s', (adapter) => {
  beforeEach(() => {
    w = buildWorld(h, adapter);
  });

  it('an admin gets gone (410, not retryable) for valid and invalid input; nothing is written', async () => {
    const alice = w.client('alice');
    for (const [op, input] of CALLS) {
      for (const args of [input, { bogus: 1 }]) {
        const r = await alice.raw(op, args);
        expect(r.body, op).toEqual({ ok: false, error: { code: 'gone', message: GONE_MESSAGE, retryable: false } });
        if (adapter === 'rest') expect(r.status, op).toBe(410);
      }
    }
    // A write afterwards: the webhook queue stays empty.
    await alice.call('write', { space: 'recipes', path: 'after-removal.md', content: 'x', message: 'after removal' });
    const n = (h.core.db.prepare('SELECT count(*) AS n FROM webhook_outbox').get() as { n: number }).n;
    expect(n).toBe(0);
    const audited = h.core.db.prepare("SELECT DISTINCT outcome FROM audit WHERE op LIKE 'admin_webhook_%'").all() as { outcome: string }[];
    expect(audited).toEqual([{ outcome: 'gone' }]);
  });

  it('a caller without the admin capability still gets not_found (the operations stay invisible)', async () => {
    const bot = w.client('alphabot');
    for (const [op, input] of CALLS) {
      const r = await bot.raw(op, input);
      expect(r.body.ok, op).toBe(false);
      if (!r.body.ok) expect(r.body.error.code, op).toBe('not_found');
    }
  });
});

describe('admin_webhook_* are not advertised', () => {
  it('absent from MCP tools/list for an admin; the MCP call answers gone with isError', async () => {
    w = buildWorld(h, 'mcp');
    const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp/v1`), {
      requestInit: { headers: { authorization: `Bearer ${w.tokens.alice}` } },
    });
    const c = new SdkClient({ name: 'brain-test', version: '0.0.0' });
    await c.connect(transport);
    try {
      const names = (await c.listTools()).tools.map((t) => t.name);
      expect(names).toContain('admin_purge');
      for (const n of NAMES) expect(names).not.toContain(n);
      const r = (await c.callTool({ name: 'admin_webhook_list', arguments: {} })) as CallToolResult;
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toEqual({ error: { code: 'gone', message: GONE_MESSAGE, retryable: false } });
      expect(r.content).toEqual([{ type: 'text', text: `ERROR gone: ${GONE_MESSAGE}` }]);
    } finally {
      await c.close();
    }
  });

  it('absent from OpenAPI for an admin; gone is a documented error code', async () => {
    w = buildWorld(h, 'rest');
    const res = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${w.tokens.alice}` } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('/api/v1/ops/admin_purge');
    for (const n of NAMES) expect(text).not.toContain(n);
    expect(text).toContain('"gone"');
  });
});

describe('legacy webhook queue rows', () => {
  it('document purge removes rows about the document in any state; the janitor empties the queue', async () => {
    const db = h.core.db;
    db.prepare("INSERT INTO webhooks (id, url, secret, created_at) VALUES ('w_legacy', 'https://hooks.example/x', 's', 0)").run();
    const add = (payload: unknown, delivered: number | null) =>
      db.prepare('INSERT INTO webhook_outbox (webhook_id, payload, next_attempt_at, delivered_at) VALUES (?, ?, 0, ?)').run('w_legacy', JSON.stringify(payload), delivered);
    add({ doc: { id: 'D1', path: 'secret/path.md' } }, null);
    add({ doc: { id: 'D1', path: 'secret/path.md' } }, 5);
    add({ proposal: { doc_id: 'D1', path: 'secret/path.md' } }, null);
    add({ doc: { id: 'D2', path: 'other.md' } }, 5);
    const count = () => (db.prepare('SELECT count(*) AS n FROM webhook_outbox').get() as { n: number }).n;
    deleteOutboxForDoc(db, 'D1');
    expect(count()).toBe(1);
    const report = runJanitor(h.core, { readOps: readOpNames() });
    expect(report.outbox).toBe(1);
    expect(count()).toBe(0);
    expect((db.prepare('SELECT count(*) AS n FROM webhooks').get() as { n: number }).n).toBe(1);
  });
});
