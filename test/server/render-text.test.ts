// REST with `X-Brain-Render: text` (contract 1.25) answers the text MCP tools/call returns for the same call, and the
// OpenAPI document carries x-brain-adapters, x-brain-credential and x-brain-sensitive for the client CLI.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueToken } from '../../src/core/tokens.js';
import { getOp, listOps } from '../../src/ops/registry.js';
import { McpClient } from '../helpers/clients/mcp.js';
import { buildWorld, seedBeta, type BetaDocs, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
let docs: BetaDocs;
/** Two fresh tokens of betabot: orientation state is per token, so each adapter starts from the same state. */
let mcpToken: string;
let restToken: string;

beforeAll(async () => {
  h = await startHarness();
  w = buildWorld(h);
  docs = await seedBeta(w);
  // A waiting message, so results carry the inbox hint.
  await w.client('alphabot').call('handoff_send', { to: 'betabot', title: 'Dummy request', body: 'Please look at dummy-value-0001.' });
  const by = w.principals.alice.id;
  mcpToken = issueToken(h.core, w.principals.betabot.id, { label: 'render mcp', createdBy: by }).token;
  restToken = issueToken(h.core, w.principals.betabot.id, { label: 'render rest', createdBy: by }).token;
});
afterAll(async () => {
  await h.close();
});

type Block = { type: string; text: string };

async function mcpContent(op: string, input: unknown): Promise<{ content: Block[]; isError?: boolean }> {
  const req = new McpClient(h.url, mcpToken).request(op, input);
  const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body });
  return ((await res.json()) as { result: { content: Block[]; isError?: boolean } }).result;
}

async function rendered(op: string, input: unknown, token = restToken, render: string | null = 'text') {
  const res = await fetch(`${h.url}/api/v1/ops/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(render !== null ? { 'x-brain-render': render } : {}) },
    body: JSON.stringify(input),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
}

/** Data-block nonces are random per response. */
function masked(blocks: Block[]): Block[] {
  const all = blocks.map((b) => b.text).join('\n');
  const nonces = new Set([...all.matchAll(/\b(?:BEGIN|END) [A-Z][A-Z ]*? ([A-Za-z0-9_-]{16})(?![A-Za-z0-9_-])/g)].map((m) => m[1]!));
  return blocks.map((b) => ({ ...b, text: [...nonces].reduce((t, n) => t.split(n).join('<nonce>'), b.text) }));
}

describe('X-Brain-Render: text', () => {
  it('read, search and handoff_inbox: the content blocks equal those of MCP tools/call (notes, orientation, hints, nonce envelopes)', async () => {
    const calls: [string, Record<string, unknown>][] = [
      ['read', { id: docs.plain.doc.id }],
      ['search', { query: 'remark' }],
      ['handoff_inbox', {}],
      ['read', { id: docs.secret.doc.id }],
    ];
    for (const [op, input] of calls) {
      const mcp = await mcpContent(op, input);
      const rest = await rendered(op, input);
      expect(rest.status, op).toBe(200);
      expect(mcp.isError, op).toBeFalsy();
      expect(Object.keys(rest.body).sort(), op).toEqual(['content', 'ok']);
      expect(masked(rest.body.content as Block[]), op).toEqual(masked(mcp.content));
      expect(rest.headers.get('cache-control'), op).toBe('no-store');
    }
    // What made the comparison meaningful: the first answer had the orientation block and notes, reads a nonce
    // envelope, every non-handoff answer the inbox hint.
    const first = await rendered('read', { id: docs.plain.doc.id }, issueToken(h.core, w.principals.betabot.id, { label: 'render first', createdBy: w.principals.alice.id }).token);
    const texts = (first.body.content as Block[]).map((b) => b.text);
    expect(texts.length).toBeGreaterThan(2);
    expect(texts.join('\n')).toMatch(/BEGIN CONTENT [A-Za-z0-9_-]{16}/);
    expect(texts.join('\n')).toContain('Not oriented yet');
    expect(texts.join('\n')).toMatch(/waiting/i);
  });

  it('without the header the same call answers the plain envelope with the REST handoff field and no notes', async () => {
    const plain = await rendered('read', { id: docs.plain.doc.id }, restToken, null);
    expect(plain.status).toBe(200);
    expect(plain.body).toHaveProperty('result');
    expect(plain.body).toHaveProperty('handoff');
    expect(plain.body).not.toHaveProperty('content');
  });

  it('start_here renders the MCP text, not the inline AGENTS.md bodies of the REST answer', async () => {
    await w.client('alphabot').call('write', { space: 'proj-alpha', path: 'AGENTS.md', content: '# Rules\n\nDUMMY_RULE_0001\n', message: 'rules', expected_rev: 0 });
    const t = issueToken(h.core, w.principals.alphabot.id, { label: 'render start', createdBy: w.principals.alice.id }).token;
    const mcpT = issueToken(h.core, w.principals.alphabot.id, { label: 'render start mcp', createdBy: w.principals.alice.id }).token;
    const rest = await rendered('start_here', {}, t);
    const req = new McpClient(h.url, mcpT).request('start_here', {});
    const mcp = ((await (await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })).json()) as { result: { content: Block[] } }).result;
    const strip = (b: Block[]) => masked(b).map((x) => ({ ...x, text: x.text.replace(/"(next_cursor|cursor)": "[^"]+"/g, '"$1": "<cursor>"') }));
    expect(strip(rest.body.content as Block[])).toEqual(strip(mcp.content));
    // The plain REST answer inlines the body; the MCP text only names the file.
    const plainT = issueToken(h.core, w.principals.alphabot.id, { label: 'render start plain', createdBy: w.principals.alice.id }).token;
    expect(JSON.stringify((await rendered('start_here', {}, plainT, null)).body)).toContain('DUMMY_RULE_0001');
    expect(JSON.stringify(rest.body)).not.toContain('DUMMY_RULE_0001');
  });

  it('errors keep the JSON error envelope; a hidden or unknown op is not_found as without the header', async () => {
    const missing = await rendered('read', { id: '01JZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const hidden = await rendered('admin_principal_list', {});
    const unknown = await rendered('no_such_op', {});
    expect(hidden.body).toEqual(unknown.body);
    expect(hidden.status).toBe(404);
  });

  it('a value other than text is invalid_input; secret_* ignore the header and answer the plain envelope', async () => {
    const bad = await rendered('whoami', {}, restToken, 'html');
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(bad.headers.get('cache-control')).toBe('no-store');
    const list = await rendered('secret_list', {});
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ ok: true, result: { channels: [] } });
    expect(list.headers.get('cache-control')).toBe('no-store');
  });

  it('the audit row stays via rest (route cli for the client CLI)', async () => {
    const res = await fetch(`${h.url}/api/v1/ops/whoami`, {
      method: 'POST',
      headers: { authorization: `Bearer ${restToken}`, 'content-type': 'application/json', 'x-brain-render': 'text', 'x-brain-client': 'cli/0.0.0' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const row = h.core.db.prepare("SELECT via, detail FROM audit WHERE op = 'whoami' ORDER BY rowid DESC LIMIT 1").get() as { via: string; detail: string };
    expect(row.via).toBe('rest');
    expect(JSON.parse(row.detail).route).toBe('cli');
  });
});

type PostItem = { post: Record<string, unknown> };

describe('OpenAPI extensions for the client CLI', () => {
  async function openapi(token: string) {
    const res = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${token}` } });
    return (await res.json()) as { paths: Record<string, PostItem>; components: { parameters: Record<string, unknown> } };
  }
  const opPaths = (doc: { paths: Record<string, PostItem> }) => Object.entries(doc.paths).filter(([p]) => p.startsWith('/api/v1/ops/'));

  it('every op: x-brain-adapters is its expose list, x-brain-credential exactly for withholdReplay ops, the render parameter except for secret_*', async () => {
    const doc = await openapi(w.tokens.alice);
    const seen = opPaths(doc);
    expect(seen.length).toBe(listOps().filter((o) => !o.removed && o.expose.includes('rest')).length);
    const credential: string[] = [];
    for (const [path, item] of seen) {
      const op = getOp(path.slice('/api/v1/ops/'.length))!;
      expect(item.post['x-brain-adapters'], op.name).toEqual([...op.expose]);
      if (item.post['x-brain-credential'] !== undefined) {
        expect(item.post['x-brain-credential'], op.name).toBe(true);
        credential.push(op.name);
      }
      expect(item.post['x-brain-credential'] === true, op.name).toBe(op.withholdReplay !== undefined);
      expect(item.post.parameters, op.name).toEqual(op.ephemeral ? undefined : [{ $ref: '#/components/parameters/Render' }]);
      const ok = (item.post.responses as Record<string, Record<string, unknown>>)['200']!;
      expect(ok['x-brain-rendered'], op.name).toEqual(op.ephemeral ? undefined : { $ref: '#/components/schemas/Rendered' });
    }
    // The webhook ops (also withholdReplay) were removed in 1.17 and are not listed.
    expect(credential.sort()).toEqual(['admin_agent_connect', 'admin_token_issue']);
    expect(doc.components.parameters.Render).toMatchObject({ name: 'X-Brain-Render', in: 'header' });
    // Agents get the extensions too.
    for (const [, item] of opPaths(await openapi(w.tokens.alphabot))) expect(Array.isArray(item.post['x-brain-adapters'])).toBe(true);
  });

  it('password of admin_principal_create/update is x-brain-sensitive in OpenAPI and in MCP tools/list', async () => {
    const doc = await openapi(w.tokens.alice);
    for (const name of ['admin_principal_create', 'admin_principal_update']) {
      const schema = (doc.paths[`/api/v1/ops/${name}`]!.post as { requestBody: { content: { 'application/json': { schema: { properties: Record<string, Record<string, unknown>> } } } } })
        .requestBody.content['application/json'].schema;
      expect(schema.properties.password!['x-brain-sensitive'], name).toBe(true);
      expect(schema.properties.name!['x-brain-sensitive'], name).toBeUndefined();
    }
    const req = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const res = await fetch(`${h.url}/mcp/v1`, {
      method: 'POST',
      headers: { authorization: `Bearer ${w.tokens.alice}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(req),
    });
    const tools = ((await res.json()) as { result: { tools: { name: string; inputSchema: { properties: Record<string, Record<string, unknown>> } }[] } }).result.tools;
    expect(tools.find((t) => t.name === 'admin_principal_create')!.inputSchema.properties.password!['x-brain-sensitive']).toBe(true);
  });
});
