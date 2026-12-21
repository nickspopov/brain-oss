// Release 0.5.0 (contract 1.23, UI v2): a plain agent's tool names are exactly those of 0.4.1 (contract 1.20) on
// every adapter (spec §9.0.3). The lists below are copied from 0.4.1 and must not follow later changes: the eight
// new operations are people-only REST operations, and no agent gains or loses a name.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectAgent, type Connected } from '../helpers/clients/sdk.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { SECRET_REST_OPS } from '../helpers/secret-ops.js';

/** A plain writer agent's REST tool names in 0.4.1 (the agent core, 19). */
const REST_041 = [
  'activity',
  'delete',
  'edit',
  'handoff_ack',
  'handoff_inbox',
  'handoff_recipients',
  'handoff_send',
  'handoff_wait',
  'history',
  'list',
  'move',
  'profile_get',
  'profile_update',
  'read',
  'revert',
  'search',
  'start_here',
  'whoami',
  'write',
];
/** The same over MCP (HTTP and the stdio proxy) in 0.4.1: handoff_recipients is REST only (18). */
const MCP_041 = REST_041.filter((n) => n !== 'handoff_recipients');
const UI_V2_OPS = ['today', 'space_pin', 'recents', 'digest', 'conversations', 'conversation_get', 'jump', 'catalog'];

let h: Harness;
let w: World;
const open: Connected[] = [];

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
});
afterEach(async () => {
  for (const c of open.splice(0)) await c.client.close();
  await h.close();
});

describe('a plain agent keeps the 0.4.1 tool names (0.5.0, contract 1.23)', () => {
  it.each(['http', 'stdio'] as const)('MCP over %s: the 18 names of 0.4.1', async (transport) => {
    const c = await connectAgent(h, w.tokens.alphabot, transport);
    open.push(c);
    const names = (await c.client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(MCP_041);
  });

  it('REST (OpenAPI): the 19 names of 0.4.1, none of the UI v2 operations', async () => {
    const res = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${w.tokens.alphabot}` } });
    const doc = (await res.json()) as { paths: Record<string, unknown> };
    const ops = Object.keys(doc.paths)
      .filter((p) => p.startsWith('/api/v1/ops/'))
      .map((p) => p.slice('/api/v1/ops/'.length))
      .sort();
    // 1.25: plus the secret channel ops, REST only and in every principal's tool set.
    expect(ops).toEqual([...REST_041, ...SECRET_REST_OPS].sort());
    for (const op of UI_V2_OPS) expect(ops, op).not.toContain(op);
  });
});
