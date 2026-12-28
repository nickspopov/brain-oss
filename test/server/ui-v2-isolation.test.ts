// UI v2 non-leakage matrix (spec §9.4), owned by W1. The world is test/helpers/uiworld.ts. Each cell of the matrix is
// one `it(...)` named "<op> × <column>: <what is asserted>", and every one of them runs here (§10.5 W1: no cell is a
// todo). Where a slice wrote the cell under that name (W2 pins-recents, W3 conversations and handoff-v2, W4 digest), the
// check and its fixture live in test/helpers/matrix-*.ts and both files run it, each on a world of its own; the jump,
// catalog and audit cells and the remaining walks are written here. The human-caller walk covers every new op and
// every op with new fields, as bob over REST, against a twin world without the hidden content. Also here: the world's
// facts through 1.20 operations, and the M1 personal rows at the store layer.
//
// Scope (review of the matrix, "other gaps"): these cells register all eight new ops and the six additive-op walks on
// the §9.4 world. They are not a certification of the seven separate §9.4.1 scenarios (T1–T7, each in its own file):
// e.g. the generic twin here is copied after the hidden objects are seeded and does not vary pathbot's kind, so a green
// matrix count alone is no evidence that the full T1 world and all of its callers were exercised.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { IsolationTarget } from '../../src/ops/define.js';
import { getOp, hasOp } from '../../src/ops/registry.js';
import { callerOps, CORE_TOOLS } from '../../src/ops/orient.js';
import { contextFor } from '../../src/core/guard.js';
import { getReadMark, readMarksOf, setReadMark } from '../../src/store/readmarks.js';
import { deletePin, listPins, placePin } from '../../src/store/pins.js';
import { getVisit, markVisit } from '../../src/store/visits.js';
import { getMessageMeta } from '../../src/store/messagemeta.js';
import { linksFrom } from '../../src/store/itemlinks.js';
import { queryAudit } from '../../src/store/audit.js';
import { getPrincipalByName } from '../../src/store/principals.js';
import { getSpaceBySlug } from '../../src/store/spaces.js';
import { IsoTime, toIso } from '../../src/ops/types.js';
import { RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { buildUiWorld, DORA_RECEIVED, DORA_SENT, missingShape, NEW_OPS, type UiName, type UiWorld } from '../helpers/uiworld.js';
import { makeClient, type Client, type RawResponse } from '../helpers/clients/index.js';
import { allPageEnvelopes, cloneHarness, envelopeOf } from '../helpers/twin.js';
import { conversationsMatrix } from '../helpers/matrix-conversations.js';
import { digestMatrix } from '../helpers/matrix-digest.js';
import { handoffMatrix } from '../helpers/matrix-handoff.js';
import { w2Matrix } from '../helpers/matrix-w2.js';
import { SECRET_REST_OPS } from '../helpers/secret-ops.js';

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

interface JumpOut {
  docs: { id: string; space: string; path: string; title: string; updated_at: string; snippet?: string }[];
  conversations: { thread_id: string; title: string; participants: [string, string]; space: string }[];
  people: { name: string; display_name: string; kind?: string; external: boolean; disabled?: true }[];
  spaces: { slug: string; name: string; kind?: 'home'; archived?: true }[];
}
interface AuditGroup {
  family: string;
  principal: string | null;
  space?: string;
  doc_id?: string;
  doc_title?: string;
  count: number;
}

/** The 1.20 `admin_audit_query` output schema (src/ops/admin/audit.ts at v0.4.1). */
const AuditEntry120 = z.object({
  id: z.number().int(),
  ts: IsoTime,
  principal: z.string().nullable(),
  token_id: z.string().nullable(),
  via: z.string(),
  op: z.string(),
  outcome: z.string(),
  space: z.string().nullable(),
  doc_id: z.string().nullable(),
  rev: z.number().int().nullable(),
  request_id: z.string().nullable(),
  ip: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
});
const Audit120 = z.object({ entries: z.array(AuditEntry120), next_cursor: z.string().optional() });

/**
 * Every page of the 1.20 `admin_audit_query` (its handler and `auditQuery` at v0.4.1, verbatim apart from the cursor,
 * which is the masked placeholder): the reference the ungrouped 1.23 output must equal byte for byte.
 */
function audit120(h: Harness, i: { principal?: string; op?: string; outcome?: string; space?: string; doc_id?: string; until?: number; limit?: number }): z.infer<typeof Audit120>[] {
  const core = h.core;
  const limit = i.limit ?? 100;
  let principalId: string | undefined;
  if (i.principal !== undefined) {
    const p = getPrincipalByName(core.db, core.tenantId, i.principal);
    if (!p) return [Audit120.parse({ entries: [] })];
    principalId = p.id;
  }
  let spaceId: string | undefined;
  if (i.space !== undefined) {
    const s = getSpaceBySlug(core.db, core.tenantId, i.space);
    if (!s) return [Audit120.parse({ entries: [] })];
    spaceId = s.id;
  }
  const pages: z.infer<typeof Audit120>[] = [];
  let beforeId: number | undefined;
  for (;;) {
    const rows = queryAudit(core.db, { principalId, op: i.op, outcome: i.outcome, spaceId, docId: i.doc_id, since: undefined, until: i.until, beforeId, limit: limit + 1 });
    const page = rows.slice(0, limit);
    const entries = page.map((r) => ({
      id: r.id,
      ts: toIso(r.ts),
      principal: r.principal_name,
      token_id: r.token_id,
      via: r.via,
      op: r.op,
      outcome: r.outcome,
      space: r.space_slug,
      doc_id: r.doc_id,
      rev: r.rev,
      request_id: r.request_id,
      ip: r.ip,
      detail: r.detail === null ? null : (JSON.parse(r.detail) as Record<string, unknown>),
    }));
    const last = page[page.length - 1];
    const more = rows.length > limit && last !== undefined;
    pages.push(Audit120.parse(more ? { entries, next_cursor: '<cursor>' } : { entries }));
    if (!more) return pages;
    beforeId = last.id;
  }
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

  it('recipients for bob: betabot (positive control); pathbot and mailbot (folder access only) and gammabot are not', async () => {
    const r = await u.client('bob').call<{ recipients: { name: string }[] }>('handoff_recipients', {});
    const names = r.recipients.map((x) => x.name);
    for (const n of ['betabot', 'alphabot']) expect(names, n).toContain(n);
    for (const n of ['pathbot', 'mailbot', 'gammabot']) expect(names, n).not.toContain(n);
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
    // 1.25: 19 plus the secret channel ops (every principal).
    expect(tools.length).toBe(19 + SECRET_REST_OPS.length);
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
    expect(tools.length).toBe(19 + SECRET_REST_OPS.length);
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
    expect(ops).toHaveLength(19 + SECRET_REST_OPS.length);
    expect(ops.sort()).toEqual([...CORE_TOOLS, ...SECRET_REST_OPS].sort());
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

// --- The matrix (§9.4): one `it` per cell, each describe on a world of its own ------------------------------------

describe('matrix: today, space_pin, recents and the spaces fields (W2)', () => {
  // The same checks as test/server/pins-recents.test.ts 'matrix on the W1 world' (test/helpers/matrix-w2.ts), on a
  // world of their own: bob's pins and read marks seeded, old-space archived by the first of the last three cells.
  const m = w2Matrix();
  beforeAll(m.setup, 240_000);
  afterAll(m.teardown);
  for (const [name, check] of Object.entries(m.cells)) it(name, check);
  for (const [name, check] of Object.entries(m.archiveCells)) it(name, check);
});

describe('matrix: digest (W4)', () => {
  // The same checks as test/server/digest.test.ts 'matrix: digest (W4)' (test/helpers/matrix-digest.ts), on a world
  // of their own (the last one archives old-space).
  let dh: Harness;
  let du: UiWorld;
  beforeAll(async () => {
    dh = await startHarness();
    du = await buildUiWorld(dh);
  }, 180_000);
  afterAll(async () => {
    await dh?.close();
  });
  for (const [name, check] of Object.entries(digestMatrix(() => du))) it(name, check);
});

describe('matrix: conversations and conversation_get (W3), with their walks', () => {
  // The same checks as test/server/conversations.test.ts (test/helpers/matrix-conversations.ts: its 'matrix:
  // conversations (W3)', 'matrix: conversation_get (W3)', the walks and the archive cells), on a world of their own built
  // by the same fixture (the §9.4 world plus W3's links, caps and the hidden link source).
  const cw = conversationsMatrix();
  beforeAll(cw.setup, 240_000);
  afterAll(cw.teardown);
  for (const [name, check] of Object.entries(cw.cells)) it(name, check);
  for (const name of ['conversations', 'conversation_get'] as const) it(`walk ${name}: each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, cw.walk(name));
  for (const [name, check] of Object.entries(cw.archiveCells)) it(name, check);
});

describe('matrix: jump and catalog (W5), audit fields (W5)', () => {
  // New on the §9.4 world: jump-catalog.test.ts and audit-group.test.ts prove these behaviours on worlds of their own
  // (each cell here mirrors one of them, named in its comment). jump × old-space archives old-space, so it runs last.
  let jh: Harness;
  let ju: UiWorld;
  beforeAll(async () => {
    jh = await startHarness();
    ju = await buildUiWorld(jh);
  }, 180_000);
  afterAll(async () => {
    await jh?.close();
  });
  const jump = (who: UiName, input: Record<string, unknown>) => ju.client(who).call<JumpOut>('jump', { limit: 10, ...input });
  const EMPTY: JumpOut = { docs: [], conversations: [], people: [], spaces: [] };
  /** The status and error of an unknown operation for the same credential (token or session). */
  const unknownOp = async (c: { raw: Client['raw'] }) => missingShape(await c.raw('no_such_op', {}));

  // Mirrors jump-catalog.test.ts "bob's jump('beta'): no proj-beta, no gammabot, no canary; betabot is listed …".
  it('jump × proj-beta: no proj-beta space or doc, no gammabot; betabot is listed as a person with none of its work', async () => {
    await ju.client('alice').call('write', { space: 'proj-alpha', path: 'beta-ideas.md', content: '# Beta ideas for alpha\n\nbeta in the alpha project\n', message: 'seed' });
    const out = await jump('bob', { query: 'beta' });
    noLeak({ status: 200, headers: {}, text: JSON.stringify(out), body: out as never }, ju.hiddenForBob(), 'jump beta');
    // betabot (sendable through handoff) is a person bob may see — with none of its proj-beta work.
    expect(out.people.map((p) => p.name)).toEqual(['betabot']);
    expect(out.people[0]).toEqual({ name: 'betabot', display_name: 'betabot', kind: 'agent', external: false });
    expect(out.docs.map((d) => [d.space, d.path])).toEqual([['proj-alpha', 'beta-ideas.md']]);
    expect(out.spaces).toEqual([]);
    expect(out.conversations).toEqual([]);
    for (const query of ['gamma', 'gammabot', 'proj-beta', 'Beta project', ju.canary.beta.prefix, ju.canary.beta.title, ju.canary.gammaWord, 'Gamma notes', 'Gamma plan']) {
      const r = await ju.client('bob').raw('jump', { query, limit: 10 });
      expect(r.status, query).toBe(200);
      noLeak(r, ju.hiddenForBob(), `jump ${query}`);
      expect((r.body as { ok: true; result: JumpOut }).result.spaces, query).toEqual([]);
    }
    expect(await jump('bob', { query: ju.canary.gammaWord })).toEqual(EMPTY);
    expect(await jump('bob', { query: 'gamma' })).toEqual(EMPTY);
    // Positive control: alice (superadmin) finds the hidden space, gammabot and its notes.
    const forAlice = await jump('alice', { query: 'gamma' });
    expect(forAlice.people.map((p) => p.name)).toEqual(['gammabot']);
    expect(forAlice.docs.map((d) => d.id)).toContain(ju.docs.gammaNote);
    expect((await jump('alice', { query: 'beta' })).spaces.map((s) => s.slug)).toContain('proj-beta');
  });

  // Mirrors jump-catalog.test.ts 'conversations: only threads the caller can read, never a thread between two others …'.
  it('jump × thread between two others: no conversation', async () => {
    const markers = [ju.mail.privateRoot.id, ju.mail.privateReply.id, ju.mail.privateRoot.title, ju.mail.privateReply.title];
    for (const query of ['Private plan', 'private', 'plan', 'Re: private plan', ju.mail.privateRoot.title]) {
      const r = await ju.client('bob').raw('jump', { query, limit: 10 });
      expect(r.status, query).toBe(200);
      noLeak(r, markers, `jump ${query}`);
      expect((r.body as { ok: true; result: JumpOut }).result.conversations, query).toEqual([]);
    }
    // bob's own thread with alphabot (visible root, denied reply) is found by its visible subject.
    expect((await jump('bob', { query: 'Thread with a denied reply' })).conversations).toEqual([
      { thread_id: ju.mail.visibleRoot.thread_id, title: ju.mail.visibleRoot.title, participants: ['bob', 'alphabot'], space: 'handoff' },
    ]);
    // Positive control: alice (admin of handoff, an observer) finds the thread between the two others.
    expect((await jump('alice', { query: 'Private plan' })).conversations.map((c) => c.thread_id)).toEqual([ju.mail.privateRoot.thread_id]);
  });

  // Mirrors jump-catalog.test.ts 'message-only callers (ext-carol, pure Guest erin) get not_found; a disabled principal gets 401'.
  it('jump × ext-carol / erin: not_found', async () => {
    const erin = await ju.session('erin');
    for (const [who, c] of [['ext-carol', ju.client('ext-carol')], ['erin', ju.client('erin')], ['erin (session)', erin]] as const) {
      for (const input of [{ query: 'alpha' }, { query: 'handoff', limit: 10 }, { query: '' }]) {
        const r = await c.raw('jump', input);
        expect(r.status, who).toBe(404);
        expect(missingShape(r), `${who} ${JSON.stringify(input)}`).toBe(await unknownOp(c));
      }
    }
  });

  // Mirrors jump-catalog.test.ts 'disabled principals: not in people for bob, marked disabled for alice; their visible work stays'.
  it('jump × old-indexer: not in people for bob; marked disabled for alice', async () => {
    for (const query of ['old-indexer', 'indexer', 'old']) expect((await jump('bob', { query })).people, query).toEqual([]);
    const index = await ju.client('bob').raw('jump', { query: 'index', limit: 10 });
    expect(index.text).not.toMatch(/disabled/i);
    const out = (index.body as { ok: true; result: JumpOut }).result;
    expect(out.people).toEqual([]);
    // Its visible work stays: its document in proj-alpha and its message to bob.
    expect(out.docs.map((d) => d.id)).toContain(ju.docs.indexerDoc);
    expect(out.conversations.map((c) => c.thread_id)).toContain(ju.mail.indexerToBob.thread_id);
    expect((await jump('alice', { query: 'old-indexer' })).people).toEqual([{ name: 'old-indexer', display_name: 'old-indexer', kind: 'agent', external: false, disabled: true }]);
    expect((await ju.client('old-indexer').raw('jump', { query: 'alpha' })).status).toBe(401);
  });

  // Mirrors jump-catalog.test.ts 'message-only callers …' (the catalog half).
  it('catalog × ext-carol / erin: not_found', async () => {
    const erin = await ju.session('erin');
    for (const [who, c] of [['ext-carol', ju.client('ext-carol')], ['erin', ju.client('erin')], ['erin (session)', erin]] as const) {
      const r = await c.raw('catalog', {});
      expect(r.status, who).toBe(404);
      expect(missingShape(r), who).toBe(await unknownOp(c));
    }
    // Positive control: bob (a person with a real role) gets his catalog.
    expect((await ju.client('bob').raw('catalog', {})).status).toBe(200);
  });

  it('catalog × old-indexer: 401', async () => {
    const r = await ju.client('old-indexer').raw('catalog', {});
    expect(r.status).toBe(401);
    // The same status and code as a token that never existed.
    const never = await makeClient('rest', jh, 'brain_no_such_token_000000000000').raw('catalog', {});
    expect(never.status).toBe(401);
    expect((r.body as { error?: { code: string } }).error?.code).toBe((never.body as { error?: { code: string } }).error?.code);
  });

  // Mirrors audit-group.test.ts 'doc_title only for a live document the caller can read now: absent for ops-admin and olga …'.
  it('additive fields × old-space: audit group doc_title absent for ops-admin on a proj-alpha/private/ document while the logged id stays', async () => {
    const alice = ju.client('alice');
    for (const id of [ju.docs.privateDoc, ju.docs.alphaReadme]) await alice.call('read', { id });
    const until = new Date(jh.clock.now() + 1).toISOString();
    jh.clock.advance(5_000);
    const groupsOf = async (who: UiName) => {
      const out: AuditGroup[] = [];
      let cursor: string | undefined;
      do {
        const r = await ju.client(who).call<{ groups: AuditGroup[]; next_cursor?: string }>('admin_audit_query', { principal: 'alice', op: 'read', until, group: true, limit: 500, ...(cursor ? { cursor } : {}) });
        out.push(...r.groups);
        cursor = r.next_cursor;
      } while (cursor);
      return out;
    };
    // The contract requires the key to be absent (not null, not empty): an own `doc_title` key counts as present.
    // `title`: the titles of the groups of this id, each an own key; `untitled`: for each group, its key is absent.
    const title = (gs: AuditGroup[], id: string) =>
      gs
        .filter((g) => g.doc_id === id)
        .map((g) => {
          expect(Object.hasOwn(g, 'doc_title'), `doc_title of ${id}`).toBe(true);
          return g.doc_title;
        });
    const untitled = (gs: AuditGroup[], id: string) => gs.filter((g) => g.doc_id === id).map((g) => Object.hasOwn(g, 'doc_title') === false);
    const forAlice = await groupsOf('alice');
    expect(title(forAlice, ju.docs.privateDoc)).toEqual([`Salary ${ju.canary.privateWord}`]);
    expect(title(forAlice, ju.docs.alphaReadme)).toEqual(['Alpha readme']);
    for (const who of ['ops-admin', 'olga'] as const) {
      const gs = await groupsOf(who);
      // The logged id stays, the title does not.
      expect(untitled(gs, ju.docs.privateDoc), who).toEqual([true]);
      expect(title(gs, ju.docs.alphaReadme), who).toEqual(['Alpha readme']);
      expect(JSON.stringify(gs), who).not.toContain(ju.canary.privateWord);
      expect(gs.map(({ doc_title: _t, ...g }) => g), who).toEqual(forAlice.map(({ doc_title: _t, ...g }) => g));
      // Ungrouped entries never carry a title; the logged id is there.
      const raw = await ju.client(who).raw('admin_audit_query', { principal: 'alice', op: 'read', doc_id: ju.docs.privateDoc, until });
      expect(raw.text).toContain(ju.docs.privateDoc);
      expect(raw.text).not.toContain('doc_title');
      expect(raw.text).not.toContain(ju.canary.privateWord);
    }
  });

  // Mirrors audit-group.test.ts 'ungrouped output is 1.20: no titles, no group fields …', here against the 1.20 handler.
  it('additive fields × audit: ungrouped audit byte-identical to 1.20', async () => {
    const until = jh.clock.now() + 1;
    jh.clock.advance(5_000);
    const filters: Record<string, unknown>[] = [
      {},
      { limit: 7 },
      { principal: 'alice', limit: 3 },
      { principal: 'bob' },
      { principal: 'no-such-principal' },
      { op: 'read', limit: 5 },
      { outcome: 'not_found' },
      { space: 'proj-alpha', limit: 4 },
      { space: 'no-such-space' },
      { doc_id: ju.docs.privateDoc },
      { group: false, limit: 6 },
    ];
    let compared = 0;
    for (const who of ['ops-admin', 'alice', 'olga'] as const) {
      for (const f of filters) {
        const input = { ...f, until: new Date(until).toISOString() };
        const pages = await allPageEnvelopes(ju.client(who), 'admin_audit_query', input);
        const ref = audit120(jh, { ...f, until });
        expect(pages.length, `${who} ${JSON.stringify(f)}`).toBe(ref.length);
        for (const [i, p] of pages.entries()) {
          expect(p.status).toBe(200);
          expect(JSON.stringify((p.body as { result: unknown }).result), `${who} ${JSON.stringify(f)} page ${i}`).toBe(JSON.stringify(ref[i]));
          compared += ref[i]!.entries.length;
        }
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  // Mirrors jump-catalog.test.ts 'archived space: not in spaces for bob after archiving; archived for alice …'.
  it('jump × old-space: not in spaces for bob', async () => {
    const before = await jump('bob', { query: 'old' });
    expect(before.spaces).toEqual([{ slug: 'old-space', name: 'Old space' }]);
    expect((await jump('bob', { query: 'Old space handover' })).conversations.map((c) => c.thread_id)).toEqual([ju.mail.oldSpaceToBob.thread_id]);
    expect((await jump('bob', { query: 'Old notes' })).docs.map((d) => [d.id, d.space])).toContainEqual([ju.docs.oldDoc, 'old-space']);
    ju.archiveOldSpace();
    for (const query of ['old', 'old-space', 'Old space']) expect((await jump('bob', { query })).spaces, query).toEqual([]);
    const after = await ju.client('bob').raw('jump', { query: 'old', limit: 10 });
    expect(after.text).not.toContain('old-space');
    expect((await jump('bob', { query: 'Old space handover' })).conversations).toEqual([]);
    expect((await jump('bob', { query: 'Old notes' })).docs.filter((d) => d.id === ju.docs.oldDoc || d.space === 'old-space')).toEqual([]);
    // alice (superadmin) still finds it, marked archived.
    expect((await jump('alice', { query: 'old-space' })).spaces).toEqual([{ slug: 'old-space', name: 'Old space', archived: true }]);
  });
});

describe('matrix: additive fields on handoff_send, handoff_inbox and read (W3), with their walks', () => {
  // The same checks as test/server/handoff-v2.test.ts (test/helpers/matrix-handoff.ts: its 'additive fields × …' cells,
  // the envelope-less handoff/dora/report.md case of the same matrix cell (§9.4, round 4) and the walks of the three
  // ops), on a world of their own built by the same fixture.
  const hm = handoffMatrix();
  beforeAll(hm.setup, 180_000);
  afterAll(hm.teardown);
  for (const [name, check] of Object.entries(hm.cells)) it(name, check);
  for (const name of ['handoff_send', 'handoff_inbox', 'read'] as const) it(`walk ${name} (new fields): each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, hm.walk(name));
});

// --- Human-caller walk (§9.4): as bob over REST, every new op and every op with new fields ---------------------------

describe('human-caller walk as bob over REST', () => {
  const SHARED_WALKS: readonly string[] = ['conversations', 'conversation_get', 'read', 'handoff_send', 'handoff_inbox'];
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
    // Each round is new hidden content: every write changes its document (a write of the same content is a no-op).
    hiddenRound++;
    const w = async (who: 'gammabot' | 'alphabot', space: string, path: string, content: string) => {
      const cur = await u.client('alice').raw<{ doc: { rev: number } }>('read', { space, path, format: 'meta' });
      await u.client(who).call('write', { space, path, content, message: `walk ${path}`, ...(cur.body.ok ? { expected_rev: cur.body.result.doc.rev } : {}) });
    };
    await w('gammabot', 'proj-beta', 'gamma/notes.md', `# Gamma notes ${u.canary.gammaWord}\n\nwalk edit ${hiddenRound}\n`);
    await w('gammabot', 'proj-beta', 'gamma/walk.md', `# Walk ${u.canary.gammaWord}\n\nround ${hiddenRound}\n`);
    await w('alphabot', 'proj-alpha', 'private/salary.md', `# Salary ${u.canary.privateWord}\n\nwalk edit ${hiddenRound}\n`);
    await w('alphabot', 'proj-alpha', 'team/hidden.md', `# Hidden ${u.canary.hiddenWord}\n\nwalk edit ${hiddenRound}\n`);
    await u.client('gammabot').call('write', { space: 'proj-beta', path: `review/walk-${hiddenRound}.md`, content: `# Walk proposal ${u.canary.gammaWord}\n`, message: 'walk proposal' });
    await u.client('alice-helper').call('handoff_send', { to: 'alphabot', title: `Walk private ${u.canary.privateWord}`, body: 'Between two others.' });
  };

  /**
   * The twin walk of one op (T1): a copy of this world now (same rows, same ids, same tokens), then hidden content added
   * here only (addHidden), the clock frozen and aligned; each addressed input ≡ its missing twin and equal to the same
   * input in the copy; each broad input — every page, followed with bob's credential — free of canaries and equal to the
   * copy's. Paged ops are walked with limit 1 as well, so continuations are compared.
   */
  /**
   * jump's hidden-query arm (jump has no addressed input in `isolation.build`; §9.4 does not make it broad-only): a
   * query that matches only hidden things — a canary word of a hidden document, a hidden title, the hidden identity's
   * name — answers exactly like a query that matches nothing at all: the whole envelope (status, the API's headers,
   * body, key order) equal, the successful empty result, and equal in the twin. alice (superadmin) gets a real hit for
   * each of these queries, so they do name existing things.
   */
  const jumpExistenceArm = async (bob: Client, bobTwin: Client): Promise<void> => {
    const empty = { docs: [], conversations: [], people: [], spaces: [] };
    const none = `zqnomatch${u.canary.gammaWord.slice(-8)}`;
    const alice = u.client('alice');
    expect(await alice.call('jump', { query: none, limit: 10 })).toEqual(empty);
    const queries = [u.canary.gammaWord, u.canary.privateWord, u.canary.hiddenWord, u.canary.beta.prefix, 'gammabot'];
    for (const query of queries) {
      const hit = await alice.call<JumpOut>('jump', { query, limit: 10 });
      expect(hit.docs.length + hit.people.length + hit.spaces.length + hit.conversations.length, `alice: a real hit for ${query}`).toBeGreaterThan(0);
      for (const limit of [{}, { limit: 1 }, { limit: 10 }]) {
        const r = await bob.raw('jump', { query, ...limit });
        const missing = await bob.raw('jump', { query: none, ...limit });
        expect(r.status, query).toBe(200);
        expect((r.body as { ok: true; result: unknown }).result, query).toEqual(empty);
        expect(envelopeOf(r), `jump ${query} ≡ no-match`).toEqual(envelopeOf(missing));
        expect(missingShape(r), `jump ${query} ≡ no-match (bytes)`).toBe(missingShape(missing));
        expect(envelopeOf(r), `jump ${query} twin`).toEqual(envelopeOf(await bobTwin.raw('jump', { query, ...limit })));
      }
    }
  };

  /**
   * Per-op state of the fields the op reads, beyond addHidden (which changes documents, proposals and mail):
   * `common` seeds visible state in both worlds (before the copy); `hidden` varies, in this world only, exactly the
   * state the op starts from — bob's marks (recents), bob's pins and others' home assignments (spaces) — and checks
   * that the stored delta is real; `check` asserts bob's visible result (all pages) as the control.
   */
  interface OpState {
    common(): void;
    hidden(twin: Harness): void;
    check(pages: ReturnType<typeof envelopeOf>[], input: Record<string, unknown>): void;
  }
  const stateFor: Record<string, OpState> = {
    recents: (() => {
      // bob's visible marks, interleaved by read_at with marks on documents he cannot read (this world only): a
      // hidden mark newest of all, one between each two visible marks and one oldest of all.
      const visible = () => [u.docs.alphaReadme, u.docs.teamPlan, u.docs.indexerDoc];
      const hiddenDocs = () => [u.docs.gammaNote, u.docs.privateDoc, u.docs.teamHidden, u.docs.beta.secret.doc.id];
      let t0 = 0;
      return {
        common() {
          t0 = h.clock.now();
          visible().forEach((id, i) => setReadMark(h.core.db, u.principals.bob.id, id, 1, t0 - (2 * i + 2) * MIN));
        },
        hidden(twin) {
          hiddenDocs().forEach((id, i) => setReadMark(h.core.db, u.principals.bob.id, id, 1, t0 - (2 * i + 1) * MIN));
          const marks = (db: Harness['core']['db']) => readMarksOf(db, u.principals.bob.id, t0).map((m) => m.doc_id);
          expect(marks(h.core.db).filter((id) => !marks(twin.core.db).includes(id)).sort()).toEqual([...hiddenDocs()].sort());
          expect(marks(h.core.db).length).toBe(marks(twin.core.db).length + hiddenDocs().length);
        },
        check(pages) {
          const items = pages.flatMap((p) => (p.body as { result: { items: { doc: { id: string } }[] } }).result.items.map((i) => i.doc.id));
          expect(items, 'recents: bob’s visible marks, newest read first, on every page').toEqual(visible());
        },
      };
    })(),
    spaces: {
      common() {
        // bob's stored pins: old-space (archived by then in a full run: kept in storage, hidden), proj-alpha, handoff.
        for (const p of listPins(h.core.db, u.principals.bob.id)) deletePin(h.core.db, u.principals.bob.id, p.space_id);
        for (const s of ['old-space', 'proj-alpha', 'handoff'] as const) placePin(h.core.db, u.principals.bob.id, u.spaces[s].id, null);
      },
      hidden(twin) {
        // This world only: a hidden pin (proj-beta) between bob's visible ones, and homes of other principals — one in
        // a space bob reads (bob-helper → proj-alpha), one in a space he cannot see (gammabot → proj-beta).
        placePin(h.core.db, u.principals.bob.id, u.spaces['proj-beta'].id, u.spaces.handoff.id);
        const home = h.core.db.prepare('UPDATE principals SET home_space_id = ? WHERE id = ?');
        home.run(u.spaces['proj-alpha'].id, u.principals['bob-helper'].id);
        home.run(u.spaces['proj-beta'].id, u.principals.gammabot.id);
        const pins = (db: Harness['core']['db']) => listPins(db, u.principals.bob.id).map((p) => p.space_id);
        expect(pins(h.core.db)).toEqual([u.spaces['old-space'].id, u.spaces['proj-alpha'].id, u.spaces['proj-beta'].id, u.spaces.handoff.id]);
        expect(pins(twin.core.db)).toEqual([u.spaces['old-space'].id, u.spaces['proj-alpha'].id, u.spaces.handoff.id]);
        const homes = (db: Harness['core']['db']) => db.prepare('SELECT name, home_space_id AS s FROM principals WHERE name IN (?, ?) ORDER BY name').all('bob-helper', 'gammabot');
        expect(homes(h.core.db)).toEqual([{ name: 'bob-helper', s: u.spaces['proj-alpha'].id }, { name: 'gammabot', s: u.spaces['proj-beta'].id }]);
        expect(homes(twin.core.db)).toEqual([{ name: 'bob-helper', s: null }, { name: 'gammabot', s: null }]);
      },
      check(pages) {
        const spaces = (pages[0]!.body as { result: { spaces: { slug: string; kind?: string; home_of?: string; pinned?: true; pin_order?: number }[] } }).result.spaces;
        const visiblePins = [...(u.spaces['old-space'].archived_at === null ? ['old-space'] : []), 'proj-alpha', 'handoff'];
        expect(spaces.filter((s) => s.pinned).sort((a, b) => a.pin_order! - b.pin_order!).map((s) => [s.slug, s.pin_order]), 'spaces: dense pin_order over the visible pins').toEqual(visiblePins.map((s, i) => [s, i + 1]));
        expect(spaces.filter((s) => s.kind !== undefined || s.home_of !== undefined), 'spaces: no other principal’s home').toEqual([]);
      },
    },
  };

  const twinWalk = (op: string) => async (): Promise<void> => {
    const spec = getOp(op)!.isolation;
    if (spec.kind !== 'inputs') throw new Error(`${op}: no isolation inputs`);
    const hidden = target();
    const { addressed, broad } = spec.build({ ...hidden, queries: [...hidden.queries, u.canary.beta.title, u.canary.beta.prefix, 'gamma', 'Gamma notes', 'Private plan', 'Salary', 'walk'] });
    expect(addressed.length + broad.length, op).toBeGreaterThan(0);
    const state = stateFor[op];
    state?.common();
    const twin = await cloneHarness(h);
    try {
      await addHidden();
      state?.hidden(twin);
      vi.useFakeTimers({ toFake: ['Date'] });
      twin.clock.advance(h.clock.now() - twin.clock.now());
      const bob = u.client('bob');
      const bobTwin = makeClient('rest', twin, u.tokens.bob);
      const markers = u.hiddenForBob();
      for (const a of addressed) {
        const r = await bob.raw(op, a.input);
        noLeak(r, markers, `${op} addressed`);
        expect(missingShape(r), JSON.stringify(a.input)).toBe(missingShape(await bob.raw(op, a.missing)));
        expect(envelopeOf(r), `${op} addressed twin ${JSON.stringify(a.input)}`).toEqual(envelopeOf(await bobTwin.raw(op, a.input)));
      }
      let pages = 0;
      for (const b of broad as Record<string, unknown>[]) {
        for (const input of op === 'today' || op === 'recents' ? [b, { ...b, limit: 1 }] : [b]) {
          const here = await allPageEnvelopes(bob, op, input);
          expect(here[0]!.status, `${op} ${JSON.stringify(input)}`).toBe(200);
          for (const e of here) noLeak({ status: e.status, headers: {}, text: JSON.stringify(e), body: e.body as never }, markers, `${op} broad`);
          expect(here, `${op} broad twin ${JSON.stringify(input)}`).toEqual(await allPageEnvelopes(bobTwin, op, input));
          state?.check(here, input);
          pages += here.length;
        }
      }
      if (op === 'jump') await jumpExistenceArm(bob, bobTwin);
      // A continuation is part of the walk where the op pages (bob has more than one item there).
      if (op === 'today' || op === 'recents') expect(pages, op).toBeGreaterThan(broad.length * 2);
      // Positive control: the superadmin sees the added hidden revision in this world only, so the twins really differ.
      const revOf = async (c: Client) => (await c.call<{ doc: { rev: number } }>('read', { space: 'proj-beta', path: 'gamma/notes.md', format: 'meta' })).doc.rev;
      expect(await revOf(u.client('alice'))).toBe((await revOf(makeClient('rest', twin, u.tokens.alice))) + 1);
    } finally {
      vi.useRealTimers();
      await twin.close();
    }
  };

  /**
   * admin_audit_query is an admin op (isolation not_applicable; admins see logged ids by design, §9.2): as bob, every
   * input — the 1.23 fields included — is the unknown-op answer, equal in the twin world; as olga and ops-admin (admin
   * capability, narrower deny) the grouped answer (its new doc_title) names nothing they cannot read.
   */
  const auditWalk = async (): Promise<void> => {
    const twin = await cloneHarness(h);
    try {
      await addHidden();
      const bob = u.client('bob');
      const bobTwin = makeClient('rest', twin, u.tokens.bob);
      const unknown = missingShape(await bob.raw('no_such_op', {}));
      const inputs: Record<string, unknown>[] = [
        {},
        { group: true },
        { group: true, hide_polling: true },
        { hide_polling: true },
        { doc_id: u.docs.privateDoc, group: true },
        { doc_id: RANDOM_ID, group: true },
        { principal: 'gammabot', group: true },
        { principal: 'no-such-principal', group: true },
        { space: 'proj-beta' },
        { space: 'no-such-space' },
      ];
      for (const input of inputs) {
        const r = await bob.raw('admin_audit_query', input);
        expect(missingShape(r), JSON.stringify(input)).toBe(unknown);
        expect(envelopeOf(r), JSON.stringify(input)).toEqual(envelopeOf(await bobTwin.raw('admin_audit_query', input)));
      }
      let groups = 0;
      // Someone read the protected documents (alice: a superadmin's read is logged with the id), so their groups exist.
      for (const id of [u.docs.privateDoc, u.docs.gammaNote]) await u.client('alice').call('read', { id });
      for (const who of ['olga', 'ops-admin'] as const) {
        const protectedFound = new Set<string>();
        for (const input of [{ group: true }, { group: true, hide_polling: true }, { group: true, principal: 'alphabot' }, { group: true, principal: 'gammabot' }, { group: true, space: 'proj-beta' }]) {
          for (const p of await allPageEnvelopes(u.client(who), 'admin_audit_query', { ...input, limit: 500 })) {
            expect(p.status).toBe(200);
            const gs = (p.body as { result: { groups: { doc_id?: string; doc_title?: string }[] } }).result.groups;
            groups += gs.length;
            const text = JSON.stringify(gs);
            for (const m of [u.canary.privateWord, u.canary.gammaWord, u.canary.beta.prefix]) expect(text.includes(m), `${who} ${JSON.stringify(input)} ${m.slice(0, 9)}`).toBe(false);
            // A logged hidden id stays, without a title.
            for (const g of gs) {
              if (g.doc_id === u.docs.privateDoc || g.doc_id === u.docs.gammaNote) {
                expect(Object.hasOwn(g, 'doc_title'), `${who} ${g.doc_id}`).toBe(false);
                protectedFound.add(g.doc_id);
              }
            }
          }
        }
        // The protected groups themselves were found (not only unrelated ones), each with its logged id and no title.
        expect([...protectedFound].sort(), who).toEqual([u.docs.privateDoc, u.docs.gammaNote].sort());
      }
      expect(groups).toBeGreaterThan(10);
    } finally {
      await twin.close();
    }
  };

  for (const op of NEW_OPS) {
    // Walked with the matrix cells of their op (each on its own world): conversations, conversation_get.
    if (SHARED_WALKS.includes(op)) continue;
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
    it(`walk ${op}: each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, twinWalk(op));
  }
  for (const op of ['spaces', 'read', 'handoff_send', 'handoff_inbox', 'history', 'admin_audit_query']) {
    // Walked with the matrix cells of their op (on that world): read, handoff_send, handoff_inbox.
    if (SHARED_WALKS.includes(op)) continue;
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
    it(`walk ${op} (new fields): each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, op === 'admin_audit_query' ? auditWalk : twinWalk(op));
  }
});
