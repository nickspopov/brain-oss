// Operation registry: every operation has an isolation factory or an explicit
// `not_applicable` with a reason; admin_* require the admin capability in every adapter.
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { inputJsonSchema, listOps } from '../../src/ops/registry.js';
import { ERROR_CODES, ERROR_HTTP } from '../../src/ops/errors.js';
import { SECRET_REST_OPS } from '../helpers/secret-ops.js';

const HIDDEN = { space: 'proj-beta', paths: ['a.md'], docIds: ['01JZZZZZZZZZZZZZZZZZZZZZZZ'], proposalIds: ['01JZZZZZZZZZZZZZZZZZZZZZZY'], queries: ['zq'] };

describe('operation registry', () => {
  const ops = listOps();

  it('is not empty and has unique snake_case names', () => {
    expect(ops.length).toBeGreaterThan(0);
    const names = ops.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it('byte routes are exactly the listed ones, REST only, outside the registry, isolation checked by their own tests', async () => {
    const { listRouteOps } = await import('../../src/ops/routes.js');
    const routes = listRouteOps();
    expect(routes.map((o) => o.name).sort()).toEqual(['doc_media', 'doc_raw', 'export_download', 'file_get', 'file_upload', 'import']);
    for (const op of routes) {
      expect(ops.map((o) => o.name), op.name).not.toContain(op.name);
      expect(op.expose, op.name).toEqual(['rest']);
      expect(op.isolation.kind, op.name).toBe('not_applicable');
    }
  });

  it.each(ops.map((o) => [o.name, o] as const))('%s declares isolation inputs or not_applicable with a reason', (_n, op) => {
    expect(op.isolation).toBeDefined();
    if (op.isolation.kind === 'not_applicable') {
      expect(op.isolation.reason.length).toBeGreaterThan(10);
    } else {
      const built = op.isolation.build(HIDDEN);
      expect(built.addressed.length + built.broad.length).toBeGreaterThan(0);
      for (const b of built.broad) expect(op.input.safeParse(b).success).toBe(true);
      for (const a of built.addressed) {
        expect(op.input.safeParse(a.input).success).toBe(true);
        expect(op.input.safeParse(a.missing).success).toBe(true);
      }
    }
  });

  it.each(ops.map((o) => [o.name, o] as const))('%s has an agent-facing description and sane flags', (_n, op) => {
    expect(op.summary.length).toBeGreaterThan(10);
    expect(op.description.length).toBeGreaterThan(20);
    expect(op.expose.length).toBeGreaterThan(0);
    if (op.name.startsWith('admin_')) {
      expect([...op.expose].sort()).toEqual(['mcp', 'mcpl', 'rest']);
      expect(['admin', 'superadmin']).toContain(op.requires);
      expect(op.effect).toBe('admin');
    }
    // Every write is idempotent (request_id replay) unless it explicitly opts out with `replay: false` or is an
    // ephemeral secret channel op (1.25).
    if (op.effect === 'write') expect(op.idempotent, op.name).toBe(op.replay !== false && op.ephemeral !== true);
    else expect(op.replay, op.name).toBeUndefined();
  });

  it('space_pin is the only write that opts out of request_id replay, and it takes no request_id', () => {
    expect(ops.filter((o) => o.replay === false).map((o) => o.name)).toEqual(['space_pin']);
    expect(ops.filter((o) => o.effect === 'write' && !o.idempotent && !o.ephemeral).map((o) => o.name)).toEqual(['space_pin']);
    // The ephemeral ones (1.25) are exactly the secret channel ops.
    expect(ops.filter((o) => o.ephemeral).map((o) => o.name).sort()).toEqual([...SECRET_REST_OPS]);
    const pin = ops.find((o) => o.name === 'space_pin')!;
    expect(Object.keys((pin.input as unknown as { shape: Record<string, unknown> }).shape)).not.toContain('request_id');
  });

  it('defineOp: a write without replay must opt out explicitly, take no request_id, and only a write may opt out', async () => {
    const { z } = await import('zod');
    const { defineOp } = await import('../../src/ops/define.js');
    const base = {
      name: 'x_probe',
      summary: 'probe operation for the test',
      description: 'probe operation for the registry test only',
      output: z.object({}),
      requires: 'any' as const,
      expose: ['rest'] as const,
      featureSet: 'brain.write' as const,
      handler: () => ({}),
      isolation: { kind: 'not_applicable' as const, reason: 'a probe that is never registered' },
    };
    const plain = z.object({ a: z.string() }).strict();
    const withId = z.object({ a: z.string(), request_id: z.string().optional() }).strict();
    // The opt-out is reserved to space_pin, so the remaining rules are probed under that name.
    const pin = { ...base, name: 'space_pin' };
    expect(() => defineOp({ ...base, input: plain, effect: 'write', idempotent: false })).toThrow(/accept request_id/);
    expect(() => defineOp({ ...pin, input: plain, effect: 'write', idempotent: false, replay: false })).not.toThrow();
    expect(() => defineOp({ ...pin, input: withId, effect: 'write', idempotent: false, replay: false })).toThrow(/takes no request_id/);
    expect(() => defineOp({ ...pin, input: plain, effect: 'write', idempotent: true, replay: false })).toThrow(/opt-out/);
    expect(() => defineOp({ ...pin, input: plain, effect: 'read', idempotent: false, replay: false })).toThrow(/opt-out/);
  });

  it('defineOp: only space_pin may opt out of replay, for any consumer (registry or byte route)', async () => {
    const { z } = await import('zod');
    const { defineOp } = await import('../../src/ops/define.js');
    const base = {
      summary: 'probe operation for the test',
      description: 'probe operation for the registry test only',
      input: z.object({ a: z.string() }).strict(),
      output: z.object({}),
      effect: 'write' as const,
      idempotent: false,
      replay: false as const,
      requires: 'any' as const,
      expose: ['rest'] as const,
      featureSet: 'brain.write' as const,
      handler: () => ({}),
      isolation: { kind: 'not_applicable' as const, reason: 'a probe that is never registered' },
    };
    // Any other write name, including names of existing writes and byte routes, is refused at definition time.
    for (const name of ['x_probe', 'write', 'file_upload', 'space_pin_x', 'space_unpin']) {
      expect(() => defineOp({ ...base, name }), name).toThrow(/only space_pin may opt out/);
    }
    expect(() => defineOp({ ...base, name: 'space_pin' })).not.toThrow();
  });

  it('defineOp: an opted-out write needs an input that really rejects undeclared keys (strict object)', async () => {
    const { z } = await import('zod');
    const { defineOp } = await import('../../src/ops/define.js');
    const base = {
      name: 'space_pin',
      summary: 'probe operation for the test',
      description: 'probe operation for the registry test only',
      output: z.object({}),
      effect: 'write' as const,
      idempotent: false,
      replay: false as const,
      requires: 'any' as const,
      expose: ['rest'] as const,
      featureSet: 'brain.write' as const,
      handler: () => ({}),
      isolation: { kind: 'not_applicable' as const, reason: 'a probe that is never registered' },
    };
    const shape = { space: z.string(), pinned: z.boolean() };
    const refused: [string, ZodType][] = [
      ['default (strip)', z.object(shape)],
      ['passthrough', z.object(shape).passthrough()],
      ['looseObject', z.looseObject(shape)],
      ['string catchall', z.object(shape).catchall(z.string())],
      ['unknown catchall', z.object(shape).catchall(z.unknown())],
      ['strict then catchall', z.object(shape).strict().catchall(z.string())],
      ['not an object', z.record(z.string(), z.unknown())],
      ['wrapped strict object', z.object(shape).strict().optional()],
    ];
    for (const [label, input] of refused) {
      // Each of these really accepts a request_id: the check is about behaviour, not the declared keys.
      if (label !== 'wrapped strict object') expect(input.safeParse({ space: 's', pinned: true, request_id: 'req-12345678' }).success, label).toBe(true);
      expect(() => defineOp({ ...base, input }), label).toThrow(/strict object input/);
    }
    for (const input of [z.object(shape).strict(), z.strictObject(shape)]) {
      expect(input.safeParse({ space: 's', pinned: true, request_id: 'req-12345678' }).success).toBe(false);
      expect(() => defineOp({ ...base, input })).not.toThrow();
    }
  });

  it('admin_* are visible only with the admin capability, in every adapter', async () => {
    const { isVisibleTo } = await import('../../src/ops/registry.js');
    const base = { id: 'x', name: 'x', trust: 'admin' as const };
    const agent = { ...base, kind: 'agent' as const, role: 'member' as const };
    const adminAgent = { ...agent, admin: true };
    const alice = { ...base, kind: 'human' as const, role: 'superadmin' as const };
    const op = ops.find((o) => o.name === 'admin_token_issue')!;
    for (const via of ['rest', 'mcp', 'mcpl', 'ui'] as const) {
      expect(isVisibleTo(op, { principal: agent, via, ip: null })).toBe(false);
      expect(isVisibleTo(op, { principal: adminAgent, via, ip: null })).toBe(true);
      expect(isVisibleTo(op, { principal: alice, via, ip: null })).toBe(true);
    }
  });

  it('error codes match the contract', () => {
    expect(ERROR_CODES).toEqual([
      'unauthenticated', 'forbidden', 'not_found', 'invalid_input', 'conflict', 'idempotency_mismatch',
      'edit_failed', 'secret_detected', 'too_large', 'quota_exceeded', 'rate_limited', 'purged',
      'unsupported', 'internal', 'gone',
    ]);
    expect(ERROR_HTTP.edit_failed).toBe(422);
    expect(ERROR_HTTP.purged).toBe(410);
    expect(ERROR_HTTP.gone).toBe(410);
  });
});

/** Input fields named like a credential value (booleans such as allow_secret or rotate_secret are switches, not values). */
const SENSITIVE_NAME = /pass(word|phrase)|secret|(^|_)token$|api_?key|private_?key|credential/i;
type Schema = Record<string, unknown>;

/** `op.path` of every input property, with its schema (nullable and union variants included). */
function inputFields(schema: Schema, at: string, out: [string, Schema][] = []): [string, Schema][] {
  for (const [k, v] of Object.entries((schema.properties ?? {}) as Record<string, Schema>)) {
    out.push([`${at}.${k}`, v]);
    inputFields(v, `${at}.${k}`, out);
  }
  for (const key of ['items', 'additionalProperties']) if (schema[key] && typeof schema[key] === 'object') inputFields(schema[key] as Schema, `${at}[]`, out);
  for (const key of ['anyOf', 'oneOf', 'allOf']) for (const v of (schema[key] ?? []) as Schema[]) inputFields(v, at, out);
  return out;
}
const variants = (s: Schema): Schema[] => [s, ...((s.anyOf ?? s.oneOf ?? []) as Schema[])];
const isMarked = (s: Schema) => variants(s).some((v) => v['x-brain-sensitive'] === true);
const isSwitch = (s: Schema) => variants(s).every((v) => v.type === 'boolean' || v.type === 'null');

describe('sensitive input fields (contract 1.25, x-brain-sensitive)', () => {
  const fields = listOps().flatMap((op) => inputFields(inputJsonSchema(op), op.name));

  it('every input field named like a password, secret or token is marked x-brain-sensitive', () => {
    const unmarked = fields.filter(([path, s]) => SENSITIVE_NAME.test(path.split('.').pop()!) && !isSwitch(s) && !isMarked(s)).map(([p]) => p);
    expect(unmarked).toEqual([]);
  });

  it('the marked fields are exactly the passwords of admin_principal_create and admin_principal_update', () => {
    expect(fields.filter(([, s]) => isMarked(s)).map(([p]) => p).sort()).toEqual(['admin_principal_create.password', 'admin_principal_update.password']);
  });
});
