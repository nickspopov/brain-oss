// The client CLI's generic commands (contract 1.25): the projection of OpenAPI equals MCP tools/list for every role,
// the output is the server-rendered MCP text, and credential ops, sensitive inputs and secret_* are refused client-side.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { opsOf, projection, SECRET_REFUSAL } from '../../cli/src/generic/discovery.js';
import { issueToken } from '../../src/core/tokens.js';
import { McpClient } from '../helpers/clients/mcp.js';
import { ensureCliBundle, runCli } from '../helpers/cli-bundle.js';
import { buildWorld, seedBeta, type BetaDocs, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;
let docs: BetaDocs;
let home: string;
const roles: Record<string, string> = {};

const RANDOM_ID = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
const DUMMY = 'dummy-value-0001';

beforeAll(async () => {
  ensureCliBundle();
  h = await startHarness();
  w = buildWorld(h);
  docs = await seedBeta(w);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-parity-'));
  const alice = w.client('alice');
  const issue = async (input: Record<string, unknown>) => (await alice.call<{ token: string }>('admin_token_issue', input)).token;
  roles.superadmin = w.tokens.alice;
  await alice.call('admin_principal_create', { name: 'admin-bot', kind: 'agent', trust: 'trusted', admin: true });
  roles['admin-capable agent'] = await issue({ principal: 'admin-bot' });
  roles['trusted agent'] = w.tokens.betabot;
  roles['trusted agent, lean token'] = await issue({ principal: 'betabot', profile: 'lean' });
  roles['trusted agent, full token'] = await issue({ principal: 'betabot', profile: 'full' });
  roles['limited agent'] = w.tokens.alphabot;
  roles['curator agent'] = w.tokens['alice-assistant'];
  roles['read-only agent'] = (
    await alice.call<{ token: string }>('admin_agent_connect', { name: 'reader-bot', owner: 'alice', harness: 'claude-code', spaces: [{ space: 'proj-alpha', role: 'read' }] })
  ).token;
  roles['external agent'] = (
    await alice.call<{ token: string }>('admin_agent_connect', { name: 'ext-bot', outside: 'Carol', harness: 'generic', spaces: [{ space: 'handoff', role: 'guest' }] })
  ).token;
  await alice.call('admin_principal_create', { name: 'guest-human', kind: 'human', trust: 'trusted' });
  await alice.call('admin_grant_set', { space: 'handoff', scope: 'space', subject: { type: 'principal', name: 'guest-human' }, role: 'guest' });
  roles['Guest-only human'] = await issue({ principal: 'guest-human' });
});
afterAll(async () => {
  await h.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const env = (token: string, url = h.url) => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, 'xdg'), BRAIN_URL: url, BRAIN_TOKEN: token });
const brain = (token: string, args: string[], input?: string) => runCli(args, { env: env(token), ...(input !== undefined ? { input } : {}) });

async function openapi(token: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function mcp(token: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${h.url}/mcp/v1`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return ((await res.json()) as { result: Record<string, unknown> }).result;
}
const toolNames = async (token: string) => ((await mcp(token, 'tools/list', {})).tools as { name: string }[]).map((t) => t.name).sort();

describe('brain ops: the projection of OpenAPI is the MCP tool list, per role', () => {
  it('for every role and token profile: projection == tools/list, --all == the OpenAPI op set', async () => {
    const seen = new Map<string, string>();
    for (const [role, token] of Object.entries(roles)) {
      const doc = await openapi(token);
      const tools = await toolNames(token);
      expect(projection(doc).map((o) => o.name), role).toEqual(tools);
      const all = Object.keys(doc.paths as object)
        .filter((p) => p.startsWith('/api/v1/ops/'))
        .map((p) => p.slice('/api/v1/ops/'.length))
        .sort();
      expect(projection(doc, true).map((o) => o.name), role).toEqual(all);
      seen.set(role, tools.join(','));
    }
    // The fixtures are really different roles.
    expect(new Set(seen.values()).size).toBeGreaterThanOrEqual(6);
    expect(seen.get('external agent')!.split(',')).toEqual(['handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'profile_get', 'profile_update', 'read', 'start_here', 'whoami']);
  });

  it.each(['limited agent', 'external agent', 'Guest-only human'])('the real bundle, %s: brain ops --json lists tools/list; --all adds the REST-only ops', async (role) => {
    const token = roles[role]!;
    const r = await brain(token, ['ops', '--json']);
    expect(r.code, r.stderr).toBe(0);
    const listed = JSON.parse(r.stdout) as { name: string; rest_only: boolean; callable: boolean }[];
    expect(listed.map((o) => o.name)).toEqual(await toolNames(token));
    const all = await brain(token, ['ops', '--all', '--json']);
    expect(all.code, all.stderr).toBe(0);
    const allListed = JSON.parse(all.stdout) as { name: string; rest_only: boolean; callable: boolean }[];
    expect(allListed.map((o) => o.name)).toEqual(opsOf(await openapi(token)).map((o) => o.name));
    for (const o of allListed) expect(o.rest_only, o.name).toBe(!listed.some((l) => l.name === o.name));
    expect(allListed.find((o) => o.name === 'secret_open')).toMatchObject({ rest_only: true, callable: false });
    const text = await brain(token, ['ops', '--all']);
    expect(text.stdout).toMatch(/^secret_open +\[rest\] \[not callable here\] /m);
    expect(text.stdout).toMatch(/^whoami +[^[]/m);
  });
});

describe('brain <op> and brain call', () => {
  it('default output is the MCP text of the same call; --json prints the REST envelope', async () => {
    const by = w.principals.alice.id;
    const cliToken = issueToken(h.core, w.principals.betabot.id, { label: 'cli render', createdBy: by }).token;
    const mcpToken = issueToken(h.core, w.principals.betabot.id, { label: 'mcp render', createdBy: by }).token;
    const req = new McpClient(h.url, mcpToken).request('read', { id: docs.plain.doc.id });
    const expected = ((await (await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body })).json()) as { result: { content: { text: string }[] } }).result.content
      .map((b) => b.text)
      .join('\n\n');
    const r = await brain(cliToken, ['read', '--id', docs.plain.doc.id]);
    expect(r.code, r.stderr).toBe(0);
    const mask = (t: string) => t.replace(/(BEGIN|END) CONTENT [A-Za-z0-9_-]{16}/g, '$1 CONTENT <nonce>');
    expect(mask(r.stdout)).toBe(mask(`${expected}\n`));
    expect(r.stdout).toContain('Not oriented yet');

    const json = await brain(cliToken, ['read', '--id', docs.plain.doc.id, '--json']);
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, result: { doc: { id: docs.plain.doc.id } } });

    const viaFile = await brain(cliToken, ['call', 'read', '--input', '-'], JSON.stringify({ id: docs.plain.doc.id }));
    expect(viaFile.code, viaFile.stderr).toBe(0);
    expect(viaFile.stdout).toContain('BEGIN CONTENT');
  });

  it('strips control characters except newline and tab from the rendered text', async () => {
    const body = `# Dummy\n\nred \u001b[31mtext\u001b[0m bell\u0007 rtl\u202eabc\ttab\n`;
    const out = await w.client('betabot').call<{ doc: { id: string } }>('write', { space: 'proj-beta', path: 'ctl.md', content: body, message: 'dummy', expected_rev: 0 });
    const r = await brain(w.tokens.betabot, ['read', '--id', out.doc.id]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('red [31mtext[0m bell rtlabc\ttab');
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    expect(r.stdout).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  });

  it('an op error is exit 1 with its code; a hidden op is not_found with no call sent; usage errors are exit 2', async () => {
    const missing = await brain(w.tokens.betabot, ['read', '--id', RANDOM_ID]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/^brain: not_found: /);
    const before = h.opCalls();
    const hidden = await brain(w.tokens.alphabot, ['admin_principal_list']);
    expect(hidden.code).toBe(1);
    expect(hidden.stderr).toContain('not_found');
    const usage = await brain(w.tokens.betabot, ['read', '--nope', DUMMY]);
    expect(usage.code).toBe(2);
    expect(usage.stderr).not.toContain(DUMMY);
    expect(h.opCalls()).toBe(before);
  });

  it('credential ops are refused with exit 2 before any operation request', async () => {
    const tokens = async () => (await w.client('alice').call<{ tokens: unknown[] }>('admin_token_list', { principal: 'betabot' })).tokens.length;
    const issued = await tokens();
    const before = h.opCalls();
    for (const args of [
      ['admin_token_issue', '--principal', 'betabot'],
      ['admin_agent_connect', '--name', 'dummy-bot'],
      ['admin_webhook_create'],
    ]) {
      const r = await brain(w.tokens.alice, args);
      expect(r.code, args[0]).toBe(2);
      expect(r.stderr, args[0]).toContain('returns a credential');
    }
    const viaFile = await brain(w.tokens.alice, ['call', 'admin_token_issue', '--input', '-'], '{"principal":"betabot"}');
    expect(viaFile.code).toBe(2);
    expect(h.opCalls()).toBe(before);
    expect(await tokens()).toBe(issued);
  });

  it('a sensitive field is refused via flags and via --input (nested, other casing) before any operation request', async () => {
    const before = h.opCalls();
    const file = path.join(home, 'input.json');
    const runs = [
      await brain(w.tokens.alice, ['admin_principal_update', '--name', 'betabot', '--password', DUMMY]),
      await brain(w.tokens.alice, ['admin_principal_create', '--name', 'dummy-human', '--kind', 'human', '--trust', 'trusted', '--password-json', JSON.stringify(DUMMY)]),
      await brain(w.tokens.alice, ['call', 'admin_principal_update', '--input', '-'], JSON.stringify({ name: 'betabot', password: DUMMY })),
      await brain(w.tokens.alice, ['call', 'admin_principal_update', '--input', '-'], JSON.stringify({ name: 'betabot', PassWord: DUMMY })),
      await brain(w.tokens.alice, ['call', 'admin_principal_update', '--input', '-'], JSON.stringify({ name: 'betabot', limits: { password: DUMMY } })),
      await brain(w.tokens.alice, ['admin_principal_update', '--name', 'betabot', '--limits-json', JSON.stringify({ list: [{ PASSWORD: DUMMY }] })]),
    ];
    fs.writeFileSync(file, JSON.stringify({ name: 'betabot', password: DUMMY }));
    runs.push(await brain(w.tokens.alice, ['call', 'admin_principal_update', '--input', file]));
    for (const r of runs) {
      expect(r.code, r.stderr).toBe(2);
      expect(r.stderr).toContain('the input sets password, a sensitive field');
      expect(r.stdout + r.stderr).not.toContain(DUMMY);
    }
    expect(h.opCalls()).toBe(before);
    // The same op without the field goes through.
    const ok = await brain(w.tokens.alice, ['admin_principal_update', '--name', 'betabot', '--display_name', 'Beta Bot']);
    expect(ok.code, ok.stderr).toBe(0);
  });

  it('secret_* are refused with exit 2 before anything is sent (not even discovery)', async () => {
    const before = h.opCalls();
    for (const args of [['secret_list'], ['secret_open', '--sender', 'alphabot'], ['call', 'secret_open', '--input', '-']]) {
      const r = await brain(w.tokens.betabot, args, '{"names":["DUMMY_NAME"]}');
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr).toBe(`brain: ${SECRET_REFUSAL}\n`);
    }
    // An unreachable server would give exit 4 if anything were sent.
    const offline = await runCli(['secret_list'], { env: env(w.tokens.betabot, 'http://127.0.0.1:9') });
    expect(offline.code).toBe(2);
    expect(h.opCalls()).toBe(before);
  });

  it('op help lists no sensitive flag, and naming one is refused even next to --help, before any operation request', async () => {
    const before = h.opCalls();
    const help = await brain(w.tokens.alice, ['admin_principal_create', '--help']);
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout).toContain('--name <string>');
    expect(help.stdout).not.toMatch(/--password|password-json|sensitive/i);
    const runs = [
      await brain(w.tokens.alice, ['admin_principal_create', '--name', 'dummy-human', '--password', DUMMY, '--help']),
      await brain(w.tokens.alice, ['admin_principal_update', '--name', 'betabot', `--password=${DUMMY}`]),
      await brain(w.tokens.alice, ['admin_principal_update', '--name', 'betabot', '--PASSWORD', DUMMY]),
    ];
    for (const r of runs) {
      expect(r.code, r.stderr).toBe(2);
      expect(r.stderr).toContain('the input sets password, a sensitive field');
      expect(r.stdout + r.stderr).not.toContain(DUMMY);
    }
    expect(h.opCalls()).toBe(before);
  });

  it('against a server whose schema has no x-brain-sensitive mark, the fallback names are hidden and refused', async () => {
    let posts = 0;
    const input = { type: 'object', properties: { name: { type: 'string' }, password: { type: 'string' }, token: { type: 'string' } } };
    const doc = {
      openapi: '3.1.0',
      paths: { '/api/v1/ops/legacy_op': { post: { operationId: 'legacy_op', summary: 'An op of an older server.', 'x-brain-adapters': ['mcp', 'rest'], requestBody: { content: { 'application/json': { schema: input } } } } } },
    };
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') posts++;
      res.end(JSON.stringify(req.method === 'GET' ? doc : { ok: true, result: { done: true } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const old = (args: string[], stdin?: string) =>
      runCli(args, { env: env('brn_dummy_token_0001', `http://127.0.0.1:${(server.address() as AddressInfo).port}`), ...(stdin !== undefined ? { input: stdin } : {}) });
    try {
      const help = await old(['legacy_op', '--help']);
      expect(help.code, help.stderr).toBe(0);
      expect(help.stdout).toContain('--name <string>');
      expect(help.stdout).not.toMatch(/--password|--token/);
      const runs = [
        await old(['legacy_op', '--name', 'x', '--password', DUMMY]),
        await old(['legacy_op', '--token', DUMMY]),
        await old(['call', 'legacy_op', '--input', '-'], JSON.stringify({ name: 'x', nested: [{ New_Password: DUMMY }] })),
      ];
      for (const r of runs) {
        expect(r.code, r.stderr).toBe(2);
        expect(r.stderr).toMatch(/the input sets (password|token|new_password), a sensitive field/);
        expect(r.stdout + r.stderr).not.toContain(DUMMY);
      }
      expect(posts).toBe(0);
      const ok = await old(['legacy_op', '--name', 'x', '--json']);
      expect(ok.code, ok.stderr).toBe(0);
      expect(posts).toBe(1);
    } finally {
      await new Promise((r) => server.close(() => r(undefined)));
    }
  });
});

