// BRAIN_OWNER: agent-facing texts (MCP tools, OpenAPI, agents.md, llms.txt, connect guide) name the owner
// when it is configured and read neutrally when it is not; no placeholder leaks.
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
const open: SdkClient[] = [];

afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
  await h.close();
});

async function start(env: Record<string, string> = {}) {
  h = await startHarness({ env });
  w = buildWorld(h, 'mcp');
}

async function texts() {
  const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp/v1`), {
    requestInit: { headers: { authorization: `Bearer ${w.tokens.alphabot}` } },
  });
  const client = new SdkClient({ name: 'brain-test', version: '0.0.0' });
  await client.connect(transport);
  open.push(client);
  const { tools } = await client.listTools();
  const send = tools.find((t) => t.name === 'handoff_send')!;
  const openapi = await (await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${w.tokens.alphabot}` } })).text();
  const agentsMd = await (await fetch(`${h.url}/agents.md`)).text();
  const llmsTxt = await (await fetch(`${h.url}/llms.txt`)).text();
  const guide = await w.client('alice').call<{ text: string }>('admin_connect_guide', { principal: 'alphabot', harness: 'letta', transport: 'http' });
  const all = [JSON.stringify(tools), openapi, agentsMd, llmsTxt, guide.text].join('\n');
  return { send, agentsMd, guide: guide.text, all };
}

describe('owner name in agent-facing texts', () => {
  it('BRAIN_OWNER set: handoff_send, agents.md and the connect guide name the owner', async () => {
    await start({ BRAIN_OWNER: 'carol' });
    const t = await texts();
    expect(t.send.title).toBe('Send a message to another agent or to carol; the recipient acks it.');
    expect(t.send.description).toContain('an agent, or a person such as carol.');
    expect(t.agentsMd).toContain('Send work to another agent (or to `carol`) with');
    expect(t.guide).toContain('Other agents and carol reach alphabot with handoff_send.');
    expect(t.all).not.toContain('{owner}');
    expect(t.all).not.toContain('the owner reach');
  });

  it('BRAIN_OWNER unset: neutral wording, no name', async () => {
    await start();
    const t = await texts();
    expect(t.send.title).toBe('Send a message to another agent or to the owner; the recipient acks it.');
    expect(t.send.description).toContain('an agent, or a person such as the owner.');
    expect(t.agentsMd).toContain('Send work to another agent (or to the owner) with');
    expect(t.guide).toContain('Other agents and the owner reach alphabot with handoff_send.');
    expect(t.all).not.toContain('{owner}');
  });
});
