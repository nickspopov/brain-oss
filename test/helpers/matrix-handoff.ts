// The handoff_* / read rows of the §9.4 matrix ("additive fields": related_to, options, due_at, read marks) and the
// human-caller walk of handoff_send, handoff_inbox and read, on the W1 world (test/helpers/uiworld.ts), shared by
// test/server/handoff-v2.test.ts (W3, where they were written) and test/server/ui-v2-isolation.test.ts (W1's matrix):
// both files run these very checks, each on its own world built by `setup()`.
import { expect } from 'vitest';
import { getOp } from '../../src/ops/registry.js';
import { linksFrom } from '../../src/store/itemlinks.js';
import type { IsolationTarget } from '../../src/ops/define.js';
import type { RawResponse } from './clients/index.js';
import { RANDOM_ID } from './fixtures.js';
import { startHarness, type Harness } from './harness.js';
import { allPageEnvelopes, cloneHarness } from './twin.js';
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
  /** Everything a send can write: messages, M1 mail rows, saved replays. */
  const stored = () => ({
    messages: rows('SELECT count(*) AS n FROM handoff_messages'),
    meta: rows('SELECT count(*) AS n FROM message_meta'),
    links: rows('SELECT count(*) AS n FROM item_links'),
    idem: rows('SELECT count(*) AS n FROM idempotency'),
  });
  const errorOf = (r: RawResponse): { code?: string; details?: unknown; message?: string } => (r.body.ok ? {} : r.body.error);
  const due = (ms: number) => h.clock.now() + ms;

  /** Each runs where its namesake stood in handoff-v2.test.ts, in this order. */
  const cells = {
    'additive fields × proj-beta: request_id + related_to → invalid_input before any lookup, whatever is stored': async () => {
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
    },
    'additive fields × proj-beta: related_to a proj-beta doc on send ≡ related_to RANDOM_ID (invalid_input, nothing stored)': async () => {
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
      // alice (superadmin, not message-only there) sees the link.
      const a = await u.client('alice').call<ReadOut>('read', { id: studio });
      expect(a.handoff!.related).toEqual([{ kind: 'message', id: u.mail.studioLinkTarget.id, title: u.mail.studioLinkTarget.title }]);
    },
    'dora: the envelope-less handoff/dora/report.md (readable by id) is never a link for her, and her own send linking it ≡ RANDOM_ID': async () => {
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
    },
  } satisfies Record<string, () => Promise<void>>;

  /** The human-caller walk of one op with new fields (frozen twin world, then more hidden content here only). */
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
    errorOf,
    due,
  };
}
