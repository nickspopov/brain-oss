// Today's `related` goes through W3's resolver (core/related.ts, spec §9.2): one resolver for handoff_inbox, read,
// the conversations and today. Today keeps its own first step, the exact source: the links of a source message the
// caller cannot see are never read, so the resolver is never asked about them.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as RelatedModule from '../../src/core/related.js';

vi.mock('../../src/core/related.js', async (importOriginal) => {
  const real = await importOriginal<typeof RelatedModule>();
  return { ...real, resolveAll: vi.fn(real.resolveAll) };
});

import { setGrant } from '../../src/core/grants.js';
import { contextFor } from '../../src/core/guard.js';
import { createPrincipal } from '../../src/core/principals.js';
import { resolveAll } from '../../src/core/related.js';
import { relatedOf } from '../../src/core/today.js';
import { issueToken, toAuthenticated } from '../../src/core/tokens.js';
import { insertItemLinks } from '../../src/store/itemlinks.js';
import type { PrincipalRow } from '../../src/store/types.js';
import { makeClient } from '../helpers/clients/index.js';
import { buildWorld } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let open: Harness | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe('today: related through the shared §9.2 resolver, exact source first', () => {
  it('a visible source: its stored links go to resolveAll and today shows exactly what handoff_inbox shows; a foreign source never reaches it', async () => {
    const h = await startHarness();
    open = h;
    const w = buildWorld(h);
    const core = h.core;
    const alice = w.principals.alice;
    const bob = createPrincipal(core, { name: 'bob', kind: 'human', trust: 'trusted' }, alice.id);
    const b = makeClient('rest', h, issueToken(core, bob.id, { label: 'bob test', createdBy: alice.id }).token);
    setGrant(core, { spaceId: w.spaces.handoff.id, scope: 'space', pathPrefix: null, docId: null, role: 'write', subjectType: 'principal', subjectId: bob.id }, alice.id);
    const send = async (to: string, title: string) =>
      (await w.client('alphabot').call<{ message: { id: string } }>('handoff_send', { to, title, body: `${title}.` })).message;
    const plain = (await w.client('alice').call<{ doc: { id: string } }>('write', { space: 'handoff', path: 'notes/plain.md', content: '# Plain note\n', message: 'seed' })).doc;
    // A target bob cannot read (proj-beta: no grant): dropped silently, with no remnant.
    const hidden = (await w.client('alice').call<{ doc: { id: string } }>('write', { space: 'proj-beta', path: 'notes/hidden.md', content: '# Hidden note\n', message: 'seed' })).doc;
    const peer = await send('bob', 'Visible peer');
    const mine = await send('bob', 'To bob with links');
    const foreign = await send('alice-helper', 'Between two others');
    const links = [
      { kind: 'doc' as const, id: plain.id },
      { kind: 'message' as const, id: peer.id },
      { kind: 'doc' as const, id: hidden.id },
    ];
    insertItemLinks(core.db, mine.id, links);
    insertItemLinks(core.db, foreign.id, links);
    const spy = vi.mocked(resolveAll);

    spy.mockClear();
    const t = await b.call<{ items: { id: string; related?: unknown[] }[] }>('today', {});
    const item = t.items.find((i) => i.id === mine.id)!;
    expect(item.related).toEqual([
      { kind: 'doc', id: plain.id, title: 'Plain note' },
      { kind: 'message', id: peer.id, title: 'Visible peer' },
    ]);
    // The shared resolver produced it, from the source's stored links in stored order.
    expect(spy.mock.calls.map((c) => c[1])).toContainEqual(links);
    // The same projection as W3's handoff_inbox for that message.
    const inbox = await b.call<{ messages: { id: string; related?: unknown[] }[] }>('handoff_inbox', {});
    expect(inbox.messages.find((m) => m.id === mine.id)!.related).toEqual(item.related);

    const fresh = (id: string) => core.db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as PrincipalRow;
    const ctxOf = (id: string) => contextFor(core, toAuthenticated(fresh(id)));
    // The exact source first: bob cannot see `foreign`, so its links are never handed to the resolver.
    spy.mockClear();
    expect(relatedOf(ctxOf(bob.id), foreign.id)).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
    // Its recipient can: the resolver runs, for her (the message to bob is not hers to see).
    expect(relatedOf(ctxOf(w.principals['alice-helper'].id), foreign.id)).toEqual([{ kind: 'doc', id: plain.id, title: 'Plain note' }]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
