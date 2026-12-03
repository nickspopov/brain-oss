// UI v2 non-leakage matrix (spec §9.4), owned by W1. The world is test/helpers/uiworld.ts. Each cell of the matrix is
// one `it(...)` named "<op> × <column>: <what is asserted>"; cells of ops that do not exist yet are `it.todo` with
// that exact name and become real tests in the slice that adds the op (W2: today, space_pin, recents, spaces fields;
// W3: handoff_* / read fields, conversations, conversation_get; W4: digest, history.summary; W5: jump, catalog,
// audit groups). The human-caller walk (every new op and every op with new fields, as bob over REST) follows the same
// rule. What runs now: the world's facts through 1.20 operations, and the M1 personal rows at the store layer.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IsolationTarget } from '../../src/ops/define.js';
import { getOp, hasOp } from '../../src/ops/registry.js';
import { callerOps, CORE_TOOLS } from '../../src/ops/orient.js';
import { contextFor } from '../../src/core/guard.js';
import { getReadMark, readMarksOf, setReadMark } from '../../src/store/readmarks.js';
import { deletePin, listPins, placePin } from '../../src/store/pins.js';
import { getVisit, markVisit } from '../../src/store/visits.js';
import { getMessageMeta } from '../../src/store/messagemeta.js';
import { linksFrom } from '../../src/store/itemlinks.js';
import { RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { buildUiWorld, DORA_RECEIVED, DORA_SENT, missingShape, NEW_OPS, type UiWorld } from '../helpers/uiworld.js';
import type { RawResponse } from '../helpers/clients/index.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

let h: Harness;
let u: UiWorld;

beforeAll(async () => {
  h = await startHarness();
  u = await buildUiWorld(h);
}, 180_000);
afterAll(async () => {
  await h?.close();
});

const noLeak = (r: RawResponse, markers: readonly string[], where: string): void => {
  const lower = r.text.toLowerCase();
  for (const m of markers) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 12)}`).toBe(false);
};

interface InboxOut {
  messages: { id: string; from: string; to: string; status: string }[];
  more?: boolean;
}

describe('the §9.4 world, checked through 1.20 operations', () => {
  it('bob reads proj-alpha and team/; team/hidden.md and private/ answer exactly like a missing document', async () => {
    const bob = u.client('bob');
    expect((await bob.raw('read', { id: u.docs.alphaReadme })).status).toBe(200);
    expect((await bob.raw('read', { id: u.docs.teamPlan })).status).toBe(200);
    const missing = await bob.raw('read', { id: RANDOM_ID });
    expect(missing.status).toBe(404);
    for (const id of [u.docs.teamHidden, u.docs.privateDoc, u.docs.beta.secret.doc.id, u.docs.gammaNote]) {
      expect(missingShape(await bob.raw('read', { id }))).toBe(missingShape(missing));
    }
    const list = await bob.raw('list', { space: 'proj-alpha', depth: 5 });
    expect(list.status).toBe(200);
    noLeak(list, u.hiddenForBob(), 'list proj-alpha');
  });

  it('olga and ops-admin: the narrower deny on private/ holds; alice (superadmin) reads it', async () => {
    for (const who of ['olga', 'ops-admin'] as const) {
      expect((await u.client(who).raw('read', { id: u.docs.teamPlan })).status, who).toBe(200);
      expect((await u.client(who).raw('read', { id: u.docs.privateDoc })).status, who).toBe(404);
    }
    expect((await u.client('alice').raw('read', { id: u.docs.privateDoc })).status).toBe(200);
  });

  it('recipients for bob: betabot (positive control), pathbot and mailbot are sendable; gammabot is not', async () => {
    const r = await u.client('bob').call<{ recipients: { name: string }[] }>('handoff_recipients', {});
    const names = r.recipients.map((x) => x.name);
    for (const n of ['betabot', 'pathbot', 'mailbot', 'alphabot']) expect(names, n).toContain(n);
    expect(names).not.toContain('gammabot');
    expect(names).not.toContain('old-indexer');
  });

  it('mail: the thread between two others is hidden from bob; a denied root with a visible reply, and the inverse', async () => {
    const bob = u.client('bob');
    const missing = missingShape(await bob.raw('read', { id: RANDOM_ID }));
    for (const m of [u.mail.privateRoot, u.mail.privateReply, u.mail.deniedRoot, u.mail.deniedReply]) {
      expect(missingShape(await bob.raw('read', { id: m.id })), m.title).toBe(missing);
    }
    for (const m of [u.mail.deniedRootReply, u.mail.visibleRoot, u.mail.carolToBob, u.mail.indexerToBob, u.mail.oldSpaceToBob, u.mail.bobToMailbot]) {
      expect((await bob.raw('read', { id: m.id })).status, m.title).toBe(200);
    }
    const inbox = await bob.raw<InboxOut>('handoff_inbox', { box: 'all' });
    noLeak(inbox, [u.mail.privateRoot.id, u.mail.privateReply.id, u.mail.deniedRoot.id, u.mail.deniedReply.id], 'handoff_inbox');
  });

  it('message-only callers: ext-carol, erin and dora are Guests in handoff; dora also reads recipes and writes studio', async () => {
    for (const who of ['ext-carol', 'erin', 'dora'] as const) {
      const r = await u.client(who).raw('list', { space: 'handoff', depth: 5 });
      noLeak(r, [u.mail.privateRoot.id, 'alice-helper/'], `${who} list handoff`);
    }
    expect((await u.client('dora').raw('read', { id: u.mail.studioToDora.id })).status).toBe(200);
    expect((await u.client('dora').raw('list', { space: 'recipes' })).status).toBe(200);
    expect((await u.client('erin').raw('list', { space: 'recipes' })).status).toBe(404);
  });

  it('dora: more than 50 sent (two declines, answers seen) and more than 50 received unresolved, each its own thread', async () => {
    const db = h.core.db;
    const count = (sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { n: number }).n;
    expect(DORA_SENT).toBeGreaterThan(50);
    expect(DORA_RECEIVED).toBeGreaterThan(50);
    expect(count('SELECT count(*) AS n FROM handoff_messages WHERE sender_id = ?', u.principals.dora.id)).toBe(DORA_SENT);
    const rec = u.principals.dora.id;
    expect(count('SELECT count(*) AS n FROM handoff_messages WHERE recipient_id = ? AND resolution IS NULL AND doc_id = thread_id', rec)).toBe(DORA_RECEIVED + 1);
    const declines = db
      .prepare('SELECT resolution, note, resolved_at, resolved_by FROM handoff_messages WHERE doc_id IN (?, ?) ORDER BY doc_id')
      .all(u.mail.doraDeclinedByRecipient.id, u.mail.doraDeclinedByOwner.id) as { resolution: string; note: string; resolved_at: number; resolved_by: string }[];
    expect(new Set(declines.map((d) => JSON.stringify([d.resolution, d.note, d.resolved_at]))).size).toBe(1);
    expect(declines.map((d) => d.resolved_by).sort()).toEqual([u.principals.alice.id, u.principals.bob.id].sort());
    // The 1.20 inbox shows the newest 50; the older received ones never reach dora.
    const inbox = await u.client('dora').call<InboxOut>('handoff_inbox', { box: 'in' });
    expect(inbox.messages.length).toBe(50);
    const shown = new Set(inbox.messages.map((m) => m.id));
    for (const m of u.mail.doraReceivedOld) expect(shown.has(m.id)).toBe(false);
    for (const m of u.mail.doraDue) expect(getMessageMeta(db, m.id)?.due_at).toBeLessThan(h.clock.now() + 2 * DAY);
    expect(linksFrom(db, u.mail.studioToDora.id)).toEqual([{ kind: 'message', id: u.mail.studioLinkTarget.id }]);
  });

  it('old-indexer is disabled: its token is refused (401); its document and its message to bob stay readable', async () => {
    expect((await u.client('old-indexer').raw('whoami', {})).status).toBe(401);
    expect((await u.client('bob').raw('read', { id: u.docs.indexerDoc })).status).toBe(200);
    expect((await u.client('bob').raw('read', { id: u.mail.indexerToBob.id })).status).toBe(200);
  });

  it('old-space: bob reads the message to him and can decide the open proposal there', async () => {
    const p = await u.client('bob').call<{ proposal: { id: string; status: string } }>('proposal_get', { id: u.docs.oldProposal });
    expect(p.proposal).toMatchObject({ id: u.docs.oldProposal, status: 'open' });
    expect((await u.client('bob').raw('read', { id: u.mail.oldSpaceToBob.id })).status).toBe(200);
  });

  it('bob-helper is bob’s agent but another principal; bob has a session and his own token', async () => {
    expect(u.principals['bob-helper'].owner_id).toBe(u.principals.bob.id);
    const s = await u.session('bob');
    const me = await s.call<{ principal: { name: string } }>('whoami', {});
    expect(me.principal.name).toBe('bob');
    expect((await u.client('bob-helper').call<{ principal: { name: string } }>('whoami', {})).principal.name).toBe('bob-helper');
  });

  // W1 placeholder narrowed by W5, W3, W2 and W4: the ops they register are checked below instead. After W4 none is left.
  const REGISTERED_HERE: readonly string[] = ['jump', 'catalog', 'digest'];
  const W3_OPS: readonly string[] = ['conversations', 'conversation_get'];
  const W2_OPS: readonly string[] = ['today', 'space_pin', 'recents'];
  it('every new op is registered: W5 (jump, catalog), W4 (digest), W3 (conversations, conversation_get) and W2 (today, space_pin, recents); none is left unregistered', () => {
    const left = NEW_OPS.filter((o) => !REGISTERED_HERE.includes(o) && !W3_OPS.includes(o) && !W2_OPS.includes(o));
    expect(left).toEqual([]);
    expect(left.length).toBe(NEW_OPS.length - REGISTERED_HERE.length - W3_OPS.length - W2_OPS.length);
    for (const op of left) expect(hasOp(op), op).toBe(false);
    for (const op of NEW_OPS) expect(hasOp(op), op).toBe(true);
  });

  it('jump and catalog (W5) and digest (W4) are registered, human-only, REST-only and absent from a plain agent’s tool list (19 tools)', async () => {
    const r = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${u.tokens['bob-helper']}` } });
    const d = (await r.json()) as { paths: Record<string, { post?: { operationId: string } }> };
    const tools = Object.keys(d.paths).filter((k) => k.startsWith('/api/v1/ops/'));
    expect(tools.length).toBe(19);
    for (const op of REGISTERED_HERE) {
      expect(hasOp(op), op).toBe(true);
      expect(getOp(op)!.requires, op).toBe('human');
      expect([...getOp(op)!.expose], op).toEqual(['rest']);
      expect(tools, op).not.toContain(`/api/v1/ops/${op}`);
      const input = op === 'jump' ? { query: 'alpha' } : op === 'digest' ? { tz: 'UTC' } : {};
      expect((await u.client('bob-helper').raw(op, input)).body).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
  });

  it('W3 ops conversations and conversation_get: registered, human-only, REST only, absent from a plain agent’s tool list (19 tools)', () => {
    const p = u.principals['bob-helper'];
    const caller = { principal: { id: p.id, name: p.name, kind: 'agent' as const, role: p.role, trust: p.trust, admin: false }, via: 'rest' as const, ip: null };
    const tools = callerOps({ ...contextFor(h.core, caller.principal), caller }).map((o) => o.name);
    expect(tools.length).toBe(19);
    for (const name of W3_OPS) {
      const op = getOp(name);
      expect(op, name).toBeDefined();
      expect(op!.requires, name).toBe('human');
      expect(op!.expose, name).toEqual(['rest']);
      expect(tools, name).not.toContain(name);
    }
  });

  it('W2 ops today, space_pin, recents: registered, human-only REST ops, absent from a plain agent’s 19 REST tools', async () => {
    for (const op of W2_OPS) {
      expect(hasOp(op), op).toBe(true);
      expect(getOp(op), op).toMatchObject({ requires: 'human', expose: ['rest'] });
    }
    const res = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${u.tokens['bob-helper']}` } });
    const ops = Object.keys(((await res.json()) as { paths: Record<string, unknown> }).paths)
      .filter((p) => p.startsWith('/api/v1/ops/'))
      .map((p) => p.slice('/api/v1/ops/'.length));
    expect(ops).toHaveLength(19);
    expect(ops.sort()).toEqual([...CORE_TOOLS].sort());
    for (const op of W2_OPS) expect(ops, op).not.toContain(op);
  });
});

describe('M1 personal rows are keyed by the authenticated principal (store layer)', () => {
  it('read marks: bob’s and alice’s marks of one document are independent; bob-helper has none', () => {
    const db = h.core.db;
    const now = h.clock.now();
    const { alice, bob } = u.principals;
    setReadMark(db, alice.id, u.docs.teamPlan, 1, now - 2 * MIN);
    setReadMark(db, bob.id, u.docs.teamPlan, 1, now - MIN);
    setReadMark(db, bob.id, u.docs.alphaReadme, 1, now);
    setReadMark(db, alice.id, u.docs.teamPlan, 2, now);
    expect(getReadMark(db, bob.id, u.docs.teamPlan, now)).toMatchObject({ rev: 1 });
    expect(getReadMark(db, alice.id, u.docs.teamPlan, now)).toMatchObject({ rev: 2 });
    expect(readMarksOf(db, bob.id, now).map((m) => m.doc_id)).toEqual([u.docs.alphaReadme, u.docs.teamPlan]);
    expect(readMarksOf(db, u.principals['bob-helper'].id, now)).toEqual([]);
    // Older than 180 days (as after restoring an old backup): never returned.
    setReadMark(db, bob.id, u.docs.indexerDoc, 1, now - 181 * DAY);
    expect(getReadMark(db, bob.id, u.docs.indexerDoc, now)).toBeUndefined();
    expect(readMarksOf(db, bob.id, now).map((m) => m.doc_id)).not.toContain(u.docs.indexerDoc);
  });

  it('visits: a new visit only after 30 minutes without mark_visit; bob’s visits never move alice’s', () => {
    const db = h.core.db;
    const { alice, bob } = u.principals;
    const t0 = h.clock.now();
    expect(getVisit(db, bob.id)).toBeUndefined();
    expect(markVisit(db, bob.id, t0, 30 * MIN)).toMatchObject({ visit_at: t0, prev_visit_at: null, last_today_at: t0 });
    expect(markVisit(db, bob.id, t0 + 20 * MIN, 30 * MIN)).toMatchObject({ visit_at: t0, prev_visit_at: null, last_today_at: t0 + 20 * MIN });
    // Polled within 30 minutes of the previous call: still the same visit.
    expect(markVisit(db, bob.id, t0 + 45 * MIN, 30 * MIN)).toMatchObject({ visit_at: t0, prev_visit_at: null });
    expect(markVisit(db, bob.id, t0 + 76 * MIN, 30 * MIN)).toMatchObject({ visit_at: t0 + 76 * MIN, prev_visit_at: t0, last_today_at: t0 + 76 * MIN });
    markVisit(db, alice.id, t0 + 100 * MIN, 30 * MIN);
    expect(getVisit(db, bob.id)).toMatchObject({ visit_at: t0 + 76 * MIN, prev_visit_at: t0 });
    expect(getVisit(db, alice.id)).toMatchObject({ visit_at: t0 + 100 * MIN, prev_visit_at: null });
    expect(getVisit(db, u.principals['bob-helper'].id)).toBeUndefined();
  });

  it('pins: private per principal, dense 1..n, placed before a pinned neighbour; a pin outlives the archiving of its space', () => {
    const db = h.core.db;
    const { alice, bob } = u.principals;
    const s = u.spaces;
    placePin(db, bob.id, s['proj-alpha'].id, null);
    placePin(db, bob.id, s['old-space'].id, null);
    placePin(db, bob.id, s.handoff.id, s['old-space'].id);
    placePin(db, alice.id, s.shared.id, null);
    expect(listPins(db, bob.id)).toEqual([
      { space_id: s['proj-alpha'].id, ord: 1 },
      { space_id: s.handoff.id, ord: 2 },
      { space_id: s['old-space'].id, ord: 3 },
    ]);
    expect(listPins(db, alice.id)).toEqual([{ space_id: s.shared.id, ord: 1 }]);
    expect(listPins(db, u.principals['bob-helper'].id)).toEqual([]);
    // Re-pinning moves the pin; unpinning clears it, the others are rewritten dense on the next placement.
    placePin(db, bob.id, s['proj-alpha'].id, null);
    expect(listPins(db, bob.id).map((p) => p.space_id)).toEqual([s.handoff.id, s['old-space'].id, s['proj-alpha'].id]);
    expect(deletePin(db, bob.id, s.handoff.id)).toBe(true);
    expect(deletePin(db, bob.id, s.handoff.id)).toBe(false);
    // Archive old-space (last test of the file that needs it live): the stored pin is kept (the `spaces` op hides it).
    u.archiveOldSpace();
    expect(u.spaces['old-space'].archived_at).not.toBeNull();
    expect(listPins(db, bob.id).map((p) => p.space_id)).toEqual([s['old-space'].id, s['proj-alpha'].id]);
  });
});

// --- The matrix (§9.4): one `it` per cell; it.todo until the slice that adds the op --------------------------------

describe('matrix: today (W2)', () => {
  it.todo('today × proj-beta: no item; counts and cursor presence unchanged by proj-beta proposals');
  it.todo('today × thread between two others: the alice-helper → alphabot message is absent');
  it.todo('today × ext-carol / erin: both → not_found (unknown op); carol’s message to bob is listed for bob (he is the recipient)');
  it.todo('today × mixed Guest dora: no handoff message is listed, counted, ranked or linked');
  it.todo('today × old-indexer: its message to bob stays listed; a call with its token → 401');
  it.todo('today × old-space: after archiving, its message and proposal leave and counts drop');
});

describe('matrix: space_pin (W2)', () => {
  it.todo('space_pin × proj-beta: proj-beta ≡ RANDOM slug; before:proj-beta ≡ before:RANDOM');
  it.todo('space_pin × ext-carol / erin: not_found');
  it.todo('space_pin × old-indexer: 401');
  it.todo('space_pin × old-space: the pin is kept in storage and not listed; the other pins stay dense 1..n');
});

describe('matrix: recents (W2)', () => {
  it.todo('recents × proj-beta: never listed');
  it.todo('recents × thread between two others: message documents never listed');
  it.todo('recents × ext-carol / erin: not_found');
  it.todo('recents × old-indexer: 401');
  it.todo('recents × old-space: marks there are not listed after archiving');
});

describe('matrix: digest (W4)', () => {
  it.todo('digest × proj-beta: author:gammabot ≡ author:no-such; space:proj-beta ≡ missing slug; no proj-beta event');
  it.todo('digest × thread between two others: absent, also from totals and per_actor');
  it.todo('digest × ext-carol / erin: not_found');
  it.todo('digest × old-indexer: its earlier proj-alpha edits stay; its per_actor row is there with a notable visible event, with no disabled marker');
  it.todo('digest × old-space: events vanish after archiving');
});

describe('matrix: conversations (W3)', () => {
  it.todo('conversations × proj-beta: space:proj-beta ≡ missing slug (empty)');
  it.todo('conversations × thread between two others: absent; participant:alphabot = bob’s own visible threads filtered by alphabot, never the alice-helper one');
  it.todo('conversations × ext-carol / erin: not_found');
  it.todo('conversations × old-indexer: its thread with bob listed; waiting_on only from envelopes, never "disabled"');
  it.todo('conversations × old-space: threads vanish after archiving');
});

describe('matrix: conversation_get (W3)', () => {
  it.todo('conversation_get × thread between two others: the thread id or any of its message ids ≡ RANDOM_ID');
  it.todo('conversation_get × ext-carol / erin: not_found');
  it.todo('conversation_get × old-indexer: its thread with bob readable');
  it.todo('conversation_get × old-space: ≡ missing after archiving');
});

describe('matrix: jump (W5)', () => {
  it.todo('jump × proj-beta: no proj-beta space or doc, no gammabot; betabot is listed as a person with none of its work');
  it.todo('jump × thread between two others: no conversation');
  it.todo('jump × ext-carol / erin: not_found');
  it.todo('jump × old-indexer: not in people for bob; marked disabled for alice');
  it.todo('jump × old-space: not in spaces for bob');
});

describe('matrix: catalog (W5)', () => {
  it.todo('catalog × ext-carol / erin: not_found');
  it.todo('catalog × old-indexer: 401');
});

describe('matrix: additive fields (W2–W5)', () => {
  it.todo('additive fields × proj-beta: related_to a proj-beta doc on send ≡ related_to RANDOM_ID (invalid_input, nothing stored)');
  it.todo('additive fields × proj-beta: for the reader, related items it cannot read are dropped with no remnant');
  it.todo('additive fields × proj-beta: request_id + related_to → invalid_input before any lookup, whatever is stored');
  it.todo('additive fields × thread between two others: related_to a message of that thread from bob ≡ random');
  it.todo('additive fields × ext-carol / erin: read by carol or erin records no mark; options/due_at/related_to → invalid_input');
  it.todo('additive fields × dora: her complete read of her own handoff message records no mark; her studio message related_to a handoff message has no related entry');
  it.todo('additive fields × ops-admin: spaces output byte-identical to 1.20');
  it.todo('additive fields × home_of: never another principal’s home for bob; for alice only from adminPrincipalList');
  it.todo('additive fields × old-space: audit group doc_title absent for ops-admin on a proj-alpha/private/ document while the logged id stays');
  it.todo('additive fields × audit: ungrouped audit byte-identical to 1.20');
});

// --- Human-caller walk (§9.4): as bob over REST, every new op and every op with new fields ---------------------------

describe('human-caller walk as bob over REST', () => {
  /** The hidden target of the walk: proj-beta (bob is not in it), its documents, gammabot's proposal and the canaries. */
  const target = (): IsolationTarget => ({
    space: 'proj-beta',
    paths: [u.docs.beta.paths.secret, u.docs.beta.paths.plain, 'gamma/notes.md'],
    docIds: [u.docs.beta.secret.doc.id, u.docs.beta.plain.doc.id, u.docs.gammaNote, u.docs.privateDoc, u.docs.teamHidden],
    proposalIds: [u.docs.gammaProposal],
    queries: [u.canary.gammaWord, u.canary.privateWord],
  });
  /** Status, API-set headers (not the transport's date/connection/keep-alive) and body, cursor values masked. */
  const envelope = (r: RawResponse): string => {
    const headers = Object.fromEntries(Object.entries(r.headers).filter(([k]) => !['date', 'connection', 'keep-alive'].includes(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
    return JSON.stringify({ headers, shape: missingShape(r) });
  };
  /** Every page, following each cursor with bob's own credential. */
  const walkPages = async (op: string, input: Record<string, unknown>): Promise<RawResponse[]> => {
    const out: RawResponse[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 300; i++) {
      const r = await u.client('bob').raw<{ next_cursor?: string }>(op, { ...input, ...(cursor ? { cursor } : {}) });
      out.push(r);
      cursor = r.body.ok ? r.body.result.next_cursor : undefined;
      if (!cursor) return out;
    }
    throw new Error('too many pages');
  };
  /** Hidden content for bob, added between the two broad walks (the world with and without it). */
  let hiddenRound = 0;
  const addHidden = async (): Promise<void> => {
    hiddenRound++;
    const w = async (who: 'gammabot' | 'alphabot', space: string, path: string, content: string) => {
      const cur = await u.client('alice').raw<{ doc: { rev: number } }>('read', { space, path, format: 'meta' });
      await u.client(who).call('write', { space, path, content, message: `walk ${path}`, ...(cur.body.ok ? { expected_rev: cur.body.result.doc.rev } : {}) });
    };
    await w('gammabot', 'proj-beta', 'gamma/notes.md', `# Gamma notes ${u.canary.gammaWord}\n\nwalk edit\n`);
    await w('gammabot', 'proj-beta', 'gamma/walk.md', `# Walk ${u.canary.gammaWord}\n`);
    await w('alphabot', 'proj-alpha', 'private/salary.md', `# Salary ${u.canary.privateWord}\n\nwalk edit\n`);
    await w('alphabot', 'proj-alpha', 'team/hidden.md', `# Hidden ${u.canary.hiddenWord}\n\nwalk edit\n`);
    await u.client('gammabot').call('write', { space: 'proj-beta', path: `review/walk-${hiddenRound}.md`, content: `# Walk proposal ${u.canary.gammaWord}\n`, message: 'walk proposal' });
    await u.client('alice-helper').call('handoff_send', { to: 'alphabot', title: `Walk private ${u.canary.privateWord}`, body: 'Between two others.' });
  };

  for (const op of NEW_OPS) {
    if (op === 'digest') {
      it(`walk ${op}: each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, async () => {
        const spec = getOp(op)!.isolation;
        if (spec.kind !== 'inputs') throw new Error(`${op}: no isolation inputs`);
        const { addressed, broad } = spec.build(target());
        expect(addressed.length).toBeGreaterThan(0);
        expect(broad.length).toBeGreaterThan(2);
        for (const a of addressed) {
          const hidden = await u.client('bob').raw(op, a.input);
          noLeak(hidden, u.hiddenForBob(), `${op} addressed`);
          expect(envelope(hidden), JSON.stringify(a.input)).toBe(envelope(await u.client('bob').raw(op, a.missing)));
        }
        const before: string[][] = [];
        for (const b of broad) {
          const rs = await walkPages(op, b as Record<string, unknown>);
          for (const r of rs) noLeak(r, u.hiddenForBob(), `${op} broad`);
          expect(rs[0]!.status).toBe(200);
          before.push(rs.map(envelope));
        }
        // A broad input with several full pages is part of the walk.
        expect(Math.max(...before.map((p) => p.length))).toBeGreaterThan(2);
        await addHidden();
        for (let i = 0; i < broad.length; i++) {
          const rs = await walkPages(op, broad[i] as Record<string, unknown>);
          for (const r of rs) noLeak(r, u.hiddenForBob(), `${op} broad`);
          expect(rs.map(envelope), JSON.stringify(broad[i])).toEqual(before[i]);
        }
      });
      continue;
    }
    it.todo(`walk ${op}: each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`);
  }
  for (const op of ['spaces', 'read', 'handoff_send', 'handoff_inbox', 'history', 'admin_audit_query']) {
    if (op === 'history') {
      it(`walk ${op} (new fields): each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, async () => {
        const spec = getOp(op)!.isolation;
        if (spec.kind !== 'inputs') throw new Error(`${op}: no isolation inputs`);
        const { addressed, broad } = spec.build(target());
        // The new field is walked: every addressed form also with summary: true.
        expect(addressed.filter((a) => (a.input as { summary?: boolean }).summary === true).length).toBe(addressed.length / 2);
        for (const a of addressed) {
          const hidden = await u.client('bob').raw(op, a.input);
          noLeak(hidden, u.hiddenForBob(), `${op} addressed`);
          expect(envelope(hidden), JSON.stringify(a.input)).toBe(envelope(await u.client('bob').raw(op, a.missing)));
        }
        // history has no target-free input; its visible summaries are compared with and without the hidden content.
        expect(broad).toEqual([]);
        const visible = [{ id: u.docs.alphaReadme, summary: true }, { id: u.docs.teamPlan, summary: true, limit: 1 }, { id: u.docs.indexerDoc, summary: true }];
        const before = [];
        for (const v of visible) before.push((await walkPages(op, v)).map(envelope));
        await addHidden();
        for (let i = 0; i < visible.length; i++) expect((await walkPages(op, visible[i]!)).map(envelope)).toEqual(before[i]);
      });
      continue;
    }
    it.todo(`walk ${op} (new fields): each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`);
  }
});
