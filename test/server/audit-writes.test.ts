// Every write operation leaves an audit row on success: written inside the write's own transaction (the
// pipeline does not add one for writes), so a write path that forgets it would go unaudited. The table below
// must cover every write operation in the registry.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listOps } from '../../src/ops/registry.js';
import type { WriteResult } from '../helpers/api.js';
import type { Client } from '../helpers/clients/index.js';
import { buildWorld, type PrincipalName, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

let h: Harness;
let w: World;

beforeEach(async () => {
  h = await startHarness();
  w = buildWorld(h);
});
afterEach(async () => {
  await h.close();
});

interface Proposal {
  id: string;
}

/** Shared state between the steps: each step may use what an earlier one created. */
interface State {
  doc: string;
  msg: string;
  proposal: string;
  proposal2: string;
  chan: string;
}

/** Each write operation once, in an order where every step succeeds; `who` makes the call. */
const STEPS: { op: string; who: PrincipalName; run: (c: Client, s: State) => Promise<unknown> }[] = [
  {
    op: 'write',
    who: 'alphabot',
    run: async (c, s) => {
      s.doc = (await c.call<WriteResult>('write', { space: 'proj-alpha', path: 'a.md', content: '# A\n\none\n', message: 'create' })).doc!.id;
    },
  },
  { op: 'edit', who: 'alphabot', run: (c, s) => c.call('edit', { id: s.doc, edits: [{ old_text: 'one', new_text: 'two' }], message: 'edit' }) },
  { op: 'revert', who: 'alphabot', run: (c, s) => c.call('revert', { id: s.doc, to_rev: 1, message: 'back' }) },
  { op: 'move', who: 'alphabot', run: (c, s) => c.call('move', { id: s.doc, to_path: 'b.md' }) },
  { op: 'delete', who: 'alphabot', run: (c, s) => c.call('delete', { id: s.doc }) },
  // restore, propose and proposal_withdraw are outside the agent core (1.20): a superadmin calls them; every core
  // write is made by the plain agent.
  { op: 'restore', who: 'alice', run: (c, s) => c.call('restore', { id: s.doc }) },
  {
    op: 'propose',
    who: 'alice',
    run: async (c, s) => {
      s.proposal = (await c.call<{ proposal: Proposal }>('propose', { space: 'shared', path: 'p.md', content: '# P\n', message: 'idea' })).proposal.id;
      s.proposal2 = (await c.call<{ proposal: Proposal }>('propose', { space: 'shared', path: 'q.md', content: '# Q\n', message: 'idea' })).proposal.id;
    },
  },
  { op: 'proposal_withdraw', who: 'alice', run: (c, s) => c.call('proposal_withdraw', { id: s.proposal }) },
  // The curator agent (admin of shared through curators) decides with its curator tools.
  { op: 'proposal_decide', who: 'alice-assistant', run: (c, s) => c.call('proposal_decide', { id: s.proposal2, decision: 'accept' }) },
  {
    op: 'space_rules_approve',
    who: 'alice',
    run: async (c) => {
      const { doc } = await w.client('alphabot').call<WriteResult>('write', { space: 'proj-alpha', path: 'AGENTS.md', content: '# Rules\n', message: 'rules' });
      return c.call('space_rules_approve', { id: doc!.id, rev: 1 });
    },
  },
  {
    op: 'handoff_send',
    who: 'alphabot',
    run: async (c, s) => {
      s.msg = (await c.call<{ message: { id: string } }>('handoff_send', { to: 'alice', title: 'Hello', body: 'A note.' })).message.id;
    },
  },
  { op: 'handoff_ack', who: 'alice', run: (c, s) => c.call('handoff_ack', { id: s.msg, expected_rev: 1, status: 'received' }) },
  { op: 'profile_update', who: 'alphabot', run: (c) => c.call('profile_update', { what_i_do: 'Writes the alpha notes.', contact: 'handoff' }) },
  // UI v2 (contract 1.21): a person's own pin, an own-record write.
  { op: 'space_pin', who: 'alice', run: (c) => c.call('space_pin', { space: 'shared', pinned: true }) },
  // Secret channels (1.25): ephemeral, so the core writes the row of each transition itself.
  {
    op: 'secret_open',
    who: 'alphabot',
    run: async (c, s) => {
      s.chan = (await c.call<{ channel_id: string }>('secret_open', { pubkey: DUMMY_KEY, names: ['A_KEY'], sender: 'betabot' })).channel_id;
    },
  },
  { op: 'secret_send', who: 'betabot', run: (c, s) => c.call('secret_send', { channel_id: s.chan, receiver: 'alphabot', names: ['A_KEY'], enc: DUMMY_KEY, ct: 'AAAA' }) },
  {
    op: 'secret_ack',
    who: 'alphabot',
    run: async (c, s) => {
      await c.call('secret_wait', { channel_id: s.chan, wait_seconds: 0 });
      return c.call('secret_ack', { channel_id: s.chan, outcome: 'installed', sink: 'env' });
    },
  },
  {
    op: 'secret_cancel',
    who: 'alphabot',
    run: async (c) => {
      const id = (await c.call<{ channel_id: string }>('secret_open', { pubkey: DUMMY_KEY, names: ['A_KEY'], sender: 'betabot' })).channel_id;
      return c.call('secret_cancel', { channel_id: id });
    },
  },
];

/** A 32-byte dummy key, base64url (the server checks only its shape). */
const DUMMY_KEY = 'A'.repeat(43);

describe('audit of write operations', () => {
  it('the table covers every write operation in the registry', () => {
    const writes = listOps()
      .filter((o) => o.effect === 'write' && !o.removed)
      .map((o) => o.name)
      .sort();
    expect(STEPS.map((s) => s.op).sort()).toEqual(writes);
  });

  it('each one leaves an ok row for its caller', async () => {
    const s = {} as State;
    for (const step of STEPS) {
      const before = (h.core.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM audit').get() as { id: number }).id;
      await step.run(w.client(step.who), s);
      const rows = h.core.db
        .prepare("SELECT principal_id FROM audit WHERE id > ? AND op = ? AND outcome = 'ok'")
        .all(before, step.op) as { principal_id: string }[];
      expect(rows.map((r) => r.principal_id), step.op).toContain(w.principals[step.who].id);
    }
  });

  it('profile_update records which fields changed, not their text', async () => {
    await w.client('alphabot').call('profile_update', { what_i_do: 'Writes the alpha notes.' });
    const row = h.core.db.prepare("SELECT detail FROM audit WHERE op = 'profile_update'").get() as { detail: string };
    expect(JSON.parse(row.detail)).toMatchObject({ fields: ['what_i_do'] });
    expect(row.detail).not.toContain('alpha notes');
  });
});
