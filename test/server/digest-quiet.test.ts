// digest and history.summary for a person who is also a Guest (W4 integration; spec §9.0.2g, §9.4.1 T1). digest is a
// people-only UI op (`peopleOnlyUi`): its complete REST envelope — status, API-set headers, every page — must not depend
// on the Guest mailbox, so it is compared between twin worlds (cloned from one database, `VACUUM INTO`) that differ
// only in > 50 pending Guest messages to dora. history is a legacy op (agents use it too) and keeps its legacy hint;
// `summary: true` must add nothing that depends on the Guest mailbox either.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setGrant } from '../../src/core/grants.js';
import { createPrincipal } from '../../src/core/principals.js';
import { createSpace } from '../../src/core/spaces.js';
import { issueToken } from '../../src/core/tokens.js';
import { getOp } from '../../src/ops/registry.js';
import type { Role } from '../../src/store/types.js';
import { makeClient, type Client } from '../helpers/clients/index.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes, cloneHarness, type envelopeOf } from '../helpers/twin.js';
import { sessionLogin } from '../helpers/uiworld.js';

const DORA_PASSWORD = 'digest-quiet-dora-password-123';
/** Pending Guest messages to dora in the "many" world: more than the 50 rows handoff_inbox shows. */
const GUEST_PENDING = 56;
/** Of those, already received at their current content. */
const GUEST_RECEIVED = 6;
const STUDIO_MAIL = ['Studio plan one', 'Studio plan two', 'Studio plan three'];
const RECIPES = ['soup.md', 'bread.md', 'salad.md', 'stew.md'];

type Env = ReturnType<typeof envelopeOf>;
interface Worlds {
  none: Record<'token' | 'session', Client>;
  many: Record<'token' | 'session', Client>;
}

let none: Harness;
let many: Harness;
let w: World;
let worlds: Worlds;
let soupId: string;
let studioMsgId: string;

const sid = (h: Harness, slug: string): string => (h.core.db.prepare('SELECT id FROM spaces WHERE slug = ?').get(slug) as { id: string }).id;
const pid = (h: Harness, name: string): string => (h.core.db.prepare('SELECT id FROM principals WHERE name = ?').get(name) as { id: string }).id;
function grant(h: Harness, space: string, who: string, role: Role): void {
  setGrant(h.core, { spaceId: sid(h, space), scope: 'space', pathPrefix: null, docId: null, role, subjectType: 'principal', subjectId: pid(h, who) }, w.principals.alice.id);
}

beforeAll(async () => {
  // --- the common world: dora is Guest on handoff, writer in the inbox space studio, reader of recipes --------------
  many = await startHarness();
  w = buildWorld(many);
  const alice = w.client('alice');
  const dora = createPrincipal(many.core, { name: 'dora', kind: 'human', trust: 'trusted', password: DORA_PASSWORD }, w.principals.alice.id);
  const doraToken = issueToken(many.core, dora.id, { label: 'dora test', createdBy: w.principals.alice.id }).token;
  createSpace(many.core, { slug: 'studio', name: 'Studio', inbox: true }, w.principals.alice.id);
  grant(many, 'handoff', 'dora', 'guest');
  grant(many, 'recipes', 'dora', 'read');
  grant(many, 'studio', 'dora', 'write');
  // Visible activity for dora in both worlds: documents in recipes (one edited twice), studio mail to her, and her own
  // message in handoff (a message-only space for her: never in digest).
  for (const path of RECIPES) {
    const r = await alice.call<{ doc: { id: string } }>('write', { space: 'recipes', path, content: `# ${path}\n\nFirst.\n`, message: 'seed' });
    if (path === 'soup.md') soupId = r.doc.id;
  }
  await alice.call('write', { space: 'recipes', path: 'soup.md', content: '# soup.md\n\nSecond.\n', message: 'more', expected_rev: 1 });
  await alice.call('write', { space: 'recipes', path: 'soup.md', content: '# soup.md\n\nThird.\n', message: 'more', expected_rev: 2 });
  for (const title of STUDIO_MAIL) {
    const m = await alice.call<{ message: { id: string } }>('handoff_send', { to: 'dora', title, body: `${title}.`, space: 'studio' });
    studioMsgId ??= m.message.id;
  }
  await makeClient('rest', many, doraToken).call('handoff_send', { to: 'alice', title: 'Dora plan in handoff', body: 'Plan.', space: 'handoff' });

  // --- the twin: a copy now; then only `many` gets > 50 pending Guest messages to dora -------------------------------
  none = await cloneHarness(many);
  for (let i = 0; i < GUEST_PENDING; i++) {
    await alice.call('handoff_send', { to: 'dora', title: `Handoff plan for dora ${i}`, body: `Guest mail ${i}.`, space: 'handoff' });
  }
  many.core.db
    .prepare('UPDATE handoff_messages SET received_rev = content_rev, received_at = ? WHERE doc_id IN (SELECT m.doc_id FROM handoff_messages m JOIN documents d ON d.id = m.doc_id WHERE m.recipient_id = ? AND d.space_id = ? ORDER BY m.doc_id LIMIT ?)')
    .run(many.core.now(), dora.id, sid(many, 'handoff'), GUEST_RECEIVED);

  const clients = async (h: Harness) => ({ token: makeClient('rest', h, doraToken), session: await sessionLogin(h, 'dora', DORA_PASSWORD) });
  worlds = { none: await clients(none), many: await clients(many) };
}, 180_000);

afterAll(async () => {
  await none?.close();
  await many?.close();
});

const CREDS = ['token', 'session'] as const;

describe('digest for a person who is also a Guest: 0 versus > 50 pending Guest messages (§9.0.2g, T1)', () => {
  it('digest is a people-only UI op; history (a legacy op agents use) is not', () => {
    expect(getOp('digest')!.peopleOnlyUi).toBe(true);
    expect(getOp('history')!.peopleOnlyUi).toBeUndefined();
    expect([...getOp('history')!.expose].sort()).toEqual(['mcp', 'mcpl', 'rest']);
  });

  it('complete envelopes of every page are equal in both worlds, for both credentials; several inputs take ≥ 2 pages', async () => {
    const inputs: Record<string, unknown>[] = [
      { tz: 'UTC' },
      { tz: 'UTC', limit: 2 },
      { tz: 'UTC', limit: 1 },
      { tz: 'UTC', kinds: ['mail'], limit: 1 },
      { tz: 'UTC', kinds: ['docs'], limit: 2 },
      { tz: 'UTC', space: 'handoff' },
      { tz: 'UTC', space: 'studio', limit: 1 },
      { tz: 'UTC', per_actor: 1 },
      { tz: 'UTC', notable_only: true, limit: 2 },
      { tz: 'UTC', author: 'alice', limit: 2 },
      { tz: 'UTC', author: 'dora' },
    ];
    let multi = 0;
    for (const cred of CREDS) {
      for (const input of inputs) {
        const label = `${cred} digest ${JSON.stringify(input)}`;
        const got0 = await allPageEnvelopes(worlds.none[cred], 'digest', input);
        const gotMany = await allPageEnvelopes(worlds.many[cred], 'digest', input);
        expect(gotMany, label).toEqual(got0);
        for (const e of got0) {
          expect(e.status, label).toBe(200);
          expect(e, label).not.toHaveProperty('body.handoff');
        }
        if (got0.length >= 2) multi++;
      }
    }
    // Paging is really exercised: the limit-1/limit-2 walks take several pages (both credentials).
    expect(multi).toBeGreaterThanOrEqual(2 * 6);
  });

  it('positive controls: the compared envelopes hold dora’s studio mail and recipes edits, never the Guest mail; the legacy hint still differs', async () => {
    type Ev = { verb: string; objects: { title: string; space: string }[] };
    const events = (pages: Env[]): Ev[] =>
      pages.flatMap((p) => (p.body as { result: { days: { events: Ev[] }[] } }).result.days.flatMap((d) => d.events));
    const all = events(await allPageEnvelopes(worlds.many.token, 'digest', { tz: 'UTC', limit: 2 }));
    const mailTitles = all.filter((e) => e.verb === 'mail.thread').flatMap((e) => e.objects.map((o) => o.title));
    expect(mailTitles.sort()).toEqual([...STUDIO_MAIL].sort());
    expect([...new Set(all.filter((e) => e.verb.startsWith('doc.')).map((e) => e.objects[0]!.title))].sort()).toEqual([...RECIPES].sort());
    expect(all.filter((e) => e.verb === 'doc.edited').map((e) => e.objects[0]!.title)).toEqual(['soup.md']);
    expect(all.flatMap((e) => e.objects).some((o) => o.space === 'handoff')).toBe(false);
    // totals count only eligible mail: alice sent 3 studio messages to dora (and 56 more in handoff, which do not count).
    const totals = (await worlds.many.token.call<{ totals: { sent: number; received: number } }>('digest', { tz: 'UTC', author: 'alice' })).totals;
    expect(totals).toMatchObject({ sent: STUDIO_MAIL.length, received: 0 });
    const doraTotals = (await worlds.many.token.call<{ totals: { sent: number; received: number } }>('digest', { tz: 'UTC', author: 'dora' })).totals;
    // dora received the 3 studio messages (and 56 more in handoff, which do not count).
    expect(doraTotals).toMatchObject({ sent: 0, received: STUDIO_MAIL.length });
    // The twin is real: the legacy hint on an existing op counts the Guest inbox in `many` only.
    const hint = async (c: Client) => ((await c.raw('spaces', {})).body as { handoff?: { inbox_waiting: number } }).handoff?.inbox_waiting;
    expect(await hint(worlds.none.token)).toBe(STUDIO_MAIL.length);
    expect(await hint(worlds.many.token)).toBe(STUDIO_MAIL.length + GUEST_PENDING - GUEST_RECEIVED);
  });
});

describe('history.summary adds no Guest-derived data (legacy op, not flagged)', () => {
  it('per world and credential, summary:true changes only result.summary; the summary is equal in both worlds and is the fold of the revisions', async () => {
    const refs: Record<string, unknown>[] = [{ id: soupId }, { space: 'recipes', path: 'bread.md' }, { id: studioMsgId }];
    for (const ref of refs) {
      const summaries: unknown[] = [];
      for (const world of ['none', 'many'] as const) {
        for (const cred of CREDS) {
          const label = `${world} ${cred} history ${JSON.stringify(ref)}`;
          const c = worlds[world][cred];
          const plain = await allPageEnvelopes(c, 'history', ref);
          const withSummary = await allPageEnvelopes(c, 'history', { ...ref, summary: true });
          expect(plain.length, label).toBe(1);
          expect(withSummary.length, label).toBe(1);
          const body = withSummary[0]!.body as { ok: true; result: { revisions: { author: string }[]; summary?: { total: number } } };
          expect(body.ok, label).toBe(true);
          const summary = body.result.summary;
          expect(summary?.total, label).toBe(body.result.revisions.length);
          // Everything but the summary (and the body length it adds) is the plain answer, legacy hint included.
          const { summary: _s, ...rest } = body.result;
          const { 'content-length': _l1, ...headers } = withSummary[0]!.headers;
          const { 'content-length': _l2, ...plainHeaders } = plain[0]!.headers;
          expect({ ...withSummary[0]!, headers, body: { ...body, result: rest } }, label).toEqual({ ...plain[0]!, headers: plainHeaders });
          summaries.push(summary);
        }
      }
      for (const s of summaries) expect(s).toEqual(summaries[0]);
    }
  });
});
