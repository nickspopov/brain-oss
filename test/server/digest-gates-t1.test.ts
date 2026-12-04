// Release gate T1 of the W4 slice (spec §9.4, §9.4.1 T1) for `digest` and `history.summary`: the invisible-world
// differential. The world is the §9.4 world (test/helpers/uiworld.ts); T3 and T2 are in digest-gates-t23.test.ts, the
// kit (complete envelopes, walks, the gate seeds) in test/helpers/digestgates.ts; the large-ACL twin of review W4
// blocker 1 is test/server/digest-large-acl.test.ts. T1 compares one world before and after the hidden content is added
// (the visible rows and their ids are the same in both).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bumpAcl } from '../../src/core/access/snapshot.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { DAY, gateKit, noLeak, ofObject, TZ, walk } from '../helpers/digestgates.js';
import { buildUiWorld, type UiWorld } from '../helpers/uiworld.js';

let h: Harness;
let u: UiWorld;

beforeAll(async () => {
  h = await startHarness();
  u = await buildUiWorld(h);
}, 180_000);
afterAll(async () => {
  await h?.close();
});

const { seedGate, seedHidden } = gateKit(
  () => h,
  () => u,
);

describe('T1: invisible-world differential for digest and history.summary', () => {
  it('bob (path admin) and olga (overseer with a narrower deny): complete walks equal with > 2,000 hidden proposals ahead of a visible one, hidden edits, gammabot and pathbot as a person; alice sees the change', async () => {
    // Visible: a proposal bob and olga may see, behind the hidden ones in every scan, and documents for full pages.
    const visibleProposal = await seedGate();
    const until = h.clock.now() + 30 * DAY;
    const digestInputs: Record<string, unknown>[] = [
      { tz: TZ },
      { tz: TZ, limit: 3 },
      { tz: TZ, limit: 1, kinds: ['proposals'] },
      { tz: TZ, kinds: ['proposals', 'mail'], limit: 2 },
      { tz: TZ, per_actor: 1, notable_only: true, limit: 2 },
      { tz: TZ, author: 'bob-helper', limit: 2 },
      { tz: TZ, author: 'alphabot' },
      { tz: TZ, space: 'proj-alpha', limit: 4 },
      { tz: TZ, notable_only: true, until, since: until - 31 * DAY, limit: 5 },
    ];
    const historyInputs = [{ id: u.docs.alphaReadme, summary: true }, { id: u.docs.teamPlan, summary: true, limit: 1 }, { id: u.docs.indexerDoc, summary: true }];
    const snapshot = async () => {
      const out: Record<string, string[]> = {};
      for (const who of ['bob', 'olga'] as const) {
        for (const input of digestInputs) out[`${who} digest ${JSON.stringify(input)}`] = (await walk(u.client(who), 'digest', input)).envelopes;
        for (const input of historyInputs) out[`${who} history ${JSON.stringify(input)}`] = (await walk(u.client(who), 'history', input)).envelopes;
      }
      return out;
    };
    const before = await snapshot();
    for (const who of ['bob', 'olga'] as const) {
      const evs = (await walk(u.client(who), 'digest', { tz: TZ, kinds: ['proposals'] })).events;
      expect(ofObject(evs, visibleProposal).map((e) => e.verb), who).toEqual(['proposal.made']);
      // Several full pages are compared.
      expect(before[`${who} digest ${JSON.stringify(digestInputs[1])}`]!.length, who).toBeGreaterThan(3);
    }
    const aliceProposals = async () => (await walk(u.client('alice'), 'digest', { tz: TZ, kinds: ['proposals'], limit: 100 })).events.length;
    const aliceBefore = await aliceProposals();

    // Hidden content (seedHidden): > 2,000 hidden open proposals ahead of the visible one, hidden edits, gammabot's
    // work and proposal, a hidden thread.
    await seedHidden(visibleProposal);
    h.core.db.prepare("UPDATE principals SET kind = 'human' WHERE id = ?").run(u.principals.pathbot.id);
    bumpAcl(h.core);
    try {
      const after = await snapshot();
      for (const k of Object.keys(before)) expect(after[k], k).toEqual(before[k]);
    } finally {
      h.core.db.prepare("UPDATE principals SET kind = 'agent' WHERE id = ?").run(u.principals.pathbot.id);
      bumpAcl(h.core);
    }
    for (const who of ['bob', 'olga'] as const) {
      const all = await walk(u.client(who), 'digest', { tz: TZ, limit: 100 });
      // olga's deny is only private/: team/hidden.md is hers to see.
      const markers = u.hiddenForBob().filter((x) => who === 'bob' || (x !== u.docs.teamHidden && x !== u.canary.hiddenWord));
      noLeak(all.texts.join('\n'), [...markers, 'hidden-1', 'gate-new', 'Private gate'], `${who} digest`);
    }
    // Positive control: alice (superadmin) sees the hidden proposals.
    expect(await aliceProposals()).toBeGreaterThanOrEqual(aliceBefore + 2_100);
  }, 300_000);
});

