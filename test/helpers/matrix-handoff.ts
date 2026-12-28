// The handoff_* / read rows of the §9.4 matrix ("additive fields": related_to, options, due_at, read marks) and the
// human-caller walk of handoff_send, handoff_inbox and read, on the W1 world (test/helpers/uiworld.ts), shared by
// test/server/handoff-v2.test.ts (W3, where they were written) and test/server/ui-v2-isolation.test.ts (W1's matrix):
// both files run these very checks, each on its own world built by `setup()`.
import { expect, vi } from 'vitest';
import { getOp } from '../../src/ops/registry.js';
import { linksFrom } from '../../src/store/itemlinks.js';
import type { IsolationTarget } from '../../src/ops/define.js';
import type { RawResponse } from './clients/index.js';
import { RANDOM_ID } from './fixtures.js';
import { startHarness, type Harness } from './harness.js';
import { allPageEnvelopes, cloneHarness, envelopeOf } from './twin.js';
import { buildUiWorld, missingShape, sessionLogin, uiPassword, type UiWorld, type WMsg } from './uiworld.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;



export interface Sent {
  message: WMsg & Record<string, unknown>;
  doc: { id: string };
}
export interface InboxMsg {
  id: string;
  options?: string[];
  due_at?: string;
  related?: { kind: string; id: string; title: string }[];
}
export interface Inbox {
  messages: InboxMsg[];
}
export interface ReadOut {
  handoff?: { id: string; options?: string[]; due_at?: string; related?: { kind: string; id: string; title: string }[] };
}

/** The world of handoff-v2 (the §9.4 world; bob may receive in studio) with its matrix cells and walks. */
export function handoffMatrix() {
  let h: Harness;
  let u: UiWorld;

  async function setup(): Promise<void> {
    h = await startHarness();
    u = await buildUiWorld(h);
    // Test-local grant: bob becomes a recipient in studio, so dora (write there) has someone to send to.
    u.grant('studio', 'bob', 'write');
  }
  async function teardown(): Promise<void> {
    await h?.close();
  }

  /**
   * Strings that must never reach bob. The id of a denied thread root stays out of this list: it is the `thread_id`
   * (and `reply_to`) of its visible reply, public since 1.20 through handoff_inbox and read.handoff.
   */
  const hiddenMarkers = (): string[] => u.hiddenForBob().filter((m) => m !== u.mail.deniedRoot.id);
  const rows = (sql: string, ...p: unknown[]): number => (h.core.db.prepare(sql).get(...p) as { n: number }).n;
  /**
   * Everything a send can write — its document and revision, the message envelope, M1 mail rows, saved replays —
   * in the given database (the audit row of the call itself is intended and left out).
   */
  const storedIn = (db: Harness['core']['db']) => {
    const n = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
    return {
      documents: n('SELECT count(*) AS n FROM documents'),
      revisions: n('SELECT count(*) AS n FROM revisions'),
      blobs: n('SELECT count(*) AS n FROM blobs'),
      proposals: n('SELECT count(*) AS n FROM proposals'),
      messages: n('SELECT count(*) AS n FROM handoff_messages'),
      meta: n('SELECT count(*) AS n FROM message_meta'),
      links: n('SELECT count(*) AS n FROM item_links'),
      idem: n('SELECT count(*) AS n FROM idempotency'),
    };
  };
  const stored = () => storedIn(h.core.db);
  const errorOf = (r: RawResponse): { code?: string; details?: unknown; message?: string } => (r.body.ok ? {} : r.body.error);
  /** The refusal itself: HTTP 400, `invalid_input`, and an issue on exactly `path` with `message`. */
  const expectInvalid = (r: RawResponse, path: string, message: string, where: string): void => {
    expect(r.status, where).toBe(400);
    expect(errorOf(r).code, where).toBe('invalid_input');
    expect((errorOf(r).details as { issues?: { path: string; message: string }[] } | undefined)?.issues, where).toEqual([{ path, message }]);
  };
  /**
   * Observes the idempotency lookup (the one statement `getIdempotency` runs, from the connection's statement cache):
   * the request ids it was asked for while `fn` ran.
   */
  const observeReplayLookups = async (fn: (seen: string[]) => Promise<void>): Promise<void> => {
    const stmt = h.core.db.prepare('SELECT * FROM idempotency WHERE principal_id = ? AND request_id = ?') as unknown as { get: (...a: unknown[]) => unknown };
    const seen: string[] = [];
    const get = stmt.get;
    stmt.get = function (this: unknown, ...a: unknown[]) {
      seen.push(String(a[1]));
      return get.apply(this, a);
    };
    try {
      await fn(seen);
    } finally {
      delete (stmt as { get?: unknown }).get;
      if (stmt.get !== get) stmt.get = get;
    }
  };
  const due = (ms: number) => h.clock.now() + ms;

  /** Each runs where its namesake stood in handoff-v2.test.ts, in this order. */
  const cells = {
    'additive fields × proj-beta: request_id + related_to → invalid_input before any lookup, whatever is stored': async () => {
      const bob = u.client('bob');
      // A legacy send saved under the key first: the refusal still comes from the request alone, before the lookup.
      const key = 'w3-saved-key-000001';
      const legacy = { to: 'alphabot', title: 'Saved legacy', body: 'x' };
      const saved = await bob.call<Sent>('handoff_send', { ...legacy, request_id: key });
      const answers: string[] = [];
      const before = stored();
      await observeReplayLookups(async (seen) => {
        // Positive control: the observer sees the lookup, and the legacy key replays (same message, nothing new stored).
        const replay = await bob.call<Sent>('handoff_send', { ...legacy, request_id: key });
        expect(replay.message.id).toBe(saved.message.id);
        expect(seen).toEqual([key]);
        expect(stored()).toEqual(before);
        seen.length = 0;
        const extras: Record<string, unknown>[] = [
          { related_to: [{ kind: 'doc', id: u.docs.beta.secret.doc.id }] },
          { related_to: [{ kind: 'doc', id: RANDOM_ID }] },
          { related_to: [{ kind: 'doc', id: u.docs.alphaReadme }] },
          { related_to: [] },
          { options: ['Yes'] },
          { due_at: due(DAY) },
        ];
        for (const extra of extras) {
          for (const rid of [key, 'w3-fresh-key-000001']) {
            const r = await bob.raw('handoff_send', { ...legacy, request_id: rid, ...extra });
            expectInvalid(r, 'request_id', 'request_id cannot be combined with options, due_at or related_to', `${rid} ${JSON.stringify(extra)}`);
            answers.push(missingShape(r));
          }
        }
        // No lookup of the saved key (nor of the fresh one) happened for any refused request.
        expect(seen).toEqual([]);
      });
      expect(new Set(answers).size).toBe(1);
      expect(answers[0]).toContain('request_id cannot be combined');
      expect(rows('SELECT count(*) AS n FROM idempotency WHERE request_id = ?', 'w3-fresh-key-000001')).toBe(0);
      // Nothing stored: no document, revision, envelope, mail row or replay.
      expect(stored()).toEqual(before);
    },
    'additive fields × proj-beta: related_to a proj-beta doc on send ≡ related_to RANDOM_ID (invalid_input, nothing stored)': async () => {
      const bob = u.client('bob');
      const send = (kind: string, id: string) => bob.raw('handoff_send', { to: 'alphabot', title: 'Linked', body: 'x', related_to: [{ kind, id }] });
      const before = stored();
      const missingRaw = await send('doc', RANDOM_ID);
      expectInvalid(missingRaw, 'related_to', 'related item not found', 'related_to RANDOM_ID');
      const missing = missingShape(missingRaw);
      expect(missing).toContain('related item not found');
      expect(stored()).toEqual(before);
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
    },
    'additive fields × thread between two others: related_to a message of that thread from bob ≡ random': async () => {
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
    },
    'additive fields × ext-carol / erin: read by carol or erin records no mark; options/due_at/related_to → invalid_input': async () => {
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
    },
    'additive fields × proj-beta: for the reader, related items it cannot read are dropped with no remnant': async () => {
      // bob can read all three targets; mailbot (a Guest when it was sent, then only handoff/mailbot/) can read none of them.
      const sent = await u.asGuest('mailbot', () => u.client('bob').call<Sent>('handoff_send', {
        to: 'mailbot',
        title: 'Links mailbot cannot read',
        body: 'x',
        related_to: [
          { kind: 'doc', id: u.docs.alphaReadme },
          { kind: 'message', id: u.mail.visibleRoot.id },
          { kind: 'doc', id: u.docs.teamPlan },
        ],
      }));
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
    },
    'additive fields × dora: her complete read of her own handoff message records no mark; her studio message related_to a handoff message has no related entry': async () => {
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
      // A refusal or an empty list would pass the canary checks above: both calls succeed, and the studio message itself
      // is there — the very message — with no `related` key at all (the projection, not just the text).
      expect((read.body as { ok: true; result: ReadOut }).result.handoff).toMatchObject({ id: studio });
      expect(Object.hasOwn((read.body as { ok: true; result: ReadOut }).result.handoff!, 'related')).toBe(false);
      expect(inbox.status).toBe(200);
      const studioRow = (inbox.body as { ok: true; result: Inbox }).result.messages.find((x) => x.id === studio);
      expect(studioRow, 'studio message in dora’s studio inbox').toBeDefined();
      expect(Object.hasOwn(studioRow!, 'related')).toBe(false);
      // alice (superadmin, not message-only there) sees the link.
      const a = await u.client('alice').call<ReadOut>('read', { id: studio });
      expect(a.handoff!.related).toEqual([{ kind: 'message', id: u.mail.studioLinkTarget.id, title: u.mail.studioLinkTarget.title }]);
    },
    'dora: the envelope-less handoff/dora/report.md (readable by id) is never a link for her, and her own send linking it ≡ RANDOM_ID': async () => {
      // Fixture: an ordinary document moved into her folder (a new one cannot be created there).
      const w = await u.client('alice').call<{ doc: { id: string } }>('write', { space: 'handoff', path: 'drafts/report.md', content: '# Dora report\n\nNo envelope.\n', message: 'seed' });
      await u.client('alice').call('move', { id: w.doc.id, to_path: 'dora/report.md', message: 'for dora' });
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
      // The same message in dora's studio inbox (a successful call, the row found by id): just the readable Soup doc.
      expect(inbox.status).toBe(200);
      const row = (inbox.body as { ok: true; result: Inbox }).result.messages.find((x) => x.id === sent.message.id);
      expect(row, 'report-and-soup message in dora’s studio inbox').toBeDefined();
      expect(row!.related).toEqual([{ kind: 'doc', id: r1.doc.id, title: 'Soup' }]);
      // Her own send from studio linking it ≡ a random id.
      const mine = (id: string) => u.client('dora').raw('handoff_send', { to: 'bob', title: 'Mine', body: 'x', space: 'studio', related_to: [{ kind: 'doc', id }] });
      const before = stored();
      const random = missingShape(await mine(RANDOM_ID));
      expect(random).toContain('related item not found');
      expect(missingShape(await mine(report))).toBe(random);
      expect(stored()).toEqual(before);
    },
  } satisfies Record<string, () => Promise<void>>;

  /**
   * The human-caller walk of one op with new fields (frozen twin world, then more hidden content here only). Besides
   * the op's own `isolation.build` inputs (for handoff_send only `reply_to`/`space`, for read only hidden refs), the
   * walk covers the new fields themselves (§10.5 W1): field-bearing sends (`options`, `due_at`, `related_to` with a
   * hidden target ≡ a random one, and successful ones with visible targets), and successful, seeded reads of a marked
   * visible document and of visible mail whose stored links gain a hidden target in this world only — each equal to
   * the twin, with the visible fields asserted as controls.
   */
  const walk = (name: 'handoff_send' | 'handoff_inbox' | 'read') => async (): Promise<void> => {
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
    const tag = `walk-${name}`;
    // Common to both worlds (seeded before the copy): mail to bob carrying every new field, linking a readable
    // document and bob's visible thread; and bob's read mark on that document (a complete session read).
    const fieldMail = (
      await u.client('alphabot').call<Sent>('handoff_send', {
        to: 'bob',
        title: `Fields for bob ${tag}`,
        body: 'Fields.',
        options: ['Yes', 'No'],
        due_at: due(DAY),
        related_to: [
          { kind: 'doc', id: u.docs.alphaReadme },
          { kind: 'message', id: u.mail.visibleRoot.id },
        ],
      })
    ).message;
    await bob.call('read', { id: u.docs.alphaReadme });
    expect((await bob.call<{ you_read_rev?: number }>('read', { id: u.docs.alphaReadme })).you_read_rev).toBe(1);
    // The frozen twin: a copy of this world now (clocks aligned, Date held still); then only this world gets more
    // hidden content — a private thread linking bob's visible thread, a reply in the private thread, a proj-beta
    // document, and hidden targets among the stored links of bob's field mail (as a send by a then-reader leaves them).
    const twin = await cloneHarness(h);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      twin.clock.advance(h.clock.now() - twin.clock.now());
      const extra = (await u.client('alphabot').call<Sent>('handoff_send', { to: 'alice-helper', title: `${u.mail.privateRoot.title} ${tag}`, body: u.canary.beta.body, related_to: [{ kind: 'message', id: u.mail.visibleRoot.id }] })).message;
      await u.client('alphabot').call('handoff_send', { to: 'alice-helper', title: `${u.canary.beta.title} ${tag}`, body: 'x', reply_to: u.mail.privateRoot.id });
      await u.client('alice').call('write', { space: 'proj-beta', path: `${tag}.md`, content: `# ${u.canary.beta.title} ${tag}\n\n${u.canary.beta.body}\n`, message: 'seed' });
      const link = h.core.db.prepare('INSERT INTO item_links (src_doc_id, kind, target_id, ord) VALUES (?, ?, ?, ?)');
      link.run(fieldMail.id, 'doc', u.docs.beta.secret.doc.id, 0);
      link.run(fieldMail.id, 'message', u.mail.privateRoot.id, 2);
      link.run(fieldMail.id, 'doc', u.docs.privateDoc, 3);
      // The stored delta is real: three more links here than in the twin.
      const linkCount = (db: Harness['core']['db']) => (db.prepare('SELECT count(*) AS n FROM item_links WHERE src_doc_id = ?').get(fieldMail.id) as { n: number }).n;
      expect([linkCount(h.core.db), linkCount(twin.core.db)]).toEqual([5, 2]);
      const bobTwin = await sessionLogin(twin, 'bob', uiPassword('bob'));
      const markers = [...hiddenMarkers(), extra.id];
      const noMarkers = (text: string, where: string) => {
        const lower = text.toLowerCase();
        for (const m of markers) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 16)}`).toBe(false);
      };
      for (const a of addressed) {
        const hidden = await bob.raw(name, a.input);
        const missing = await bob.raw(name, a.missing);
        expect(missingShape(hidden), JSON.stringify(a.input)).toBe(missingShape(missing));
        noMarkers(hidden.text, `${name} addressed`);
        // Equal to the world without the added hidden content (refusals write nothing in either world).
        expect(missingShape(await bobTwin.raw(name, a.input)), `${name} twin ${JSON.stringify(a.input)}`).toBe(missingShape(hidden));
      }
      for (const b of broad) {
        const here = await allPageEnvelopes(bob, name, b as Record<string, unknown>);
        for (const e of here) noMarkers(JSON.stringify(e.body), `${name} broad`);
        expect(here, `${name} broad twin ${JSON.stringify(b)}`).toEqual(await allPageEnvelopes(bobTwin, name, b as Record<string, unknown>));
      }
      let fieldCases = 0;
      if (name === 'handoff_send') {
        // Field-bearing sends addressing hidden targets ≡ the same send with a random id, in both worlds, nothing stored.
        const base = { to: 'alphabot', title: 'isolation', body: 'x' };
        const fields = { options: ['Yes', 'No'], due_at: due(DAY) };
        const probes: { input: Record<string, unknown>; missing: Record<string, unknown> }[] = [];
        for (const id of target.docIds) {
          for (const kind of ['doc', 'message'] as const) {
            probes.push({ input: { ...base, related_to: [{ kind, id }] }, missing: { ...base, related_to: [{ kind, id: RANDOM_ID }] } });
            probes.push({
              input: { ...base, ...fields, related_to: [{ kind: 'doc', id: u.docs.alphaReadme }, { kind, id }] },
              missing: { ...base, ...fields, related_to: [{ kind: 'doc', id: u.docs.alphaReadme }, { kind, id: RANDOM_ID }] },
            });
          }
          probes.push({ input: { ...base, ...fields, reply_to: id }, missing: { ...base, ...fields, reply_to: RANDOM_ID } });
        }
        probes.push({ input: { ...base, ...fields, space: target.space }, missing: { ...base, ...fields, space: 'no-such-space' } });
        probes.push({ input: { ...base, options: ['Yes'], space: target.space, related_to: [{ kind: 'doc', id: u.docs.alphaReadme }] }, missing: { ...base, options: ['Yes'], space: 'no-such-space', related_to: [{ kind: 'doc', id: u.docs.alphaReadme }] } });
        const before = [stored(), storedIn(twin.core.db)];
        for (const p of probes) {
          const hidden = await bob.raw(name, p.input);
          expect(hidden.status, JSON.stringify(p.input)).toBeGreaterThanOrEqual(400);
          expect(missingShape(hidden), JSON.stringify(p.input)).toBe(missingShape(await bob.raw(name, p.missing)));
          noMarkers(hidden.text, `${name} field probe`);
          expect(missingShape(await bobTwin.raw(name, p.input)), `${name} field probe twin ${JSON.stringify(p.input)}`).toBe(missingShape(hidden));
          fieldCases++;
        }
        expect([stored(), storedIn(twin.core.db)]).toEqual(before);
        // A successful field-bearing send with visible targets, in both worlds: the same answer (apart from the new
        // message's own ids), and the same fields on the stored message for bob as sender.
        const ok = { to: 'betabot', title: `Fields from bob ${tag}`, body: 'y', ...fields, related_to: [{ kind: 'doc', id: u.docs.alphaReadme }, { kind: 'message', id: u.mail.visibleRoot.id }] };
        const sentHere = await bob.raw<Sent>(name, ok);
        const sentTwin = await bobTwin.raw<Sent>(name, ok);
        expect([sentHere.status, sentTwin.status]).toEqual([200, 200]);
        const idsOf = (r: RawResponse<Sent>) => ((r.body as { ok: true; result: Sent }).result.message as { id: string; thread_id: string }).id;
        // The random end of the new message's path differs like its id; everything before it must be equal.
        const pathOf = (r: RawResponse<Sent>) => (r.body as { ok: true; result: { message: { path: string } } }).result.message.path;
        const masked = (r: RawResponse<Sent>) =>
          JSON.stringify(envelopeOf(r)).split(idsOf(r)).join('<new id>').split(pathOf(r)).join(pathOf(r).replace(/-[0-9a-f]{8}\.md$/, '-<random>.md'));
        expect(masked(sentHere)).toBe(masked(sentTwin));
        const readSent = async (c: typeof bob, r: RawResponse<Sent>) => (await c.call<ReadOut>('read', { id: idsOf(r) })).handoff!;
        const mine = await readSent(bob, sentHere);
        expect(mine).toMatchObject({ options: ['Yes', 'No'], due_at: new Date(fields.due_at).toISOString() });
        expect(mine.related!.map((x) => x.id)).toEqual([u.docs.alphaReadme, u.mail.visibleRoot.id]);
        expect(JSON.stringify(mine).split(idsOf(sentHere)).join('<new id>')).toBe(JSON.stringify(await readSent(bobTwin, sentTwin)).split(idsOf(sentTwin)).join('<new id>'));
        fieldCases++;
      }
      if (name === 'read' || name === 'handoff_inbox') {
        // Successful, seeded reads in both worlds: bob's field mail (its stored links now include hidden targets here
        // only) and the visible document he has a read mark on — complete session reads and an offset page.
        const readsOf = name === 'read' ? [{ id: fieldMail.id }, { id: fieldMail.id, format: 'meta' }, { id: u.docs.alphaReadme }, { id: u.docs.alphaReadme, offset: 3 }, { id: u.docs.alphaReadme, format: 'meta' }] : [{}, { box: 'all' }];
        for (const input of readsOf) {
          const here = await allPageEnvelopes(bob, name, input);
          expect(here[0]!.status, JSON.stringify(input)).toBe(200);
          for (const e of here) noMarkers(JSON.stringify(e.body), `${name} seeded ${JSON.stringify(input)}`);
          expect(here, `${name} seeded twin ${JSON.stringify(input)}`).toEqual(await allPageEnvelopes(bobTwin, name, input));
          const result = (here[0]!.body as { result: Record<string, unknown> }).result;
          // Controls: the visible fields are there.
          const mail = name === 'read' ? (result.handoff as InboxMsg | undefined) : (result.messages as InboxMsg[]).find((m) => m.id === fieldMail.id);
          const { id, format, offset } = input as { id?: string; format?: string; offset?: number };
          if (name === 'handoff_inbox' || (id === fieldMail.id && format === undefined)) {
            expect(mail, `field mail ${JSON.stringify(input)}`).toMatchObject({ id: fieldMail.id, options: ['Yes', 'No'] });
            expect(mail!.due_at).toBeDefined();
            expect(mail!.related).toEqual([
              { kind: 'doc', id: u.docs.alphaReadme, title: 'Alpha readme' },
              { kind: 'message', id: u.mail.visibleRoot.id, title: u.mail.visibleRoot.title },
            ]);
          } else if (id === u.docs.alphaReadme && format === undefined && offset === undefined) {
            expect(result, 'marked document').toMatchObject({ you_read_rev: 1, new_since_you_read: 0 });
          }
          fieldCases++;
        }
      }
      if (name !== 'handoff_inbox') expect(fieldCases, `${name} field cases`).toBeGreaterThan(4);
      // Positive control: alice sees the added private thread, so the twins really differ.
      const all = await u.client('alice').call<Inbox>('handoff_inbox', { box: 'all', include_done: true, space: 'handoff' });
      expect(all.messages.map((m) => m.id)).toContain(extra.id);
    } finally {
      vi.useRealTimers();
      await twin.close();
    }
  };

  return {
    get env() {
      return { h, u };
    },
    setup,
    teardown,
    cells,
    walk,
    hiddenMarkers,
    rows,
    stored,
    storedIn,
    errorOf,
    due,
  };
}
