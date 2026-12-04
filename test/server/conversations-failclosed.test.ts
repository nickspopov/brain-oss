// The shared live-head body reader fails closed (review of W3, should-fix "snippets take a different read path"):
// a row that the eligible-row query admits but whose body the guard refuses never comes out as metadata with an empty
// body. conversation_get answers exactly like a missing thread; conversations answers `internal` rather than a snippet
// read past the guard. The refusal is injected into requireDoc for one document id only.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import type * as Guard from '../../src/core/guard.js';
import { createPrincipal } from '../../src/core/principals.js';
import { issueToken } from '../../src/core/tokens.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { missingShape } from '../helpers/uiworld.js';

const refused = vi.hoisted(() => new Set<string>());

vi.mock('../../src/core/guard.js', async (importOriginal) => {
  const m = await importOriginal<typeof Guard>();
  const { notFound } = await import('../../src/core/errors.js');
  return {
    ...m,
    requireDoc: (...args: Parameters<typeof m.requireDoc>) => {
      const ref = args[1];
      if (ref.id !== undefined && refused.has(ref.id)) throw notFound();
      return m.requireDoc(...args);
    },
  };
});

let h: Harness;
let bob: Client;
let root: { id: string; thread_id: string };
let reply: { id: string; thread_id: string };

beforeAll(async () => {
  h = await startHarness();
  const w = buildWorld(h);
  const p = createPrincipal(h.core, { name: 'bob', kind: 'human', trust: 'trusted' }, w.principals.alice.id);
  setGrant(h.core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'write', subjectType: 'principal', subjectId: p.id }, w.principals.alice.id);
  bob = makeClient('rest', h, issueToken(h.core, p.id, { label: 'bob test', createdBy: w.principals.alice.id }).token);
  root = (await bob.call<{ message: { id: string; thread_id: string } }>('handoff_send', { to: 'alphabot', title: 'Root for bob', body: 'Root body.' })).message;
  reply = (await w.client('alphabot').call<{ message: { id: string; thread_id: string } }>('handoff_send', { to: 'bob', title: 'Reply to bob', body: 'Reply body zq-secret-reply.', reply_to: root.id })).message;
});

afterAll(async () => {
  await h?.close();
});

describe('a body the guard refuses fails closed', () => {
  it('before the refusal both views answer with the bodies (positive control)', async () => {
    const c = await bob.call<{ messages: { id: string; body: string }[] }>('conversation_get', { thread_id: root.thread_id });
    expect(c.messages.map((m) => m.id)).toEqual([root.id, reply.id]);
    expect(c.messages[1]!.body).toContain('zq-secret-reply');
    const l = await bob.call<{ threads: { snippet: string }[] }>('conversations', {});
    expect(l.threads[0]!.snippet).toContain('zq-secret-reply');
  });

  it('conversation_get ≡ missing (by thread id and by message id), never the row with an empty body', async () => {
    refused.add(reply.id);
    try {
      for (const input of [{ thread_id: root.thread_id }, { id: root.id }, { id: reply.id }]) {
        const r = await bob.raw('conversation_get', input);
        const missing = 'thread_id' in input ? { thread_id: RANDOM_ID } : { id: RANDOM_ID };
        expect(missingShape(r), JSON.stringify(input)).toBe(missingShape(await bob.raw('conversation_get', missing)));
        expect(r.text).not.toContain(reply.id);
        expect(r.text).not.toContain('Reply to bob');
      }
      // The root alone (limit 1) still opens: only a page that holds the refused row fails.
      const first = await bob.raw<{ messages: { id: string }[]; next_cursor?: string }>('conversation_get', { thread_id: root.thread_id, limit: 1 });
      expect(first.status).toBe(200);
    } finally {
      refused.delete(reply.id);
    }
  });

  it('conversations: the snippet is read through the same guard; a refusal is an error, never a snippet', async () => {
    refused.add(reply.id);
    try {
      const r = await bob.raw('conversations', {});
      expect(r.status).toBe(500);
      expect(r.body).toMatchObject({ ok: false, error: { code: 'internal' } });
      expect(r.text).not.toContain('zq-secret-reply');
    } finally {
      refused.delete(reply.id);
    }
  });
});
