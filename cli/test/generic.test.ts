import { describe, expect, it } from 'vitest';
import { CliError } from '../src/exit.js';
import { fieldsOf, parseOpArgs } from '../src/generic/args.js';
import { opsOf, projection, refusal, refusalByName, refusedNames, SECRET_REFUSAL, sensitiveKey, sensitiveNames } from '../src/generic/discovery.js';

const post = (name: string, extra: Record<string, unknown> = {}, schema: Record<string, unknown> = { type: 'object' }) => ({
  post: { operationId: name, summary: `${name} summary`, 'x-brain-adapters': ['mcp', 'mcpl', 'rest'], requestBody: { content: { 'application/json': { schema } } }, ...extra },
});

const DOC = {
  openapi: '3.1.0',
  paths: {
    '/api/v1/ops/read': post('read'),
    '/api/v1/ops/handoff_recipients': post('handoff_recipients', { 'x-brain-adapters': ['rest'] }),
    '/api/v1/ops/admin_token_issue': post('admin_token_issue', { 'x-brain-credential': true }),
    '/api/v1/ops/mismatch': post('other_name'),
    '/api/v1/ops/Bad-Name': post('Bad-Name'),
    '/api/v1/docs/{id}/raw': { get: { operationId: 'doc_raw' } },
    '/api/v1/files/{space}/{path}': { put: { operationId: 'file_upload' } },
    '/api/v1/inbox': { get: { operationId: 'inbox_poll' } },
  },
};

const usage = (fn: () => unknown): CliError => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exitCode).toBe(2);
    return e as CliError;
  }
  throw new Error('no error');
};

describe('discovery projection', () => {
  it('takes only POST /api/v1/ops/{name} whose operationId is the name; byte routes never', () => {
    expect(opsOf(DOC).map((o) => o.name)).toEqual(['admin_token_issue', 'handoff_recipients', 'read']);
  });

  it('lists the MCP ops; --all adds REST-only ones', () => {
    expect(projection(DOC).map((o) => o.name)).toEqual(['admin_token_issue', 'read']);
    expect(projection(DOC, true).map((o) => o.name)).toEqual(['admin_token_issue', 'handoff_recipients', 'read']);
  });

  it('refuses credential ops (marked or on the deny list) and every secret_* op', () => {
    const [issue, , read] = opsOf(DOC);
    expect(refusal(issue!)).toMatch(/returns a credential/);
    expect(refusal(read!)).toBeNull();
    expect(refusal({ ...read!, name: 'later_op', credential: true })).toMatch(/returns a credential/);
    for (const n of ['admin_token_issue', 'admin_agent_connect', 'admin_webhook_create', 'admin_webhook_update']) expect(refusalByName(n), n).toMatch(/credential/);
    expect(refusalByName('secret_open')).toBe(SECRET_REFUSAL);
    expect(refusalByName('secret_anything')).toBe(SECRET_REFUSAL);
    expect(refusalByName('read')).toBeNull();
  });
});

describe('sensitive fields', () => {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      password: { type: 'string', 'x-brain-sensitive': true },
      limits: { type: 'object', properties: { api_secret: { anyOf: [{ type: 'string', 'x-brain-sensitive': true }, { type: 'null' }] } } },
      list: { type: 'array', items: { type: 'object', properties: { pin: { type: 'string', 'x-brain-sensitive': true } } } },
    },
  };

  it('collects marked names at any depth, nullable variants included', () => {
    expect([...sensitiveNames(schema)].sort()).toEqual(['api_secret', 'password', 'pin']);
  });

  it('finds a sensitive key at any depth, in arrays, with any casing', () => {
    const names = sensitiveNames(schema);
    expect(sensitiveKey({ name: 'bob' }, names)).toBeNull();
    expect(sensitiveKey({ password: 'dummy-value-0001' }, names)).toBe('password');
    expect(sensitiveKey({ PassWord: 'dummy-value-0001' }, names)).toBe('password');
    expect(sensitiveKey({ limits: { API_SECRET: 'dummy-value-0001' } }, names)).toBe('api_secret');
    expect(sensitiveKey({ list: [{ x: 1 }, { Pin: '0000' }] }, names)).toBe('pin');
    expect(sensitiveKey({ deep: [[{ password: null }]] }, names)).toBe('password');
    expect(sensitiveKey({ password: 'x' }, new Set())).toBeNull();
  });
});

describe('flags from the input schema', () => {
  const schema = {
    type: 'object',
    properties: {
      space: { type: 'string' },
      expected_rev: { type: 'integer' },
      score: { type: 'number' },
      dry_run: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'string' } },
      owner: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      profile: { type: 'string' },
    },
    required: ['space'],
  };
  const parse = (args: string[]) => parseOpArgs(args, schema, 'brain op …');

  it('strings, numbers, booleans (--no-), JSON for the rest; generic flags apart', () => {
    expect(parse(['--space', 'proj-alpha', '--expected_rev', '3', '--score', '0.5', '--dry_run', '--tags-json', '["a","b"]', '--owner', 'bob', '--json', '--profile', 'work'])).toEqual({
      input: { space: 'proj-alpha', expected_rev: 3, score: 0.5, dry_run: true, tags: ['a', 'b'], owner: 'bob' },
      json: true,
      profile: 'work',
      help: false,
    });
    expect(parse(['--no-dry_run', '--owner-json', 'null']).input).toEqual({ dry_run: false, owner: null });
    // A field named like a generic flag is set with -json.
    expect(parse(['--profile-json', '"full"']).input).toEqual({ profile: 'full' });
  });

  it('refuses bad input with exit 2, never quoting the argument', () => {
    const secretish = 'dummy-value-0001';
    for (const args of [['--nope', secretish], ['--expected_rev', secretish], ['--expected_rev', '1.5'], ['--tags-json', `[${secretish}`], ['--tags', secretish], [secretish], ['--owner', 'a', '--owner-json', '"b"']]) {
      expect(usage(() => parse(args)).message, args.join(' ')).not.toContain(secretish);
    }
  });
});

describe('sensitive fields have no flags (marked, or by the fallback names for older servers)', () => {
  const DUMMY = 'dummy-value-0001';
  const marked = { type: 'object', properties: { name: { type: 'string' }, password: { type: 'string', 'x-brain-sensitive': true } } };
  const unmarked = {
    type: 'object',
    properties: { name: { type: 'string' }, password: { type: 'string' }, new_password: { type: 'string' }, current_password: { type: 'string' }, secret: { type: 'string' }, token: { type: 'boolean' } },
  };

  it('are not flag fields', () => {
    expect(fieldsOf(marked).map((f) => f.name)).toEqual(['name']);
    expect(fieldsOf(unmarked).map((f) => f.name)).toEqual(['name']);
  });

  it('naming one is exit 2 with the fixed refusal, never the value', () => {
    const cases: [Record<string, unknown>, string[]][] = [
      [marked, ['--password', DUMMY]],
      [marked, [`--password=${DUMMY}`]],
      [marked, ['--password-json', JSON.stringify(DUMMY)]],
      [marked, ['--name', 'x', '--PassWord', DUMMY]],
      [unmarked, ['--new_password', DUMMY]],
      [unmarked, ['--current_password-json', JSON.stringify(DUMMY)]],
      [unmarked, ['--secret', DUMMY]],
      [unmarked, ['--no-token']],
    ];
    for (const [schema, args] of cases) {
      const e = usage(() => parseOpArgs(args, schema, 'brain op …'));
      expect(e.message, args.join(' ')).toMatch(/^the input sets [a-z_]+, a sensitive field/);
      expect(e.message).not.toContain(DUMMY);
    }
    expect(parseOpArgs(['--name', 'x'], unmarked, 'brain op …').input).toEqual({ name: 'x' });
  });

  it('a fallback name is refused as an input key at any depth even when nothing is marked', () => {
    expect(sensitiveNames(unmarked).size).toBe(0);
    expect(sensitiveKey({ name: 'x', list: [{ Current_Password: DUMMY }] }, refusedNames(unmarked))).toBe('current_password');
    expect(sensitiveKey({ name: 'x' }, refusedNames(unmarked))).toBeNull();
  });
});

