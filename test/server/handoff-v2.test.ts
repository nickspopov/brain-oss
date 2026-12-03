// handoff_send 1.21 fields (options, due_at, related_to) and their echo on handoff_inbox and read.handoff (spec §9.2,
// §9.0.2e, §9.0.2g), W3. The world is test/helpers/uiworld.ts (§9.4). Matrix cells of the "additive fields" row that
// these tests satisfy carry the exact it.todo names of test/server/ui-v2-isolation.test.ts (listed in W3-NOTES.md).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextFor } from '../../src/core/guard.js';
import { callerOps } from '../../src/ops/orient.js';
import { getOp, listOps, outputJsonSchema } from '../../src/ops/registry.js';
import { getMessageMeta } from '../../src/store/messagemeta.js';
import { linksFrom } from '../../src/store/itemlinks.js';
import type { IsolationTarget } from '../../src/ops/define.js';
import { makeClient, type RawResponse } from '../helpers/clients/index.js';
import { RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { buildUiWorld, missingShape, type UiWorld, type WMsg } from '../helpers/uiworld.js';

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
      for (const a of addressed) {
        const hidden = await bob.raw(name, a.input);
        const missing = await bob.raw(name, a.missing);
        expect(missingShape(hidden), JSON.stringify(a.input)).toBe(missingShape(missing));
        for (const m of hiddenMarkers()) expect(hidden.text.toLowerCase().includes(m.toLowerCase()), m).toBe(false);
      }
      for (const b of broad) {
        const r = await bob.raw(name, b);
        for (const m of hiddenMarkers()) expect(r.text.toLowerCase().includes(m.toLowerCase()), `${name} broad leaks ${m}`).toBe(false);
      }
    });
  }
});
