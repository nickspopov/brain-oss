// Operation registry: every operation has an isolation factory or an explicit
// `not_applicable` with a reason; admin_* require the admin capability in every adapter.
import { describe, expect, it } from 'vitest';
import { listOps } from '../../src/ops/registry.js';
import { ERROR_CODES, ERROR_HTTP } from '../../src/ops/errors.js';

const HIDDEN = { space: 'proj-beta', paths: ['a.md'], docIds: ['01JZZZZZZZZZZZZZZZZZZZZZZZ'], proposalIds: ['01JZZZZZZZZZZZZZZZZZZZZZZY'], queries: ['zq'] };

describe('operation registry', () => {
  const ops = listOps();

  it('is not empty and has unique snake_case names', () => {
    expect(ops.length).toBeGreaterThan(0);
    const names = ops.map((o) => o.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]*$/);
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
    // Every write is idempotent (request_id replay) unless it explicitly opts out with `replay: false`.
    if (op.effect === 'write') expect(op.idempotent, op.name).toBe(op.replay !== false);
    else expect(op.replay, op.name).toBeUndefined();
  });

  it('space_pin is the only write that opts out of request_id replay, and it takes no request_id', () => {
    expect(ops.filter((o) => o.replay === false).map((o) => o.name)).toEqual(['space_pin']);
    expect(ops.filter((o) => o.effect === 'write' && !o.idempotent).map((o) => o.name)).toEqual(['space_pin']);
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
    expect(() => defineOp({ ...base, input: plain, effect: 'write', idempotent: false })).toThrow(/accept request_id/);
    expect(() => defineOp({ ...base, input: plain, effect: 'write', idempotent: false, replay: false })).not.toThrow();
    expect(() => defineOp({ ...base, input: withId, effect: 'write', idempotent: false, replay: false })).toThrow(/takes no request_id/);
    expect(() => defineOp({ ...base, input: plain, effect: 'write', idempotent: true, replay: false })).toThrow(/opt-out/);
    expect(() => defineOp({ ...base, input: plain, effect: 'read', idempotent: false, replay: false })).toThrow(/opt-out/);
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
