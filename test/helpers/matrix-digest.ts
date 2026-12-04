// The digest row of the §9.4 matrix on the W1 world (test/helpers/uiworld.ts), shared by test/server/digest.test.ts
// (W4, where the cells were written) and test/server/ui-v2-isolation.test.ts (W1's matrix): both files run these very
// checks on their world. Run in this order; the last one archives old-space.
import { expect } from 'vitest';
import { idAt, type DigestEvent, type DigestOut } from '../../src/core/digest.js';
import type { Client, RawResponse } from './clients/index.js';
import { missingShape, type UiName, type UiWorld } from './uiworld.js';

const TZ = 'Europe/Berlin';
type Ev = DigestEvent & { date: string };

/** The digest cells; `getU` returns the world of the calling file (built in its beforeAll). */
export function digestMatrix(getU: () => UiWorld) {
  const dg = (who: UiName, input: Record<string, unknown> = {}): Promise<DigestOut> => getU().client(who).call<DigestOut>('digest', { tz: TZ, ...input });
  const rawDg = (who: UiName, input: Record<string, unknown> = {}): Promise<RawResponse> => getU().client(who).raw('digest', { tz: TZ, ...input });
  const flat = (o: DigestOut): Ev[] => o.days.flatMap((d) => d.events.map((e) => ({ ...e, date: d.date })));
  /** Every page (limit 100), with the credential that received the cursor. */
  async function allEvents(c: Client, input: Record<string, unknown> = {}): Promise<Ev[]> {
    const out: Ev[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const page = await c.call<DigestOut>('digest', { tz: TZ, limit: 100, ...input, ...(cursor ? { cursor } : {}) });
      out.push(...flat(page));
      cursor = page.next_cursor;
      if (!cursor) return out;
    }
    throw new Error('too many pages');
  }
  const ofObject = (evs: Ev[], id: string): Ev[] => evs.filter((e) => e.objects.some((o) => o.id === id));
  const noLeak = (text: string, markers: readonly string[], where: string): void => {
    const lower = text.toLowerCase();
    for (const m of markers) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 16)}`).toBe(false);
  };

  return {
    'digest × proj-beta: author:gammabot ≡ author:no-such; space:proj-beta ≡ missing slug; no proj-beta event': async () => {
      const u = getU();
      for (const extra of [{}, { per_actor: 1 }, { kinds: ['docs', 'notes', 'proposals'] }]) {
        expect(missingShape(await rawDg('bob', { author: 'gammabot', ...extra }))).toBe(missingShape(await rawDg('bob', { author: 'no-such', ...extra })));
        expect(missingShape(await rawDg('bob', { space: 'proj-beta', ...extra }))).toBe(missingShape(await rawDg('bob', { space: 'no-such-space', ...extra })));
      }
      for (const input of [{ limit: 100 }, { per_actor: 1, notable_only: true }, { author: 'alphabot' }, { author: 'bob-helper' }]) {
        noLeak((await rawDg('bob', input)).text, u.hiddenForBob(), `digest ${JSON.stringify(input)}`);
      }
      // Positive control: alice sees gammabot's work.
      expect(flat(await dg('alice', { author: 'gammabot' })).length).toBeGreaterThan(0);
    },
    'digest × thread between two others: absent, also from totals and per_actor': async () => {
      const u = getU();
      const hidden = [u.mail.privateRoot.id, u.mail.privateReply.id, u.mail.deniedRoot.id, u.mail.deniedReply.id, 'Private plan'];
      for (const input of [{ limit: 100 }, { kinds: ['mail'] }, { per_actor: 1 }, { author: 'alice-helper' }, { author: 'alphabot' }]) {
        noLeak((await rawDg('bob', input)).text, hidden, `digest ${JSON.stringify(input)}`);
      }
      // bob sees exactly one message from alphabot before this file's tests (the visible reply) and one to it (the
      // visible root); the denied root/reply and the private thread are not counted.
      const t = await dg('bob', { author: 'alphabot', until: idAt(u.mail.bobToMailbot.id)! + 1 });
      expect(t.totals).toMatchObject({ sent: 1, received: 1 });
      const ah = await dg('bob', { author: 'alice-helper', until: idAt(u.mail.bobToMailbot.id)! + 1, kinds: ['mail'] });
      expect(ah.totals).toMatchObject({ sent: 1, received: 0 });
      expect(flat(await dg('bob', { per_actor: 1 })).some((e) => e.verb === 'mail.thread')).toBe(false);
    },
    'digest × ext-carol / erin: not_found': async () => {
      const u = getU();
      for (const who of ['ext-carol', 'erin'] as const) {
        const r = await u.client(who).raw('digest', { tz: TZ });
        expect(r.body, who).toMatchObject({ ok: false, error: { code: 'not_found' } });
      }
      const erin = await u.session('erin');
      expect((await erin.raw('digest', { tz: TZ })).body).toMatchObject({ ok: false, error: { code: 'not_found' } });
      // Every agent: unknown op (plain, curator, admin-capable).
      for (const who of ['bob-helper', 'alice-assistant', 'ops-admin', 'alphabot'] as const) {
        expect((await u.client(who).raw('digest', { tz: TZ })).body, who).toMatchObject({ ok: false, error: { code: 'not_found' } });
      }
    },
    'digest × old-indexer: its earlier proj-alpha edits stay; its per_actor row is there with a notable visible event, with no disabled marker': async () => {
      const u = getU();
      const evs = await allEvents(u.client('bob'));
      expect(ofObject(evs, u.docs.indexerDoc)).toEqual([expect.objectContaining({ verb: 'doc.created', routine: false, actor: { name: 'old-indexer', kind: 'agent', trust: 'trusted' } })]);
      const r = await rawDg('bob', { per_actor: 1, notable_only: true, limit: 100 });
      const row = flat((r.body as { ok: true; result: DigestOut }).result).find((e) => e.actor.name === 'old-indexer');
      expect(row).toMatchObject({ verb: 'doc.created', objects: [{ id: u.docs.indexerDoc }] });
      expect(r.text).not.toMatch(/disabled/i);
      expect((await u.client('old-indexer').raw('digest', { tz: TZ })).status).toBe(401);
    },
    'digest × old-space: events vanish after archiving': async () => {
      const u = getU();
      const ids = [u.mail.oldSpaceToBob.id, u.docs.oldProposal, u.docs.oldDoc];
      const before = await allEvents(u.client('bob'));
      for (const id of ids) expect(ofObject(before, id).length, id).toBeGreaterThan(0);
      // Waiting items of bob are marked (already above): the message to him and the proposal he can decide.
      expect(ofObject(before, u.mail.oldSpaceToBob.id)[0]!.waiting_item).toBe(u.mail.oldSpaceToBob.id);
      expect(ofObject(before, u.docs.oldProposal).find((e) => e.verb === 'proposal.made')!.waiting_item).toBe(u.docs.oldProposal);
      u.archiveOldSpace();
      const r = await rawDg('bob', { limit: 100 });
      const after = await allEvents(u.client('bob'));
      expect(after.some((e) => e.space === 'old-space' || e.objects.some((o) => o.space === 'old-space'))).toBe(false);
      noLeak(r.text, ids, 'digest after archiving');
      // alice-helper's one message bob could see was in old-space.
      expect((await dg('bob', { author: 'alice-helper', kinds: ['mail'] })).totals).toMatchObject({ sent: 0, received: 0 });
    },
  } satisfies Record<string, () => Promise<void>>;
}
