// The tool list follows the role (contract 1.18): agents without the admin capability see the agent core,
// admin-capable principals and people everything their role allows. Since 1.20 the list is also what may be called (closed-set.test.ts). The per-token profile of 1.15-1.17
// is gone; its inputs are accepted and ignored.
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CORE_TOOLS } from '../../src/ops/orient.js';
import { listOps } from '../../src/ops/registry.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const CORE = [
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
/** handoff_recipients is REST only: MCP never lists it. */
const CORE_MCP = CORE.filter((n) => n !== 'handoff_recipients');
const WRITE_OPS = ['write', 'edit', 'move', 'delete', 'revert'];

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

/** Every operation MCP may list to a superadmin: not removed, not deprecated. */
const allMcp = () =>
  listOps()
    .filter((o) => o.expose.includes('mcp') && o.removed !== true)
    .map((o) => o.name)
    .sort();

describe('tool list from the role', () => {
  it('CORE_TOOLS: the 11 lean tools plus move, delete, history, revert, profile_get, profile_update, whoami, handoff_recipients', () => {
    expect([...CORE_TOOLS].sort()).toEqual(CORE);
  });

  it('a writer agent sees the core; whatever its token was issued with', async () => {
    expect(await toolNames(w.tokens.alphabot)).toEqual(CORE_MCP);
    // A token marked lean or full before 1.18 lists the same.
    h.core.db.prepare("UPDATE tokens SET tool_profile = 'lean' WHERE id = ?").run(w.tokenIds.alphabot);
    expect(await toolNames(w.tokens.alphabot)).toEqual(CORE_MCP);
    const { token } = await w.client('alice').call<{ token: string }>('admin_token_issue', { principal: 'alphabot', profile: 'full' });
    expect(await toolNames(token)).toEqual(CORE_MCP);
  });

  it('operations outside the core are not callable by name (1.20): they answer like an unknown tool', async () => {
    const c = await sdk(w.tokens.alphabot);
    const unknown = JSON.stringify(((await c.callTool({ name: 'no_such_tool', arguments: {} })) as CallToolResult).content);
    expect((await c.callTool({ name: 'whoami', arguments: {} })).isError).toBeFalsy();
    for (const [name, args] of [
      ['spaces', {}],
      ['restore', { id: '01JZZZZZZZZZZZZZZZZZZZZZZZ' }],
    ] as const) {
      const r = (await c.callTool({ name, arguments: args })) as CallToolResult;
      expect(r.isError, name).toBe(true);
      expect(JSON.stringify(r.content), name).toBe(unknown);
    }
  });

  it('people and admin-capable agents see everything their role allows', async () => {
    expect(allMcp()).toHaveLength(62);
    expect(await toolNames(w.tokens.alice)).toEqual(allMcp());
    h.core.db.prepare('UPDATE principals SET can_admin = 1 WHERE id = ?').run(w.principals.betabot.id);
    const betabot = await toolNames(w.tokens.betabot);
    expect(betabot).toContain('admin_token_issue');
    expect(betabot).toContain('proposal_list');
    expect(betabot).toContain('restore');
    expect(betabot.length).toBeGreaterThan(CORE.length);
  });

  it('a read-only agent sees the core without write and mail tools', async () => {
    const out = await w
      .client('alice')
      .call<{ token: string }>('admin_agent_connect', { name: 'reader-bot', owner: 'alice', harness: 'claude-code', spaces: [{ space: 'proj-alpha', role: 'read' }] });
    const names = await toolNames(out.token);
    expect(names).toEqual(['activity', 'history', 'list', 'profile_get', 'profile_update', 'read', 'search', 'start_here', 'whoami']);
  });

  it('a Guest (messages only in the inbox space, read elsewhere) gets no write tools', async () => {
    const alice = w.client('alice');
    await alice.call('admin_principal_create', { name: 'guesty', kind: 'agent', trust: 'trusted' });
    await alice.call('admin_grant_set', { space: 'handoff', scope: 'space', subject: { type: 'principal', name: 'guesty' }, role: 'guest' });
    const { token } = await alice.call<{ token: string }>('admin_token_issue', { principal: 'guesty' });
    const names = await toolNames(token);
    for (const op of WRITE_OPS) expect(names).not.toContain(op);
    expect(names).toContain('handoff_send');
  });

  it('an external agent (messages only) keeps its own surface: no write tools', async () => {
    const out = await w
      .client('alice')
      .call<{ token: string }>('admin_agent_connect', { name: 'ext-bot', outside: 'Carol', harness: 'generic', spaces: [{ space: 'handoff', role: 'guest' }] });
    expect(await toolNames(out.token)).toEqual(['handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'profile_get', 'profile_update', 'read', 'start_here', 'whoami']);
  });
});

describe('the profile knob is gone', () => {
  it('admin_token_issue and admin_agent_connect accept profile and ignore it; token views carry no profile', async () => {
    const alice = w.client('alice');
    const a = await alice.call<{ token: string; info: Record<string, unknown> }>('admin_token_issue', { principal: 'alphabot', profile: 'lean' });
    expect(a.info).not.toHaveProperty('profile');
    const b = await alice.call<{ token: string; info: Record<string, unknown> }>('admin_agent_connect', {
      name: 'full-bot',
      owner: 'alice',
      harness: 'claude-code',
      spaces: [{ space: 'proj-alpha', role: 'write' }],
      profile: 'full',
    });
    expect(b.info).not.toHaveProperty('profile');
    expect(await toolNames(b.token)).toEqual(CORE_MCP.filter((n) => !n.startsWith('handoff_')));
    const { tokens } = await alice.call<{ tokens: Record<string, unknown>[] }>('admin_token_list', {});
    for (const t of tokens) expect(t).not.toHaveProperty('profile');
    await expect(alice.call('admin_token_issue', { principal: 'alphabot', profile: 'tiny' })).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('admin_token_profile_set is unlisted and, since 0.4.0, answers gone; tool lists are unchanged by it', async () => {
    expect(await toolNames(w.tokens.alice)).not.toContain('admin_token_profile_set');
    const id = w.tokenIds.alphabot;
    await expect(w.client('alice').call('admin_token_profile_set', { token_id: id, profile: 'full' })).rejects.toMatchObject({ code: 'gone' });
    expect(await toolNames(w.tokens.alphabot)).toEqual(CORE_MCP);
    // Still an admin operation: a plain agent gets not_found.
    await expect(w.client('alphabot').call('admin_token_profile_set', { token_id: id, profile: 'lean' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('audit rows no longer carry a profile', async () => {
    await w.client('alphabot').call('whoami');
    const row = h.core.db.prepare("SELECT detail FROM audit WHERE op = 'whoami' ORDER BY id DESC LIMIT 1").get() as { detail: string | null };
    expect(JSON.parse(row.detail ?? '{}')).not.toHaveProperty('profile');
  });
});
