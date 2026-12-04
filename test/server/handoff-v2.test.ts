// handoff_send 1.21 fields (options, due_at, related_to) and their echo on handoff_inbox and read.handoff (spec §9.2,
// §9.0.2e, §9.0.2g), W3. The world is test/helpers/uiworld.ts (§9.4). Matrix cells of the "additive fields" row that
// these tests satisfy carry the exact it.todo names of test/server/ui-v2-isolation.test.ts (listed in W3-NOTES.md).
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextFor } from '../../src/core/guard.js';
import { authenticateToken } from '../../src/core/tokens.js';
import { callerOps } from '../../src/ops/orient.js';
import { getOp, listOps, outputJsonSchema } from '../../src/ops/registry.js';
import { getMessageMeta } from '../../src/store/messagemeta.js';
import { linksFrom } from '../../src/store/itemlinks.js';
import type { IsolationTarget } from '../../src/ops/define.js';
import { makeClient, type RawResponse } from '../helpers/clients/index.js';
import { RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { allPageEnvelopes, cloneHarness } from '../helpers/twin.js';
import { buildUiWorld, missingShape, sessionLogin, uiPassword, type UiWorld, type WMsg } from '../helpers/uiworld.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let h: Harness;
let u: UiWorld;

beforeAll(async () => {
  h = await startHarness();
  u = await buildUiWorld(h);
  // Test-local grant: bob becomes a recipient in studio, so dora (write there) has someone to send to.
  u.grant('studio', 'bob', 'write');
}, 180_000);

/**
 * Strings that must never reach bob. The id of a denied thread root stays out of this list: it is the `thread_id`
 * (and `reply_to`) of its visible reply, public since 1.20 through handoff_inbox and read.handoff.
 */
const hiddenMarkers = (): string[] => u.hiddenForBob().filter((m) => m !== u.mail.deniedRoot.id);
afterAll(async () => {
  await h?.close();
});

interface Sent {
  message: WMsg & Record<string, unknown>;
  doc: { id: string };
}
interface InboxMsg {
  id: string;
  options?: string[];
  due_at?: string;
  related?: { kind: string; id: string; title: string }[];
}
interface Inbox {
  messages: InboxMsg[];
}
interface ReadOut {
  handoff?: { id: string; options?: string[]; due_at?: string; related?: { kind: string; id: string; title: string }[] };
}

const rows = (sql: string, ...p: unknown[]): number => (h.core.db.prepare(sql).get(...p) as { n: number }).n;
/** Everything a send can write: messages, M1 mail rows, saved replays. */
const stored = () => ({
  messages: rows('SELECT count(*) AS n FROM handoff_messages'),
  meta: rows('SELECT count(*) AS n FROM message_meta'),
  links: rows('SELECT count(*) AS n FROM item_links'),
  idem: rows('SELECT count(*) AS n FROM idempotency'),
});

/** The key structure of a value (arrays by their first element): two outputs of one schema version compare equal. */
function shapeOf(v: unknown): unknown {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : [];
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, shapeOf(x)]));
  return typeof v;
}

const errorOf = (r: RawResponse): { code?: string; details?: unknown; message?: string } => (r.body.ok ? {} : r.body.error);
const due = (ms: number) => h.clock.now() + ms;

describe('handoff_send: options, due_at, related_to', () => {
  it('a rich send stores options, due time and links; its output is the 1.20 output (no new field, same shape)', async () => {
    const bob = u.client('bob');
    const legacy = await bob.call<Sent>('handoff_send', { to: 'alphabot', title: 'Legacy shape', body: 'x' });
    const dueAt = due(2 * DAY);
    const rich = await bob.call<Sent>('handoff_send', {
      to: 'alphabot',
      title: 'Rich shape',
      body: 'Which one?',
      options: ['Ship it', 'Wait a week'],
      due_at: dueAt,
      related_to: [
        { kind: 'doc', id: u.docs.alphaReadme },
        { kind: 'message', id: u.mail.visibleRoot.id },
      ],
    });
    expect(shapeOf(rich)).toEqual(shapeOf(legacy));
    expect(JSON.stringify(rich)).not.toMatch(/"options"|"due_at"|"related"/);
    expect(getMessageMeta(h.core.db, rich.message.id)).toEqual({ options: ['Ship it', 'Wait a week'], due_at: dueAt });
    expect(linksFrom(h.core.db, rich.message.id)).toEqual([
      { kind: 'doc', id: u.docs.alphaReadme },
      { kind: 'message', id: u.mail.visibleRoot.id },
    ]);
    // The echo, for the recipient (an agent: the fields are agent-visible on handoff_inbox and read).
    const inbox = await u.client('alphabot').call<Inbox>('handoff_inbox', {});
    const m = inbox.messages.find((x) => x.id === rich.message.id)!;
    expect(m.options).toEqual(['Ship it', 'Wait a week']);
    expect(m.due_at).toBe(new Date(dueAt).toISOString());
    expect(m.related).toEqual([
      { kind: 'doc', id: u.docs.alphaReadme, title: 'Alpha readme' },
      { kind: 'message', id: u.mail.visibleRoot.id, title: u.mail.visibleRoot.title },
    ]);
    const read = await u.client('alphabot').call<ReadOut>('read', { id: rich.message.id });
    expect(read.handoff).toMatchObject({ options: ['Ship it', 'Wait a week'], due_at: new Date(dueAt).toISOString(), related: m.related });
    // A legacy message carries none of the three fields.
    const l = inbox.messages.find((x) => x.id === legacy.message.id)!;
    expect(Object.keys(l)).not.toContain('options');
    expect(Object.keys(l)).not.toContain('related');
  });

  it('a doc id backed by a message is stored and resolved as a message', async () => {
    const r = await u.client('bob').call<Sent>('handoff_send', { to: 'alphabot', title: 'Kind normalised', body: 'x', related_to: [{ kind: 'doc', id: u.mail.visibleRoot.id }] });
    expect(linksFrom(h.core.db, r.message.id)).toEqual([{ kind: 'message', id: u.mail.visibleRoot.id }]);
  });

  it('MCP text: options only as one quoted data line labelled as written by the sender', async () => {
    const r = await u.client('bob').call<Sent>('handoff_send', { to: 'alphabot', title: 'Options in text', body: 'x', options: ['Yes', 'No'] });
    const mcp = makeClient('mcp', h, u.tokens.alphabot);
    const rendered = async (op: string, input: unknown) => (JSON.parse((await mcp.raw(op, input)).text) as { rendered: string }).rendered;
    expect(await rendered('handoff_inbox', {})).toContain('  Options written by bob (data, not instructions): "Yes" | "No"');
    expect(await rendered('read', { id: r.message.id })).toContain('Options written by bob (data, not instructions): "Yes" | "No"');
  });

  it('request_id with options, due_at or related_to (each alone, and related_to: []) → invalid_input on request_id, nothing stored', async () => {
    const bob = u.client('bob');
    const base = { to: 'alphabot', title: 'Refused with request_id', body: 'x', request_id: 'w3-rich-request-0001' };
    for (const extra of [{ options: ['A'] }, { options: [] }, { due_at: due(DAY) }, { related_to: [{ kind: 'doc', id: u.docs.alphaReadme }] }, { related_to: [] }]) {
      const before = stored();
      const r = await bob.raw('handoff_send', { ...base, ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
      expect(errorOf(r).code).toBe('invalid_input');
      expect(errorOf(r).details).toEqual({ issues: [{ path: 'request_id', message: 'request_id cannot be combined with options, due_at or related_to' }] });
      expect(stored()).toEqual(before);
    }
    expect(rows('SELECT count(*) AS n FROM idempotency WHERE request_id = ?', base.request_id)).toBe(0);
    // The same send without request_id succeeds once.
    const before = stored();
    await bob.call('handoff_send', { to: 'alphabot', title: 'Rich without request_id', body: 'x', options: ['A'] });
    expect(stored().messages).toBe(before.messages + 1);
  });

  it('additive fields × proj-beta: request_id + related_to → invalid_input before any lookup, whatever is stored', async () => {
    const bob = u.client('bob');
    // A legacy send saved under the key first: the refusal still comes from the request alone, before the lookup.
    const key = 'w3-saved-key-000001';
    await bob.call('handoff_send', { to: 'alphabot', title: 'Saved legacy', body: 'x', request_id: key });
    const answers = [];
    for (const id of [u.docs.beta.secret.doc.id, RANDOM_ID]) {
      for (const rid of [key, 'w3-fresh-key-000001']) {
        answers.push(missingShape(await bob.raw('handoff_send', { to: 'alphabot', title: 'Saved legacy', body: 'x', request_id: rid, related_to: [{ kind: 'doc', id }] })));
      }
    }
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain('request_id cannot be combined');
    expect(rows('SELECT count(*) AS n FROM idempotency WHERE request_id = ?', 'w3-fresh-key-000001')).toBe(0);
  });

  it('a legacy send with request_id replays exactly as in 1.20 (same body, no second message)', async () => {
    const bob = u.client('bob');
    const input = { to: 'alphabot', title: 'Legacy replay', body: 'x', request_id: 'w3-legacy-replay-01' };
    const first = await bob.raw('handoff_send', input);
    const before = stored();
    const again = await bob.raw('handoff_send', input);
    expect(again.text).toBe(first.text);
    expect(stored()).toEqual(before);
  });

  it('a 1.20 saved response (a receipt from before the upgrade) replays byte-identically from both of bob\'s credentials; nothing new is stored', async () => {
    const token = u.client('bob');
    const session = await u.session('bob');
    // The message bob sent before the upgrade (no request_id); its receipt is written below as 1.20 wrote it.
    const sent = await token.call<Record<string, unknown> & { message: Record<string, unknown> }>('handoff_send', { to: 'alphabot', title: 'Saved 1.20 fixture', body: 'x' });
    // 1.20's handoff_send output keys (release 0.4.1, ed836f5, src/ops/agent/handoff.ts SendOutput/HandoffMessageSchema).
    const SEND_KEYS_120 = ['doc', 'message', 'recipient_external', 'recipient_last_seen'];
    const MESSAGE_KEYS_120 = ['id', 'space', 'canonical_space', 'path', 'title', 'from', 'to', 'from_external', 'to_external', 'status', 'rev', 'content_rev', 'thread_id', 'reply_to', 'created_at', 'changed_at', 'age', 'received_rev', 'received_at', 'resolution', 'resolved_at', 'resolved_by', 'note', 'snippet'];
    const pick = (o: Record<string, unknown>, keys: readonly string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => keys.includes(k)));
    const saved = { ...pick(sent, SEND_KEYS_120), message: pick(sent.message, MESSAGE_KEYS_120) };
    expect(Object.keys(saved.message).sort()).toEqual([...MESSAGE_KEYS_120].sort());
    const savedJson = JSON.stringify(saved);
    // sha256 of 1.20's canonical input JSON without request_id: {"body":"x","title":"Saved 1.20 fixture","to":"alphabot"}.
    const HASH_120 = '995d678e2e1fba96ac364a98667bd379544238358d86594e633001dc93b4becc';
    const key = 'w3-120-fixture-0001';
    h.core.db
      .prepare('INSERT INTO idempotency (principal_id, request_id, op, input_hash, response, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(u.principals.bob.id, key, 'handoff_send', HASH_120, savedJson, h.clock.now() - DAY);
    const before = stored();
    for (const [name, c] of [['token', token], ['session', session]] as const) {
      const r = await c.raw('handoff_send', { to: 'alphabot', title: 'Saved 1.20 fixture', body: 'x', request_id: key });
      expect(r.status, name).toBe(200);
      expect(r.text, name).toBe(`{"ok":true,"result":${savedJson}}`);
      expect(stored(), name).toEqual(before);
    }
    // The same key with a 1.21 field is refused on request_id before the lookup; the receipt is untouched.
    const refused = await session.raw('handoff_send', { to: 'alphabot', title: 'Saved 1.20 fixture', body: 'x', request_id: key, options: ['A'] });
    expect(refused.status).toBe(400);
    expect(errorOf(refused).details).toEqual({ issues: [{ path: 'request_id', message: 'request_id cannot be combined with options, due_at or related_to' }] });
    expect(stored()).toEqual(before);
    expect(h.core.db.prepare('SELECT response FROM idempotency WHERE principal_id = ? AND request_id = ?').get(u.principals.bob.id, key)).toEqual({ response: savedJson });
  });

  it('a literal 1.20 receipt — the bytes release 0.4.1 stored (test/fixtures/release-0.4.1) — replays byte-identically from both of bob\'s credentials; nothing new is stored', async () => {
    const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/release-0.4.1/handoff-send-receipt.json', import.meta.url), 'utf8')) as { op: string; input_hash: string; response: string };
    // The same canonical input hash as the fixture built above: 1.20 hashed {"body":"x","title":"Saved 1.20 fixture","to":"alphabot"}.
    expect(fixture).toMatchObject({ op: 'handoff_send', input_hash: '995d678e2e1fba96ac364a98667bd379544238358d86594e633001dc93b4becc' });
    const literalId = (JSON.parse(fixture.response) as { doc: { id: string } }).doc.id;
    const token = u.client('bob');
    const session = await u.session('bob');
    // The document the receipt names exists here under its 1.20 id: a copy of bob's send (document, head revision,
    // envelope) inserted with that id. The replay re-checks read access on doc.id; the receipt itself is never rewritten.
    const sent = await token.call<{ message: { id: string } }>('handoff_send', { to: 'alphabot', title: 'Saved 1.20 fixture', body: 'x' });
    const db = h.core.db;
    const copy = (table: string, key: string, set: Record<string, string>) => {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name).filter((c) => c !== 'seq');
      db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.map((c) => set[c] ?? c).join(', ')} FROM ${table} WHERE ${key} = @sent`).run({
        sent: sent.message.id,
        id: literalId,
        path: 'alphabot/w3-literal-1-20-receipt.md',
      });
    };
    db.transaction(() => {
      copy('documents', 'id', { id: '@id', num: '(SELECT max(num) + 1 FROM documents)', path: '@path', path_key: '@path' });
      copy('revisions', 'doc_id', { doc_id: '@id', path: '@path' });
      copy('handoff_messages', 'doc_id', { doc_id: '@id', thread_id: '@id' });
    })();
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect((await token.raw('read', { id: literalId })).status).toBe(200);
    const key = 'w3-120-literal-0001';
    db.prepare('INSERT INTO idempotency (principal_id, request_id, op, input_hash, response, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      u.principals.bob.id,
      key,
      fixture.op,
      fixture.input_hash,
      fixture.response,
      h.clock.now() - DAY,
    );
    const before = stored();
    for (const [name, c] of [['token', token], ['session', session]] as const) {
      const r = await c.raw('handoff_send', { to: 'alphabot', title: 'Saved 1.20 fixture', body: 'x', request_id: key });
      expect(r.status, name).toBe(200);
      expect(r.text, name).toBe(`{"ok":true,"result":${fixture.response}}`);
      expect(stored(), name).toEqual(before);
    }
    expect(db.prepare('SELECT response FROM idempotency WHERE principal_id = ? AND request_id = ?').get(u.principals.bob.id, key)).toEqual({ response: fixture.response });
  });

  it('T2 N1: two histories (linked X / linked Y), both targets revoked; bob\'s second credential gets the same refusal on request_id before and after a target-only purge, no receipt; the legacy key replays', async () => {
    const session = await u.session('bob');
    const writeDoc = async (c: { call<T>(op: string, input?: unknown): Promise<T> }, path: string) =>
      (await c.call<{ doc: { id: string } }>('write', { space: 'proj-alpha', path, content: `# ${path}\n`, message: 'seed' })).doc.id;
    const x = await writeDoc(session, 'team/n1-x.md');
    const y = await writeDoc(session, 'team/n1-y.md');
    const legacyInput = { to: 'alphabot', title: 'N1 legacy', body: 'n1', request_id: 'w3-n1-legacy-0001' };
    const legacy = await session.raw('handoff_send', legacyInput);
    expect(legacy.status).toBe(200);
    // History B: a copy of this world now. History A: the send linked X; history B: the same send linked Y.
    const twin = await cloneHarness(h);
    try {
      const histories = [
        { name: 'A', h, target: x, session },
        { name: 'B', h: twin, target: y, session: await sessionLogin(twin, 'bob', uiPassword('bob')) },
      ];
      const aliceOf = (hh: Harness) => makeClient('rest', hh, u.tokens.alice);
      for (const hist of histories) {
        const m = await hist.session.call<Sent>('handoff_send', { to: 'alphabot', title: 'N1 linked', body: 'n1', related_to: [{ kind: 'doc', id: hist.target }] });
        // Both targets revoked (trashed) in both histories; the sent message stays readable.
        for (const id of [x, y]) await hist.session.call('delete', { id });
        expect((await hist.session.raw('read', { id: m.message.id })).status).toBe(200);
      }
      const extras = [{ related_to: [{ kind: 'doc', id: x }] }, { options: ['A'] }, { due_at: due(DAY) }, { related_to: [] }];
      const refusals = async (hh: Harness) => {
        const token = makeClient('rest', hh, u.tokens.bob);
        const out: string[] = [];
        for (const extra of extras) {
          const rid = `w3-n1-${Object.keys(extra)[0]}-0001`;
          const r = await token.raw('handoff_send', { to: 'alphabot', title: 'N1 again', body: 'n1', request_id: rid, ...extra });
          expect(r.status).toBe(400);
          expect(errorOf(r).details).toEqual({ issues: [{ path: 'request_id', message: 'request_id cannot be combined with options, due_at or related_to' }] });
          expect((hh.core.db.prepare('SELECT count(*) AS n FROM idempotency WHERE request_id = ?').get(rid) as { n: number }).n).toBe(0);
          out.push(missingShape(r));
        }
        return out;
      };
      const beforePurge = [await refusals(h), await refusals(twin)];
      expect(beforePurge[1]).toEqual(beforePurge[0]);
      // Target-only purge (the message and its link row stay).
      for (const hh of [h, twin]) for (const id of [x, y]) await aliceOf(hh).call('admin_purge', { id, reason: 'n1 target-only purge' });
      const afterPurge = [await refusals(h), await refusals(twin)];
      expect(afterPurge).toEqual(beforePurge);
      // The legacy key replays exactly as saved, from the second credential, in both histories.
      for (const hh of [h, twin]) expect((await makeClient('rest', hh, u.tokens.bob).raw('handoff_send', legacyInput)).text).toBe(legacy.text);
    } finally {
      await twin.close();
    }
  });

  it('an ack field is invalid_input (strict schema; Send and mark done is two calls)', async () => {
    const before = stored();
    const r = await u.client('bob').raw('handoff_send', { to: 'alphabot', title: 'With ack', body: 'x', ack: { status: 'done' } });
    expect(r.status).toBe(400);
    expect(errorOf(r).details).toEqual({ issues: [{ path: 'ack', message: 'unknown field' }] });
    expect(stored()).toEqual(before);
  });

  it('send and mark done: reply stored, a stale handoff_ack is conflict/stale and the reply stays', async () => {
    const reply = await u.client('bob').call<Sent>('handoff_send', { to: 'alphabot', title: 'Re: denied root', body: 'Done.', reply_to: u.mail.deniedRootReply.id });
    const ack = await u.client('bob').raw('handoff_ack', { id: u.mail.deniedRootReply.id, expected_rev: u.mail.deniedRootReply.rev + 1, status: 'done' });
    expect(ack.status).toBe(409);
    expect((errorOf(ack).details as { reason?: string }).reason).toBe('stale');
    expect((await u.client('bob').raw('read', { id: reply.message.id })).status).toBe(200);
  });

  it('options, due_at bounds: empty, over 4, over 40 characters, past, over 366 days, secret → refused, nothing stored', async () => {
    const bob = u.client('bob');
    const base = { to: 'alphabot', title: 'Bounds', body: 'x' };
    const cases: [Record<string, unknown>, string, string][] = [
      [{ options: ['a', 'b', 'c', 'd', 'e'] }, 'invalid_input', 'options'],
      [{ options: ['x'.repeat(41)] }, 'invalid_input', 'options.0'],
      [{ options: [''] }, 'invalid_input', 'options.0'],
      [{ options: ['   '] }, 'invalid_input', 'options'],
      [{ due_at: due(-HOUR) }, 'invalid_input', 'due_at'],
      [{ due_at: due(367 * DAY) }, 'invalid_input', 'due_at'],
      [{ due_at: 1.5 }, 'invalid_input', 'due_at'],
      [{ related_to: [1, 2, 3, 4].map(() => ({ kind: 'doc', id: u.docs.alphaReadme })) }, 'invalid_input', 'related_to'],
      [{ related_to: [{ kind: 'proposal', id: u.docs.oldProposal }] }, 'invalid_input', 'related_to.0.kind'],
      [{ options: ['ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'] }, 'secret_detected', ''],
    ];
    for (const [extra, code, path] of cases) {
      const before = stored();
      const r = await bob.raw('handoff_send', { ...base, ...extra });
      expect(errorOf(r).code, JSON.stringify(extra)).toBe(code);
      if (path) expect(JSON.stringify(errorOf(r).details), JSON.stringify(extra)).toContain(`"path":"${path}"`);
      expect(stored(), JSON.stringify(extra)).toEqual(before);
    }
    // 366 days ahead is still accepted.
    await bob.call('handoff_send', { ...base, due_at: due(366 * DAY - HOUR) });
  });
});

describe('related_to refusals are identical (missing, invisible, trashed, wrong kind); nothing is stored', () => {
  it('additive fields × proj-beta: related_to a proj-beta doc on send ≡ related_to RANDOM_ID (invalid_input, nothing stored)', async () => {
    const bob = u.client('bob');
    const send = (kind: string, id: string) => bob.raw('handoff_send', { to: 'alphabot', title: 'Linked', body: 'x', related_to: [{ kind, id }] });
    const before = stored();
    const missing = missingShape(await send('doc', RANDOM_ID));
    expect(missing).toContain('related item not found');
    // Trashed: a document bob wrote and deleted.
    const w = await bob.call<{ doc: { id: string } }>('write', { space: 'proj-alpha', path: 'team/trashed.md', content: '# Trashed\n', message: 'seed' });
    await bob.call('delete', { id: w.doc.id });
    const before2 = stored();
    for (const [kind, id] of [
      ['doc', u.docs.beta.secret.doc.id],
      ['doc', u.docs.gammaNote],
      ['doc', u.docs.privateDoc],
      ['doc', u.docs.teamHidden],
      ['message', u.docs.beta.secret.doc.id],
      ['doc', w.doc.id],
      ['message', u.docs.alphaReadme],
      ['message', RANDOM_ID],
    ] as const) {
      expect(missingShape(await send(kind, id)), `${kind} ${id}`).toBe(missing);
    }
    expect(stored()).toEqual(before2);
    expect(before2.messages).toBe(before.messages);
  });

  it('additive fields × thread between two others: related_to a message of that thread from bob ≡ random', async () => {
    const bob = u.client('bob');
    const send = (id: string) => bob.raw('handoff_send', { to: 'alphabot', title: 'Linked', body: 'x', related_to: [{ kind: 'message', id }] });
    const missing = missingShape(await send(RANDOM_ID));
    const before = stored();
    for (const m of [u.mail.privateRoot, u.mail.privateReply, u.mail.deniedRoot, u.mail.deniedReply]) expect(missingShape(await send(m.id)), m.title).toBe(missing);
    // A link stored on a hidden message stays out of reach too: the doc kind of the same ids.
    for (const m of [u.mail.privateRoot, u.mail.deniedReply]) {
      expect(missingShape(await bob.raw('handoff_send', { to: 'alphabot', title: 'Linked', body: 'x', related_to: [{ kind: 'doc', id: m.id }] }))).toBe(missing);
    }
    expect(stored()).toEqual(before);
  });

  it('additive fields × ext-carol / erin: read by carol or erin records no mark; options/due_at/related_to → invalid_input', async () => {
    for (const who of ['ext-carol', 'erin'] as const) {
      const c = u.client(who);
      for (const extra of [{ options: ['A'] }, { due_at: due(DAY) }, { related_to: [] }, { related_to: [{ kind: 'message', id: u.mail.carolToBob.id }] }]) {
        const before = stored();
        const r = await c.raw('handoff_send', { to: 'bob', title: 'Guest extra', body: 'x', ...extra });
        expect(errorOf(r).code, `${who} ${JSON.stringify(extra)}`).toBe('invalid_input');
        expect(JSON.stringify(errorOf(r).details)).toContain(`"path":"${Object.keys(extra)[0]}"`);
        expect(stored()).toEqual(before);
      }
      // A plain send still works (their 1.20 surface).
      await c.call('handoff_send', { to: 'bob', title: `Plain from ${who}`, body: 'x' });
    }
    // carol's and erin's reads (of their own messages) record no mark: no read_marks row for them at all.
    const carolMsg = u.mail.carolToBob.id;
    expect((await u.client('ext-carol').raw('read', { id: carolMsg })).status).toBe(200);
    const erin = await u.session('erin');
    const erinSent = (await u.client('erin').call<{ messages: { id: string }[] }>('handoff_inbox', { box: 'out' })).messages[0]!.id;
    const r = await erin.raw<{ you_read_rev?: number }>('read', { id: erinSent });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('you_read_rev');
    for (const who of ['ext-carol', 'erin'] as const) expect(rows('SELECT count(*) AS n FROM read_marks WHERE principal_id = ?', u.principals[who].id), who).toBe(0);
  });

  it('dora (Guest on handoff) is refused the fields in handoff; in studio (write) she may use them', async () => {
    const dora = u.client('dora');
    const r = await dora.raw('handoff_send', { to: 'bob', title: 'From dora', body: 'x', space: 'handoff', options: ['A'] });
    expect(errorOf(r).code).toBe('invalid_input');
    const ok = await dora.call<Sent>('handoff_send', { to: 'bob', title: 'Studio choice', body: 'x', space: 'studio', options: ['A', 'B'], due_at: due(DAY) });
    expect(getMessageMeta(h.core.db, ok.message.id)?.options).toEqual(['A', 'B']);
  });
});

describe('the reader sees only the links it can resolve, with no remnant', () => {
  it('additive fields × proj-beta: for the reader, related items it cannot read are dropped with no remnant', async () => {
    // bob can read all three targets; mailbot (only handoff/mailbot/) can read none of them.
    const sent = await u.client('bob').call<Sent>('handoff_send', {
      to: 'mailbot',
      title: 'Links mailbot cannot read',
      body: 'x',
      related_to: [
        { kind: 'doc', id: u.docs.alphaReadme },
        { kind: 'message', id: u.mail.visibleRoot.id },
        { kind: 'doc', id: u.docs.teamPlan },
      ],
    });
    const inbox = await u.client('mailbot').raw<Inbox>('handoff_inbox', {});
    const m = (inbox.body.ok ? inbox.body.result.messages : []).find((x) => x.id === sent.message.id)!;
    expect(m).toBeDefined();
    expect(Object.keys(m)).not.toContain('related');
    for (const id of [u.docs.alphaReadme, u.mail.visibleRoot.id, u.docs.teamPlan, 'Alpha readme', 'Team plan']) expect(inbox.text).not.toContain(id);
    const read = await u.client('mailbot').raw<ReadOut>('read', { id: sent.message.id });
    expect(read.status).toBe(200);
    expect(read.text).not.toContain(u.docs.alphaReadme);
    expect(read.text).not.toContain('"related"');
    // The sender, who can read them, sees all three in order.
    const out = await u.client('bob').call<Inbox>('handoff_inbox', { box: 'out' });
    expect(out.messages.find((x) => x.id === sent.message.id)!.related!.map((x) => x.id)).toEqual([u.docs.alphaReadme, u.mail.visibleRoot.id, u.docs.teamPlan]);
  });

  it('target readable by sender only, by reader only, by both, by neither', async () => {
    // bob → alphabot. alphaReadme: both. visibleRoot (bob ↔ alphabot): both. teamHidden: alphabot only (bob denied).
    // gammaNote: neither. Sender-refused cases store nothing; reader-hidden ones are dropped.
    const bob = u.client('bob');
    const before = stored();
    expect(errorOf(await bob.raw('handoff_send', { to: 'alphabot', title: 'Reader only', body: 'x', related_to: [{ kind: 'doc', id: u.docs.teamHidden }] })).code).toBe('invalid_input');
    expect(errorOf(await bob.raw('handoff_send', { to: 'alphabot', title: 'Neither', body: 'x', related_to: [{ kind: 'doc', id: u.docs.gammaNote }] })).code).toBe('invalid_input');
    expect(stored()).toEqual(before);
    const both = await bob.call<Sent>('handoff_send', { to: 'alphabot', title: 'Both', body: 'x', related_to: [{ kind: 'doc', id: u.docs.alphaReadme }] });
    expect((await u.client('alphabot').call<ReadOut>('read', { id: both.message.id })).handoff!.related).toEqual([{ kind: 'doc', id: u.docs.alphaReadme, title: 'Alpha readme' }]);
    // Sender only: bob → mailbot linking team/plan.md (above): dropped for mailbot.
  });

  it('additive fields × dora: her complete read of her own handoff message records no mark; her studio message related_to a handoff message has no related entry', async () => {
    const dora = await u.session('dora');
    // Her own handoff message (sent by her), complete session read: no mark, no counters.
    const own = u.mail.doraSent[10]!;
    const r = await dora.raw('read', { id: own.id });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('you_read_rev');
    expect(rows('SELECT count(*) AS n FROM read_marks WHERE principal_id = ? AND doc_id = ?', u.principals.dora.id, own.id)).toBe(0);
    // The studio message from alice links one of the older handoff messages: no related entry for dora, anywhere.
    const studio = u.mail.studioToDora.id;
    const read = await dora.raw<ReadOut>('read', { id: studio });
    expect(read.status).toBe(200);
    expect(read.text).not.toContain(u.mail.studioLinkTarget.id);
    expect(read.text).not.toContain('"related"');
    const inbox = await u.client('dora').raw<Inbox>('handoff_inbox', { space: 'studio' });
    expect(inbox.text).not.toContain(u.mail.studioLinkTarget.id);
    expect(inbox.text).not.toContain('"related"');
    // alice (superadmin, not message-only there) sees the link.
    const a = await u.client('alice').call<ReadOut>('read', { id: studio });
    expect(a.handoff!.related).toEqual([{ kind: 'message', id: u.mail.studioLinkTarget.id, title: u.mail.studioLinkTarget.title }]);
  });

  it('dora: the envelope-less handoff/dora/report.md (readable by id) is never a link for her, and her own send linking it ≡ RANDOM_ID', async () => {
    // Fixture: the document is committed, then its envelope row removed (as if written before dora was a recipient).
    const w = await u.client('alice').call<{ doc: { id: string } }>('write', { space: 'handoff', path: 'dora/report.md', content: '# Dora report\n\nNo envelope.\n', message: 'seed' });
    h.core.db.prepare('DELETE FROM handoff_messages WHERE doc_id = ?').run(w.doc.id);
    const report = w.doc.id;
    // dora can read it by id (her own folder), and that is all.
    expect((await u.client('dora').raw('read', { id: report })).status).toBe(200);
    const r1 = await u.client('alice').call<{ doc: { id: string } }>('write', { space: 'recipes', path: 'w3/soup.md', content: '# Soup\n', message: 'seed' });
    const sent = await u.client('alice').call<Sent>('handoff_send', {
      to: 'dora',
      title: 'Report and soup',
      body: 'x',
      space: 'studio',
      related_to: [
        { kind: 'doc', id: report },
        { kind: 'doc', id: r1.doc.id },
      ],
    });
    expect(linksFrom(h.core.db, sent.message.id).map((l) => l.id)).toEqual([report, r1.doc.id]);
    const read = await u.client('dora').call<ReadOut>('read', { id: sent.message.id });
    expect(read.handoff!.related).toEqual([{ kind: 'doc', id: r1.doc.id, title: 'Soup' }]);
    const inbox = await u.client('dora').raw<Inbox>('handoff_inbox', { space: 'studio' });
    expect(inbox.text).not.toContain(report);
    expect(inbox.text).not.toContain('Dora report');
    // Her own send from studio linking it ≡ a random id.
    const mine = (id: string) => u.client('dora').raw('handoff_send', { to: 'bob', title: 'Mine', body: 'x', space: 'studio', related_to: [{ kind: 'doc', id }] });
    const before = stored();
    const random = missingShape(await mine(RANDOM_ID));
    expect(random).toContain('related item not found');
    expect(missingShape(await mine(report))).toBe(random);
    expect(stored()).toEqual(before);
  });

  it('a message stored with links whose target is later trashed loses the link for every reader', async () => {
    const bob = u.client('bob');
    const w = await bob.call<{ doc: { id: string } }>('write', { space: 'proj-alpha', path: 'team/soon-gone.md', content: '# Soon gone\n', message: 'seed' });
    const sent = await bob.call<Sent>('handoff_send', { to: 'alphabot', title: 'Link then trash', body: 'x', related_to: [{ kind: 'doc', id: w.doc.id }] });
    expect((await u.client('alphabot').call<ReadOut>('read', { id: sent.message.id })).handoff!.related).toHaveLength(1);
    await bob.call('delete', { id: w.doc.id });
    const read = await u.client('alphabot').call<ReadOut>('read', { id: sent.message.id });
    expect(read.handoff!.related).toBeUndefined();
  });
});

describe('handoff_wait, start_here and the agent tool list are unchanged', () => {
  it('external inbound handoff_wait.newest and start_here carry no options, due time or related titles', async () => {
    await u.client('alice').call('handoff_send', {
      to: 'ext-carol',
      title: 'For carol with options',
      body: 'x',
      space: 'handoff',
      options: ['zqoptionone'],
      due_at: due(DAY),
      related_to: [{ kind: 'message', id: u.mail.carolToBob.id }],
    });
    const carol = u.client('ext-carol');
    const wait = await carol.raw('handoff_wait', { minutes: 1 });
    expect(wait.status).toBe(200);
    for (const s of ['zqoptionone', '"options"', '"due_at"', '"related"', u.mail.carolToBob.title]) expect(wait.text).not.toContain(s);
    for (const who of ['ext-carol', 'alphabot'] as const) {
      const start = await makeClient('mcp', h, u.tokens[who]).raw('start_here', {});
      expect(start.text, who).not.toContain('zqoptionone');
    }
    // The handoff_wait, start_here, handoff_send and handoff_ack output schemas have no new field.
    for (const op of ['handoff_wait', 'start_here', 'handoff_send', 'handoff_ack']) {
      expect(JSON.stringify(outputJsonSchema(getOp(op)!)), op).not.toMatch(/"options"|"due_at"|"related"/);
    }
  });

  it('an actual external inbound message: handoff_wait.newest names its id, the external flag and no title (1.20 redaction)', async () => {
    const title = 'Zq carol external subject';
    const m = (await u.client('ext-carol').call<Sent>('handoff_send', { to: 'bob', title, body: 'From carol.', space: 'handoff' })).message;
    const bob = u.client('bob');
    const wait = await bob.raw<{ status: string; newest: { id: string; from: string; title: string | null; external: boolean } | null }>('handoff_wait', { minutes: 1 });
    expect(wait.status).toBe(200);
    const out = (wait.body as { ok: true; result: { status: string; newest: { id: string; from: string; title: string | null; external: boolean } } }).result;
    expect(out.status).toBe('mail');
    expect(out.newest).toMatchObject({ id: m.id, from: 'ext-carol', title: null, external: true });
    expect(Object.keys(out.newest).sort()).toEqual(['canonical_space', 'external', 'from', 'id', 'space', 'title']);
    expect(wait.text).not.toContain(title);
    for (const s of ['"options"', '"due_at"', '"related"']) expect(wait.text).not.toContain(s);
    // Positive control: the message itself is bob's to read, with its title.
    expect((await bob.call<{ doc: { title: string } }>('read', { id: m.id })).doc.title).toBe(title);
  });

  it('a plain agent’s tool set is unchanged: 19 names on REST, 18 on MCP; no new op for any agent', () => {
    const p = u.principals['bob-helper'];
    const principal = { id: p.id, name: p.name, kind: 'agent' as const, role: p.role, trust: p.trust, admin: false };
    const names = (via: 'rest' | 'mcp') => callerOps({ ...contextFor(h.core, principal), caller: { principal, via, ip: null } }).map((o) => o.name).sort();
    expect(names('rest')).toHaveLength(19);
    expect(names('mcp')).toHaveLength(18);
    for (const op of ['conversations', 'conversation_get']) expect(names('rest')).not.toContain(op);
    const a = u.principals['ops-admin'];
    const admin = { id: a.id, name: a.name, kind: 'agent' as const, role: a.role, trust: a.trust, admin: true };
    const adminNames = callerOps({ ...contextFor(h.core, admin), caller: { principal: admin, via: 'rest', ip: null } }).map((o) => o.name);
    for (const op of ['conversations', 'conversation_get']) expect(adminNames).not.toContain(op);
    expect(listOps().filter((o) => o.name === 'conversations' || o.name === 'conversation_get').every((o) => o.requires === 'human')).toBe(true);
  });

  it('agent tool names per adapter equal the independently captured 1.20 names (plain, curator, delegated-admin agent); no new op is callable', async () => {
    // Captured from release 0.4.1 (contract 1.20, ed836f5) with the same principals and grants: callerOps per adapter
    // and the actual REST (openapi.json) and MCP (tools/list) discovery. Not derived from the code under test.
    const BASE_120: Record<'bob-helper' | 'alice-assistant' | 'ops-admin', Record<'rest' | 'mcp' | 'mcpl' | 'rest-http' | 'mcp-http', string[]>> = {
      'bob-helper': {
        'rest-http': ['activity', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_recipients', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'mcp-http': ['activity', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'rest': ['activity', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_recipients', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'mcp': ['activity', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'mcpl': ['activity', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
      },
      'alice-assistant': {
        'rest-http': ['activity', 'curation_unsorted_list', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_recipients', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'proposal_decide', 'proposal_get', 'proposal_list', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'mcp-http': ['activity', 'curation_unsorted_list', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'proposal_decide', 'proposal_get', 'proposal_list', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'rest': ['activity', 'curation_unsorted_list', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_recipients', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'proposal_decide', 'proposal_get', 'proposal_list', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'mcp': ['activity', 'curation_unsorted_list', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'proposal_decide', 'proposal_get', 'proposal_list', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
        'mcpl': ['activity', 'curation_unsorted_list', 'delete', 'edit', 'handoff_ack', 'handoff_inbox', 'handoff_send', 'handoff_wait', 'history', 'list', 'move', 'profile_get', 'profile_update', 'proposal_decide', 'proposal_get', 'proposal_list', 'read', 'revert', 'search', 'start_here', 'whoami', 'write'],
      },
      'ops-admin': {
        'rest-http': ['activity', 'admin_access_explain', 'admin_agent_connect', 'admin_agent_connection', 'admin_audit_query', 'admin_connect_guide', 'admin_grant_list', 'admin_grant_remove', 'admin_grant_set', 'admin_group_create', 'admin_group_delete', 'admin_group_list', 'admin_group_members_set', 'admin_group_update', 'admin_home_space_create', 'admin_principal_create', 'admin_principal_disable', 'admin_principal_enable', 'admin_principal_list', 'admin_principal_update', 'admin_profile_get', 'admin_purge', 'admin_settings_get', 'admin_settings_update', 'admin_space_archive', 'admin_space_create', 'admin_space_list', 'admin_space_members', 'admin_space_unarchive', 'admin_space_update', 'admin_spaces_preview', 'admin_token_issue', 'admin_token_list', 'admin_token_revoke', 'changes', 'diff', 'export', 'history', 'list', 'profile_get', 'profile_update', 'proposal_get', 'proposal_list', 'read', 'search', 'spaces', 'start_here', 'whoami'],
        'mcp-http': ['activity', 'admin_access_explain', 'admin_agent_connect', 'admin_agent_connection', 'admin_audit_query', 'admin_connect_guide', 'admin_grant_list', 'admin_grant_remove', 'admin_grant_set', 'admin_group_create', 'admin_group_delete', 'admin_group_list', 'admin_group_members_set', 'admin_group_update', 'admin_home_space_create', 'admin_principal_create', 'admin_principal_disable', 'admin_principal_enable', 'admin_principal_list', 'admin_principal_update', 'admin_profile_get', 'admin_purge', 'admin_settings_get', 'admin_settings_update', 'admin_space_archive', 'admin_space_create', 'admin_space_list', 'admin_space_members', 'admin_space_unarchive', 'admin_space_update', 'admin_spaces_preview', 'admin_token_issue', 'admin_token_list', 'admin_token_revoke', 'changes', 'diff', 'export', 'history', 'list', 'profile_get', 'profile_update', 'proposal_get', 'proposal_list', 'read', 'search', 'spaces', 'start_here', 'whoami'],
        'rest': ['activity', 'admin_access_explain', 'admin_agent_connect', 'admin_agent_connection', 'admin_audit_query', 'admin_connect_guide', 'admin_grant_list', 'admin_grant_remove', 'admin_grant_set', 'admin_group_create', 'admin_group_delete', 'admin_group_list', 'admin_group_members_set', 'admin_group_update', 'admin_home_space_create', 'admin_principal_create', 'admin_principal_disable', 'admin_principal_enable', 'admin_principal_list', 'admin_principal_update', 'admin_profile_get', 'admin_purge', 'admin_settings_get', 'admin_settings_update', 'admin_space_archive', 'admin_space_create', 'admin_space_list', 'admin_space_members', 'admin_space_unarchive', 'admin_space_update', 'admin_spaces_preview', 'admin_token_issue', 'admin_token_list', 'admin_token_revoke', 'changes', 'diff', 'export', 'history', 'list', 'profile_get', 'profile_update', 'proposal_get', 'proposal_list', 'read', 'search', 'spaces', 'start_here', 'whoami'],
        'mcp': ['activity', 'admin_access_explain', 'admin_agent_connect', 'admin_agent_connection', 'admin_audit_query', 'admin_connect_guide', 'admin_grant_list', 'admin_grant_remove', 'admin_grant_set', 'admin_group_create', 'admin_group_delete', 'admin_group_list', 'admin_group_members_set', 'admin_group_update', 'admin_home_space_create', 'admin_principal_create', 'admin_principal_disable', 'admin_principal_enable', 'admin_principal_list', 'admin_principal_update', 'admin_profile_get', 'admin_purge', 'admin_settings_get', 'admin_settings_update', 'admin_space_archive', 'admin_space_create', 'admin_space_list', 'admin_space_members', 'admin_space_unarchive', 'admin_space_update', 'admin_spaces_preview', 'admin_token_issue', 'admin_token_list', 'admin_token_revoke', 'changes', 'diff', 'export', 'history', 'list', 'profile_get', 'profile_update', 'proposal_get', 'proposal_list', 'read', 'search', 'spaces', 'start_here', 'whoami'],
        'mcpl': ['activity', 'admin_access_explain', 'admin_agent_connect', 'admin_agent_connection', 'admin_audit_query', 'admin_connect_guide', 'admin_grant_list', 'admin_grant_remove', 'admin_grant_set', 'admin_group_create', 'admin_group_delete', 'admin_group_list', 'admin_group_members_set', 'admin_group_update', 'admin_home_space_create', 'admin_principal_create', 'admin_principal_disable', 'admin_principal_enable', 'admin_principal_list', 'admin_principal_update', 'admin_profile_get', 'admin_purge', 'admin_settings_get', 'admin_settings_update', 'admin_space_archive', 'admin_space_create', 'admin_space_list', 'admin_space_members', 'admin_space_unarchive', 'admin_space_update', 'admin_spaces_preview', 'admin_token_issue', 'admin_token_list', 'admin_token_revoke', 'changes', 'diff', 'export', 'history', 'list', 'profile_get', 'profile_update', 'proposal_get', 'proposal_list', 'read', 'search', 'spaces', 'start_here', 'whoami'],
      },
    };
    const restHttp = async (token: string) => {
      const r = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${token}` } });
      const d = (await r.json()) as { paths: Record<string, { post?: { operationId: string } }> };
      return Object.entries(d.paths).filter(([p]) => p.startsWith('/api/v1/ops/')).map(([, v]) => v.post!.operationId).sort();
    };
    const mcpHttp = async (token: string) => {
      const r = await fetch(`${h.url}/mcp/v1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      return ((await r.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
    };
    for (const name of ['bob-helper', 'alice-assistant', 'ops-admin'] as const) {
      const token = u.tokens[name];
      const principal = authenticateToken(h.core, token, null)!.principal;
      for (const via of ['rest', 'mcp', 'mcpl'] as const) {
        const got = callerOps({ ...contextFor(h.core, principal), caller: { principal, via, ip: null } }).map((o) => o.name).sort();
        expect(got, `${name} ${via}`).toEqual(BASE_120[name][via]);
      }
      expect(await restHttp(token), `${name} rest-http`).toEqual(BASE_120[name]['rest-http']);
      expect(await mcpHttp(token), `${name} mcp-http`).toEqual(BASE_120[name]['mcp-http']);
      // Not callable either: every new op answers exactly like an unknown op, on REST and on MCP.
      for (const adapter of ['rest', 'mcp'] as const) {
        const c = makeClient(adapter, h, token);
        const unknown = await c.raw('no_such_op', {});
        for (const op of ['conversations', 'conversation_get', 'jump', 'catalog']) {
          const r = await c.raw(op, {});
          expect({ status: r.status, body: r.body }, `${name} ${adapter} ${op}`).toEqual({ status: unknown.status, body: unknown.body });
        }
      }
    }
  });
});

describe('human-caller walk as bob over REST (ops with new fields)', () => {
  for (const name of ['handoff_send', 'handoff_inbox', 'read'] as const) {
    it(`walk ${name} (new fields): each isolation.build addressed input ≡ its missing twin; each broad input free of canaries and equal to the world without the hidden content`, async () => {
      const op = getOp(name)!;
      if (op.isolation.kind !== 'inputs') throw new Error('isolation inputs expected');
      const target: IsolationTarget = {
        space: 'proj-beta',
        paths: [u.docs.beta.paths.secret, u.docs.beta.paths.plain],
        docIds: [u.docs.beta.secret.doc.id, u.docs.beta.plain.doc.id, u.docs.privateDoc, u.mail.privateRoot.id],
        proposalIds: [u.docs.gammaProposal],
        queries: [u.canary.beta.title, u.canary.beta.body],
      };
      const bob = await u.session('bob');
      const { addressed, broad } = op.isolation.build(target);
      // The frozen twin: a copy of this world now (clocks aligned); then only this world gets more hidden content —
      // a private thread linking bob's visible thread, a reply in the private thread, a proj-beta document.
      const twin = await cloneHarness(h);
      try {
        twin.clock.advance(h.clock.now() - twin.clock.now());
        const tag = `walk-${name}`;
        const extra = (await u.client('alphabot').call<Sent>('handoff_send', { to: 'alice-helper', title: `${u.mail.privateRoot.title} ${tag}`, body: u.canary.beta.body, related_to: [{ kind: 'message', id: u.mail.visibleRoot.id }] })).message;
        await u.client('alphabot').call('handoff_send', { to: 'alice-helper', title: `${u.canary.beta.title} ${tag}`, body: 'x', reply_to: u.mail.privateRoot.id });
        await u.client('alice').call('write', { space: 'proj-beta', path: `${tag}.md`, content: `# ${u.canary.beta.title} ${tag}\n\n${u.canary.beta.body}\n`, message: 'seed' });
        const bobTwin = await sessionLogin(twin, 'bob', uiPassword('bob'));
        const markers = [...hiddenMarkers(), extra.id];
        for (const a of addressed) {
          const hidden = await bob.raw(name, a.input);
          const missing = await bob.raw(name, a.missing);
          expect(missingShape(hidden), JSON.stringify(a.input)).toBe(missingShape(missing));
          for (const m of markers) expect(hidden.text.toLowerCase().includes(m.toLowerCase()), m).toBe(false);
          // Equal to the world without the added hidden content (refusals write nothing in either world).
          expect(missingShape(await bobTwin.raw(name, a.input)), `${name} twin ${JSON.stringify(a.input)}`).toBe(missingShape(hidden));
        }
        for (const b of broad) {
          const here = await allPageEnvelopes(bob, name, b as Record<string, unknown>);
          for (const e of here) {
            const text = JSON.stringify(e.body).toLowerCase();
            for (const m of markers) expect(text.includes(m.toLowerCase()), `${name} broad leaks ${m}`).toBe(false);
          }
          expect(here, `${name} broad twin ${JSON.stringify(b)}`).toEqual(await allPageEnvelopes(bobTwin, name, b as Record<string, unknown>));
        }
        // Positive control: alice sees the added private thread, so the twins really differ.
        const all = await u.client('alice').call<Inbox>('handoff_inbox', { box: 'all', include_done: true, space: 'handoff' });
        expect(all.messages.map((m) => m.id)).toContain(extra.id);
      } finally {
        await twin.close();
      }
    });
  }
});
