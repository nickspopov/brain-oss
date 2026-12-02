// Per-token tool profile (contract 1.15): `lean` narrows MCP tools/list to the agent core; `full` is
// today's list. The profile is listing only: every operation the role allows stays callable by name.
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LEAN_TOOLS } from '../../src/ops/orient.js';
import { listOps } from '../../src/ops/registry.js';
import { ApiError } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

/** Today's full list for a plain writer agent (alphabot), unchanged by this step. */
const WRITER_FULL = [
  'activity',
  'changes',
  'delete',
  'diff',
  'edit',
  'export',
  'handoff_ack',
  'handoff_inbox',
  'handoff_send',
  'handoff_wait',
  'history',
  'list',
  'move',
  'profile_get',
  'profile_update',
  'proposal_decide',
  'proposal_get',
  'proposal_list',
  'proposal_withdraw',
  'propose',
  'read',
  'restore',
  'revert',
  'search',
  'spaces',
  'start_here',
  'whoami',
  'write',
];
const LEAN = [
  'activity',
  'edit',
  'handoff_ack',
  'handoff_inbox',
  'handoff_send',
  'handoff_wait',
  'list',
  'read',
  'search',
  'start_here',
  'write',
];

interface TokenInfo {
  id: string;
  principal: string;
  prefix: string;
  profile: 'full' | 'lean';
}

let h: Harness;
let w: World;
const open: SdkClient[] = [];

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
});
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
  await h.close();
});

async function sdk(token: string): Promise<SdkClient> {
  const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp/v1`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const client = new SdkClient({ name: 'brain-test', version: '0.0.0' });
  await client.connect(transport);
  open.push(client);
  return client;
}

const toolNames = async (token: string): Promise<string[]> => (await (await sdk(token)).listTools()).tools.map((t) => t.name).sort();

async function issue(principal: string, extra: Record<string, unknown> = {}): Promise<{ token: string; info: TokenInfo }> {
  return w.client('alice').call<{ token: string; info: TokenInfo }>('admin_token_issue', { principal, ...extra });
}

describe('tool profile: listing', () => {
  it('LEAN_TOOLS is exactly the 11 tools of the design', () => {
    expect([...LEAN_TOOLS].sort()).toEqual(LEAN);
  });

  it('existing tokens are full: the writer and admin lists are unchanged', async () => {
    const { tokens } = await w.client('alice').call<{ tokens: TokenInfo[] }>('admin_token_list', {});
    expect(tokens.length).toBeGreaterThan(0);
    for (const t of tokens) expect(t.profile).toBe('full');
    expect(await toolNames(w.tokens.alphabot)).toEqual(WRITER_FULL);
    // The admin list: every MCP operation (today's 65 plus admin_token_profile_set, curation_unsorted_list,
    // admin_home_space_create) except the five admin_webhook_* removed in 1.17.
    const all = listOps()
      .filter((o) => o.expose.includes('mcp') && o.removed !== true)
      .map((o) => o.name)
      .sort();
    expect(all).toHaveLength(63);
    expect(await toolNames(w.tokens.alice)).toEqual(all);
  });

  it('a new agent token defaults to lean: tools/list is the 11, other operations stay callable', async () => {
    const { token, info } = await issue('alphabot');
    expect(info.profile).toBe('lean');
    expect(await toolNames(token)).toEqual(LEAN);
    const c = await sdk(token);
    const wr = (await c.callTool({ name: 'write', arguments: { space: 'proj-alpha', path: 'lean.md', content: '# Lean\n', message: 'lean write' } })) as CallToolResult;
    expect(wr.isError, JSON.stringify(wr.content)).toBeFalsy();
    for (const [name, args] of [
      ['history', { space: 'proj-alpha', path: 'lean.md' }],
      ['whoami', {}],
      ['spaces', {}],
    ] as const) {
      const r = (await c.callTool({ name, arguments: args })) as CallToolResult;
      expect(r.isError, `${name}: ${JSON.stringify(r.content)}`).toBeFalsy();
    }
    // The old full token of the same agent keeps its list.
    expect(await toolNames(w.tokens.alphabot)).toEqual(WRITER_FULL);
  });

  it('lean is intersected with what the caller may use: a read-only agent gets no write or handoff tools', async () => {
    const out = await w
      .client('alice')
      .call<{ token: string; info: TokenInfo }>('admin_agent_connect', { name: 'reader-bot', owner: 'alice', harness: 'claude-code', spaces: [{ space: 'proj-alpha', role: 'read' }] });
    expect(out.info.profile).toBe('lean');
    const lean = await toolNames(out.token);
    await w.client('alice').call('admin_token_profile_set', { token_id: out.info.id, profile: 'full' });
    const full = await toolNames(out.token);
    expect(lean).toEqual(full.filter((n) => LEAN_TOOLS.has(n)));
    expect(lean).not.toContain('write');
    expect(lean).toContain('read');
  });

  it('defaults: full for humans and admin-capable agents; an explicit profile wins', async () => {
    expect((await issue('alice')).info.profile).toBe('full');
    h.core.db.prepare('UPDATE principals SET can_admin = 1 WHERE id = ?').run(w.principals.betabot.id);
    expect((await issue('betabot')).info.profile).toBe('full');
    expect((await issue('alphabot', { profile: 'full' })).info.profile).toBe('full');
    expect((await issue('alice', { profile: 'lean' })).info.profile).toBe('lean');
    const connected = await w
      .client('alice')
      .call<{ info: TokenInfo }>('admin_agent_connect', { name: 'full-bot', owner: 'alice', harness: 'claude-code', spaces: [], profile: 'full' });
    expect(connected.info.profile).toBe('full');
    await expect(issue('alphabot', { profile: 'tiny' })).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('admin_token_profile_set', () => {
  it('switches an existing token, takes effect on the next request, is audited', async () => {
    const id = w.tokenIds.alphabot;
    const r = await w.client('alice').call<{ token: TokenInfo }>('admin_token_profile_set', { token_id: id, profile: 'lean' });
    expect(r.token).toMatchObject({ id, principal: 'alphabot', profile: 'lean' });
    expect(await toolNames(w.tokens.alphabot)).toEqual(LEAN);
    const { tokens } = await w.client('alice').call<{ tokens: TokenInfo[] }>('admin_token_list', { principal: 'alphabot' });
    expect(tokens.find((t) => t.id === id)?.profile).toBe('lean');
    const row = h.core.db.prepare("SELECT * FROM audit WHERE op = 'admin_token_profile_set' AND outcome = 'ok'").get() as { principal_id: string; detail: string };
    expect(row.principal_id).toBe(w.principals.alice.id);
    expect(JSON.parse(row.detail)).toMatchObject({ input: { token_id: id, profile: 'lean' }, result: { token: { id, profile: 'lean' } } });
    await w.client('alice').call('admin_token_profile_set', { token_id: id, profile: 'full' });
    expect(await toolNames(w.tokens.alphabot)).toEqual(WRITER_FULL);
  });

  it('is an admin operation: invisible to a plain agent; an unknown token is not_found', async () => {
    const err = await w
      .client('alphabot')
      .call('admin_token_profile_set', { token_id: w.tokenIds.alphabot, profile: 'lean' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'not_found' });
    await expect(w.client('alice').call('admin_token_profile_set', { token_id: 'nope', profile: 'lean' })).rejects.toMatchObject({ code: 'not_found' });
  });
});
