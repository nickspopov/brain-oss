// Release gates T3 and T2 of the W4 slice (spec §9.4, §9.4.1) for `digest` and `history.summary`. The world is the §9.4
// world (test/helpers/uiworld.ts) with the T1 gate content (`seedGate` + `seedHidden`: > 2,000 hidden open proposals
// ahead of a visible one), as when the gates were one file; T1 is in digest-gates-t1.test.ts. T3 checks digest mail per
// caller against that caller's own `read`; T2 reuses issued cursors after each revocation. Order: T3, then T2 (which
// revokes grants and archives old-space).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { DAY, gateKit, MIN, noLeak, ofObject, TZ, walk, type Out } from '../helpers/digestgates.js';
import { buildUiWorld, missingShape, type UiName, type UiWorld, type WMsg } from '../helpers/uiworld.js';

let h: Harness;
let u: UiWorld;

beforeAll(async () => {
  h = await startHarness();
  u = await buildUiWorld(h);
}, 180_000);
afterAll(async () => {
  await h?.close();
});

const { write, propose, send, transfer, seedGate, seedHidden } = gateKit(
  () => h,
  () => u,
);

describe('T3: mail ACL and partial threads in digest', () => {
  it('per caller, digest mail is exactly the messages that caller can read outside message-only spaces; partial threads count only visible rows', async () => {
    // olga: a non-superadmin overseer of studio with a narrower deny on dora's folder.
    u.grant('studio', 'olga', 'admin');
    u.grant('studio', 'olga', 'none', { path: 'dora/' });
    u.grant('studio', 'alice', 'write');
    const doraToAlice = await send('dora', 'alice', 'Studio question from dora', { space: 'studio' });
    const m = u.mail;
    const candidates: WMsg[] = [
      m.privateRoot, m.privateReply, m.deniedRoot, m.deniedRootReply, m.visibleRoot, m.deniedReply, m.carolToBob, m.indexerToBob,
      m.oldSpaceToBob, m.bobToMailbot, m.studioToDora, doraToAlice, ...m.doraSent.slice(0, 6), ...m.doraReceived.slice(0, 6),
    ];
    const handoff = new Set([...m.doraSent, ...m.doraReceived].map((x) => x.id));
    for (const who of ['bob', 'alice', 'olga', 'dora'] as const) {
      const c = u.client(who);
      const shown = new Set((await walk(c, 'digest', { tz: TZ, kinds: ['mail'], limit: 100 })).events.flatMap((e) => e.objects.map((o) => o.id)));
      const expected = new Set<string>();
      for (const x of candidates) {
        const readable = (await c.raw('read', { id: x.id })).status === 200;
        // dora is a Guest in handoff: her own handoff mail stays readable but is in no new view (§9.0.2g).
        if (readable && !(who === 'dora' && handoff.has(x.id))) expected.add(x.id);
      }
      const inCandidates = new Set([...shown].filter((id) => candidates.some((x) => x.id === id)));
      expect([...inCandidates].sort(), who).toEqual([...expected].sort());
      expect(expected.size, who).toBeGreaterThan(0);
      // Everyone but the superadmin has negatives among the candidates.
      if (who !== 'alice') expect(candidates.length - expected.size, who).toBeGreaterThan(0);
    }
    // Positive and negative pairs named in §9.4.1 T3.
    const ids = async (who: UiName) => new Set((await walk(u.client(who), 'digest', { tz: TZ, kinds: ['mail'], limit: 100 })).events.flatMap((e) => e.objects.map((o) => o.id)));
    const olga = await ids('olga');
    expect(olga.has(doraToAlice.id)).toBe(true);
    expect(olga.has(m.studioToDora.id)).toBe(false);
    const alice = await ids('alice');
    for (const x of [m.privateRoot, m.privateReply, m.deniedRoot, m.deniedReply, m.studioToDora]) expect(alice.has(x.id), x.title).toBe(true);
    // bob: a visible reply with a denied root, and the inverse — one event each, counting only the visible rows.
    const bob = (await walk(u.client('bob'), 'digest', { tz: TZ, kinds: ['mail'], limit: 100 })).events;
    const replyEv = ofObject(bob, m.deniedRootReply.id);
    expect(replyEv).toEqual([expect.objectContaining({ actor: { name: 'alphabot' }, objects: [expect.objectContaining({ id: m.deniedRootReply.id })] })]);
    expect(replyEv[0]!.note!.args.slice(0, 2)).toEqual(['1', '0']);
    const rootEv = ofObject(bob, m.visibleRoot.id);
    expect(rootEv[0]!.objects.map((o) => o.id)).toEqual([m.visibleRoot.id]);
    expect(rootEv[0]!.note!.args.slice(0, 2)).toEqual(['1', '0']);
    expect(ofObject(bob, m.deniedRoot.id)).toEqual([]);
    expect(ofObject(bob, m.deniedReply.id)).toEqual([]);
    // No resolver and no resolution in any new output.
    for (const who of ['bob', 'alice', 'olga', 'dora'] as const) {
      const text = (await walk(u.client(who), 'digest', { tz: TZ, limit: 100 })).texts.join('\n');
      noLeak(text, ['Report filed', 'Not this week', 'resolved_by', 'resolver', 'mail.closed'], `${who} digest`);
    }
  }, 180_000);
});

describe('T2: revocation while state survives (issued cursors reused)', () => {
  // The state T2 ran in when it followed T1 in one file: the T1 gate content, visible and hidden.
  beforeAll(async () => {
    await seedHidden(await seedGate());
  }, 180_000);

  /** Page one now; `revoke`; then the old cursor continued. The continuation must be the fresh eligible list after page one. */
  async function resume(who: UiName, input: Record<string, unknown>, revoke: () => Promise<void> | void, gone: readonly string[], control: string): Promise<void> {
    const c = u.client(who);
    const first = await c.call<Out>('digest', input);
    expect(first.next_cursor).toBeDefined();
    const firstIds = first.days.flatMap((d) => d.events.map((e) => e.id));
    const firstObjects = first.days.flatMap((d) => d.events.flatMap((e) => e.objects.map((o) => o.id)));
    for (const id of gone) expect(firstObjects, 'the revoked item must lie after page one').not.toContain(id);
    await revoke();
    const rest = await walk(c, 'digest', { ...input, cursor: first.next_cursor });
    for (const e of rest.envelopes) expect(JSON.parse(e).status).toBe(200);
    const fresh = await walk(c, 'digest', input);
    expect([...firstIds, ...rest.events.map((e) => e.id)]).toEqual(fresh.events.map((e) => e.id));
    for (const id of gone) {
      expect(ofObject(rest.events, id)).toEqual([]);
      noLeak(rest.texts.join('\n') + fresh.texts.join('\n'), [id], 'resumed digest');
    }
    expect(ofObject([...first.days.flatMap((d) => d.events), ...rest.events], control).length).toBeGreaterThan(0);
  }

  it('deny one document, deny one path, transfer to another space, move into a denied prefix (and out again)', async () => {
    const t0 = h.clock.now();
    const docs: string[] = [];
    const paths = ['rev/d0.md', 'rev/d1.md', 'rev/d2.md', 'rev/d3.md', 'rev/p/d4.md', 'rev/d5.md', 'rev/d6.md', 'rev/d7.md'];
    for (const p of paths) {
      docs.push(await write('bob-helper', 'proj-alpha', p));
      h.clock.advance(MIN);
    }
    const input = { tz: TZ, since: t0 - 1, until: t0 + DAY, kinds: ['docs'], space: 'proj-alpha', limit: 2 };
    const control = docs[0]!;
    const missing = missingShape(await u.client('bob').raw('history', { id: RANDOM_ID, summary: true }));
    const gone = async (id: string) => expect(missingShape(await u.client('bob').raw('history', { id, summary: true }))).toBe(missing);
    await resume('bob', input, () => u.grant('proj-alpha', 'bob', 'none', { docId: docs[5]! }), [docs[5]!], control);
    await gone(docs[5]!);
    await resume('bob', input, () => u.grant('proj-alpha', 'bob', 'none', { path: 'rev/p/' }), [docs[4]!], control);
    await gone(docs[4]!);
    await resume('bob', input, () => transfer(docs[3]!, 'proj-beta', 'moved/d3.md'), [docs[3]!], control);
    await gone(docs[3]!);
    await resume('bob', input, async () => void (await u.client('bob-helper').call('move', { id: docs[2]!, to_path: 'private/d2.md' })), [docs[2]!], control);
    await gone(docs[2]!);
    // Out of the denied prefix again: it comes back; the hidden former path is never shown (the earlier, visible one may be).
    await u.client('bob-helper').call('move', { id: docs[2]!, to_path: 'rev/d2-back.md' });
    const back = ofObject((await walk(u.client('bob'), 'digest', { ...input, until: h.clock.now() + DAY, limit: 100 })).events, docs[2]!);
    const moved = back.filter((e) => e.verb === 'doc.moved');
    expect(moved.length).toBeGreaterThan(0);
    for (const e of moved) expect(e.from_path).not.toBe('private/d2.md');
    noLeak(JSON.stringify(back), ['private/d2'], 'moved back');
    expect((await u.client('bob').raw('history', { id: docs[2]!, summary: true })).status).toBe(200);
  }, 180_000);

  it('revoke target admin (proposals leave) and archive a space (its events leave); bob is no superadmin, alice still sees archives', async () => {
    // Proposals, newest first: alice-helper's in old-space (page one, kept), bob-helper's in team/review/ (revoked).
    const teamProposal = await propose('bob-helper', 'proj-alpha', 'team/review/t2.md', '# T2\n');
    h.clock.advance(MIN);
    const oldNew = await propose('alice-helper', 'old-space', 'review/t2-new.md', '# T2 new\n');
    const input = { tz: TZ, kinds: ['proposals'], limit: 1 };
    await resume('bob', input, () => u.grant('proj-alpha', 'bob', 'read', { path: 'team/' }), [teamProposal], u.docs.oldProposal);
    expect((await u.client('bob').raw('proposal_get', { id: teamProposal })).status).toBe(404);
    // Archive old-space: every event there leaves (message, proposals, document); a proj-alpha creation stays. Two
    // newer documents make page one.
    await write('bob-helper', 'proj-alpha', 'rev/after-1.md');
    await write('bob-helper', 'proj-alpha', 'rev/after-2.md');
    await resume('bob', { tz: TZ, limit: 2 }, () => u.archiveOldSpace(), [u.mail.oldSpaceToBob.id, u.docs.oldProposal, oldNew, u.docs.oldDoc], u.docs.alphaReadme);
    const alice = (await walk(u.client('alice'), 'digest', { tz: TZ, limit: 100 })).events;
    expect(ofObject(alice, u.docs.oldProposal).length).toBeGreaterThan(0);
  }, 300_000);
});
