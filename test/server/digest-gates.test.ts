// Release gates of the W4 slice (spec §9.4, §9.4.1 T1–T3) for `digest` and `history.summary`. The world is the §9.4
// world (test/helpers/uiworld.ts); the large-ACL twin of review W4 blocker 1 is test/server/digest-large-acl.test.ts.
// A "complete envelope" is the HTTP status, the headers the API sets (all but the transport's date/connection/keep-alive)
// and the body, with cursor *values* masked and their presence kept; every page is followed with the credential that
// received the cursor. T1 compares one world before and after the hidden content is added (the visible rows and their
// ids are the same in both); T2 reuses issued cursors after each revocation; T3 checks digest mail per caller against
// that caller's own `read`. Order: T1, T3, then T2 (which revokes grants and archives old-space).
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bumpAcl } from '../../src/core/access/snapshot.js';
import { pathKey } from '../../src/core/paths.js';
import { insertProposal, type ProposalRow } from '../../src/store/proposals.js';
import type { WriteResult } from '../helpers/api.js';
import type { Client, RawResponse } from '../helpers/clients/index.js';
import { RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { buildUiWorld, missingShape, type UiName, type UiSpace, type UiWorld, type WMsg } from '../helpers/uiworld.js';

const TZ = 'Europe/Berlin';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

interface Ev {
  id: string;
  verb: string;
  actor: { name: string };
  objects: { kind: string; id: string; space: string; path?: string }[];
  space: string;
  note?: { code: string; args: string[] };
  from_path?: string;
}
interface Out {
  days: { date: string; events: Ev[] }[];
  totals?: unknown;
  next_cursor?: string;
}

const TRANSPORT_HEADERS = new Set(['date', 'connection', 'keep-alive']);
/** The complete public envelope of a response: status, API-set headers and body, cursor values masked. */
function envelope(r: RawResponse): string {
  const mask = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(mask);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, /cursor$/.test(k) && typeof x === 'string' ? '<cursor>' : mask(x)]));
    }
    return v;
  };
  const headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !TRANSPORT_HEADERS.has(k.toLowerCase())).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify({ status: r.status, headers, body: mask(JSON.parse(r.text)) });
}
/** Every page of an op, each cursor followed with the same credential; the envelopes in order. */
async function walk(c: Client, op: string, input: Record<string, unknown>): Promise<{ envelopes: string[]; events: Ev[]; texts: string[] }> {
  const envelopes: string[] = [];
  const events: Ev[] = [];
  const texts: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 400; i++) {
    const r = await c.raw<Out>(op, { ...input, ...(cursor ? { cursor } : {}) });
    envelopes.push(envelope(r));
    texts.push(r.text);
    if (!r.body.ok) return { envelopes, events, texts };
    events.push(...(r.body.result.days ?? []).flatMap((d) => d.events));
    cursor = r.body.result.next_cursor;
    if (!cursor) return { envelopes, events, texts };
  }
  throw new Error('too many pages');
}
const noLeak = (text: string, markers: readonly string[], where: string): void => {
  const lower = text.toLowerCase();
  for (const m of markers) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 16)}`).toBe(false);
};
const ofObject = (evs: Ev[], id: string): Ev[] => evs.filter((e) => e.objects.some((o) => o.id === id));

// --- The §9.4 world ------------------------------------------------------------------------------------------------

let h: Harness;
let u: UiWorld;

beforeAll(async () => {
  h = await startHarness();
  u = await buildUiWorld(h);
}, 180_000);
afterAll(async () => {
  await h?.close();
});

async function write(who: UiName, space: string, path: string, content = `# ${path.split('/').pop()}\n\nText.\n`): Promise<string> {
  const cur = await u.client('alice').raw<{ doc: { rev: number } }>('read', { space, path, format: 'meta' });
  const expected = cur.body.ok ? { expected_rev: cur.body.result.doc.rev } : {};
  return (await u.client(who).call<WriteResult>('write', { space, path, content, message: `w ${path}`, ...expected })).doc!.id;
}
async function propose(who: UiName, space: string, path: string, content: string, expectedRev?: number): Promise<string> {
  const r = await u.client(who).call<WriteResult>('write', { space, path, content, message: `proposal ${path}`, ...(expectedRev ? { expected_rev: expectedRev } : {}) });
  if (r.status !== 'proposed' || !r.proposal) throw new Error(`not a proposal: ${space}/${path}`);
  return r.proposal.id;
}
const send = async (from: UiName, to: string, title: string, extra: Record<string, unknown> = {}): Promise<WMsg> =>
  (await u.client(from).call<{ message: WMsg }>('handoff_send', { to, title, body: `${title}.`, ...extra })).message;
/** Fixture: moves a document to another space (the admin transfer path; ordinary `move` refuses other spaces). */
function transfer(docId: string, space: UiSpace, path: string): void {
  h.core.db.prepare('UPDATE documents SET space_id = ?, path = ?, path_key = ? WHERE id = ?').run(u.spaces[space].id, path, pathKey(path), docId);
  bumpAcl(h.core);
}

describe('T1: invisible-world differential for digest and history.summary', () => {
  it('bob (path admin) and olga (overseer with a narrower deny): complete walks equal with > 2,000 hidden proposals ahead of a visible one, hidden edits, gammabot and pathbot as a person; alice sees the change', async () => {
    // Visible: a proposal bob and olga may see, made before the hidden ones (so it sits behind them in every scan),
    // and enough documents for several full pages.
    u.grant('proj-alpha', 'bob-helper', 'propose', { path: 'team/review/' });
    await write('alice', 'proj-alpha', 'team/review/gate.md', '# Gate\n\nv1\n');
    const visibleProposal = await propose('bob-helper', 'proj-alpha', 'team/review/gate.md', '# Gate\n\nv2\n', 1);
    for (let i = 0; i < 6; i++) await write('bob-helper', 'proj-alpha', `gate/d${i}.md`);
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

    // Hidden content. > 2,000 open proposals under proj-alpha/private/ (newest, so the first scanned batches are all
    // hidden), by direct row inserts (no operation makes thousands of proposals on demand).
    const template = h.core.db.prepare('SELECT space_id, content_hash FROM proposals WHERE id = ?').get(visibleProposal) as Pick<ProposalRow, 'space_id' | 'content_hash'>;
    const now = h.clock.now();
    h.core.db.transaction(() => {
      for (let i = 0; i < 2_100; i++) {
        const row: ProposalRow = {
          id: ulid(now),
          space_id: template.space_id,
          doc_id: null,
          path: `private/hidden-${i}.md`,
          base_rev: 0,
          content_hash: template.content_hash,
          message: `hidden proposal ${u.canary.privateWord}`,
          author_id: u.principals.alphabot.id,
          author_trust: 'trusted',
          status: 'open',
          created_at: now + (i % 7),
          decided_by: null,
          decided_at: null,
          decision_note: null,
          result_seq: null,
        };
        insertProposal(h.core.db, row);
      }
    })();
    await write('alphabot', 'proj-alpha', 'private/salary.md', `# Salary ${u.canary.privateWord}\n\nedited\n`);
    await write('alphabot', 'proj-alpha', 'private/gate-new.md', `# New ${u.canary.privateWord}\n`);
    await write('gammabot', 'proj-beta', 'gamma/gate.md', `# Gamma ${u.canary.gammaWord}\n`);
    await propose('gammabot', 'proj-beta', 'review/gate.md', `# Gamma gate ${u.canary.gammaWord}\n`);
    await send('alice-helper', 'alphabot', `Private gate ${u.canary.privateWord}`);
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
