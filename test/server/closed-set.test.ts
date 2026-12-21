// Contract 1.20: what is not in the caller's tool set is not callable. One function (callerOps) decides the set;
// MCP tools/list, MCP tools/call (HTTP and the stdio proxy) and REST /api/v1/ops/<op> all follow it. A call
// outside the set answers exactly like an unknown operation (not_found) and is audited under its name.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CORE_TOOLS } from '../../src/ops/orient.js';
import { connectAgent, textOf, tool, type Connected } from '../helpers/clients/sdk.js';
import { makeClient } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { SECRET_REST_OPS } from '../helpers/secret-ops.js';

/** Operations a plain agent could call by name before 1.20 and no longer can. */
const OUTSIDE = ['spaces', 'diff', 'changes', 'export', 'propose', 'restore', 'proposal_list'];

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

const refusals = (op: string, principal: string) =>
  (h.core.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE op = ? AND outcome = 'not_found' AND principal_id = ?").get(op, principal) as { n: number }).n;

describe.each(['http', 'stdio'] as const)('MCP over %s', (transport) => {
  async function agent(token: string): Promise<Connected> {
    const c = await connectAgent(h, token, transport);
    open.push(c);
    return c;
  }

  it('a plain agent: outside the list answers like an unknown tool and is audited; listed tools work', async () => {
    const { client } = await agent(w.tokens.alphabot);
    const listed = (await client.listTools()).tools.map((t) => t.name);
    const unknown = await tool(client, 'no_such_tool');
    expect(unknown.isError).toBe(true);
    for (const op of OUTSIDE) {
      expect(listed).not.toContain(op);
      const r = await tool(client, op, {});
      expect(r.isError, op).toBe(true);
      expect(textOf(r), op).toBe(textOf(unknown));
      expect(refusals(op, w.principals.alphabot.id), op).toBe(1);
    }
    for (const op of ['whoami', 'start_here']) {
      expect(listed).toContain(op);
      expect((await tool(client, op)).isError, op).toBeFalsy();
    }
  });

  it('an admin keeps the full set', async () => {
    const { client } = await agent(w.tokens.alice);
    for (const op of ['spaces', 'changes', 'proposal_list', 'admin_principal_list']) {
      expect((await tool(client, op, {})).isError, op).toBeFalsy();
    }
  });
});

describe('REST', () => {
  it('a plain agent: outside the set is the unknown-operation answer, audited; the set works', async () => {
    const c = w.client('alphabot');
    const unknown = await c.raw('no_such_op', {});
    expect(unknown.status).toBe(404);
    for (const op of OUTSIDE) {
      const r = await c.raw(op, {});
      expect({ status: r.status, body: r.body }, op).toEqual({ status: unknown.status, body: unknown.body });
      expect(refusals(op, w.principals.alphabot.id), op).toBe(1);
    }
    for (const op of ['whoami', 'start_here', 'handoff_recipients', 'profile_get']) {
      const r = await c.raw(op, {});
      expect(r.body.ok, `${op}: ${r.text}`).toBe(true);
    }
  });

  it('OpenAPI lists exactly the set (REST-exposed core, plus the secret channel ops of 1.25)', async () => {
    const res = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${w.tokens.alphabot}` } });
    const doc = (await res.json()) as { paths: Record<string, unknown> };
    const ops = Object.keys(doc.paths)
      .filter((p) => p.startsWith('/api/v1/ops/'))
      .map((p) => p.slice('/api/v1/ops/'.length))
      .sort();
    expect(ops).toEqual([...CORE_TOOLS, ...SECRET_REST_OPS].sort());
  });

  it('the inbox route and byte routes are not operations: GET /api/v1/inbox still answers an agent', async () => {
    const res = await fetch(`${h.url}/api/v1/inbox`, { headers: { authorization: `Bearer ${w.tokens.alphabot}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('waiting');
  });

  it('admin-capable agents and people get everything usable', async () => {
    h.core.db.prepare('UPDATE principals SET can_admin = 1 WHERE id = ?').run(w.principals.betabot.id);
    for (const who of ['alice', 'betabot'] as const) {
      for (const op of ['spaces', 'changes', 'proposal_list']) {
        const r = await w.client(who).raw(op, {});
        expect(r.body.ok, `${who} ${op}: ${r.text}`).toBe(true);
      }
    }
  });

  it('an external agent keeps its own narrow set', async () => {
    const out = await w
      .client('alice')
      .call<{ token: string }>('admin_agent_connect', { name: 'ext-bot', outside: 'Carol', harness: 'generic', spaces: [{ space: 'handoff', role: 'guest' }] });
    const ext = makeClient('rest', h, out.token);
    expect((await ext.raw('whoami', {})).body.ok).toBe(true);
    for (const op of ['list', 'search', 'write', 'history', 'changes']) {
      const r = await ext.raw(op, {});
      expect(r.status, op).toBe(404);
      expect(r.body.ok, op).toBe(false);
    }
  });

  it('admin_token_profile_set is gone (410) for admins, unknown for agents', async () => {
    await expect(w.client('alice').call('admin_token_profile_set', { token_id: w.tokenIds.alphabot, profile: 'lean' })).rejects.toMatchObject({ code: 'gone' });
    await expect(w.client('alphabot').call('admin_token_profile_set', { token_id: w.tokenIds.alphabot })).rejects.toMatchObject({ code: 'not_found' });
  });
});
