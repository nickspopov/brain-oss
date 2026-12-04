// Read marks (spec §9.2 `read`, §10.8, T5 cases owned by W3's done-check): you_read_rev / new_since_you_read for
// people only, a mark written only by a complete live head read of a non-message document from a UI session, outside
// spaces where the reader is message-only; retrieval applies the same exclusions and the 180-day horizon.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getReadMark, setReadMark } from '../../src/store/readmarks.js';
import { makeClient } from '../helpers/clients/index.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { buildUiWorld, type SessionClient, type UiWorld } from '../helpers/uiworld.js';

const DAY = 24 * 60 * 60 * 1000;

let h: Harness;
let u: UiWorld;
let bob: SessionClient;
let alice: SessionClient;

beforeAll(async () => {
  h = await startHarness();
  u = await buildUiWorld(h);
  bob = await u.session('bob');
  alice = await u.session('alice');
}, 180_000);
afterAll(async () => {
  await h?.close();
});

interface ReadOut {
  revision: { rev: number };
  doc: { rev: number };
  you_read_rev?: number;
  new_since_you_read?: number;
}

const markOf = (who: 'bob' | 'alice' | 'dora' | 'bob-helper', docId: string) => getReadMark(h.core.db, u.principals[who].id, docId, h.clock.now())?.rev;
const marksOf = (who: string) => (h.core.db.prepare('SELECT count(*) AS n FROM read_marks WHERE principal_id = ?').get(u.principals[who as 'bob'].id) as { n: number }).n;

/** A fresh proj-alpha document under team/ (bob administers it), written by alphabot. */
async function freshDoc(name: string, content = `# ${name}\n\nfirst\n`): Promise<string> {
  const r = await u.client('alphabot').call<{ doc: { id: string } }>('write', { space: 'proj-alpha', path: `team/${name}.md`, content, message: 'seed' });
  return r.doc.id;
}
const edit = async (id: string, rev: number, text: string) =>
  u.client('alphabot').call('write', { space: 'proj-alpha', path: (await u.client('alphabot').call<{ doc: { path: string } }>('read', { id, format: 'meta' })).doc.path, content: text, expected_rev: rev, message: 'edit' });

describe('read marks', () => {
  it('a complete session read writes a mark; the next read returns it with the count of revisions since', async () => {
    const id = await freshDoc('marked');
    const first = await bob.call<ReadOut>('read', { id });
    expect(first.you_read_rev).toBeUndefined();
    expect(first.new_since_you_read).toBeUndefined();
    expect(markOf('bob', id)).toBe(1);
    const second = await bob.call<ReadOut>('read', { id });
    expect(second).toMatchObject({ you_read_rev: 1, new_since_you_read: 0 });
    await edit(id, 1, '# marked\n\nsecond\n');
    await edit(id, 2, '# marked\n\nthird\n');
    // Captured before this call advances the mark.
    const third = await bob.call<ReadOut>('read', { id });
    expect(third).toMatchObject({ you_read_rev: 1, new_since_you_read: 2 });
    expect(markOf('bob', id)).toBe(3);
    expect(await bob.call<ReadOut>('read', { id })).toMatchObject({ you_read_rev: 3, new_since_you_read: 0 });
  });

  it('no mark from format meta/outline, section, offset > 0, truncated, a historical rev, a denied read', async () => {
    const id = await freshDoc('partial', '# partial\n\n## One\n\ntext one\n\n## Two\n\ntext two\n');
    await edit(id, 1, '# partial\n\n## One\n\ntext one changed\n\n## Two\n\ntext two\n');
    for (const input of [{ format: 'meta' }, { format: 'outline' }, { section: 'One' }, { offset: 3 }, { max_bytes: 5 }, { rev: 1 }]) {
      const r = await bob.raw('read', { id, ...input });
      expect(r.status, JSON.stringify(input)).toBe(200);
      expect(markOf('bob', id), JSON.stringify(input)).toBeUndefined();
    }
    // Denied: team/hidden.md (doc-level none for bob), and private/.
    for (const hidden of [u.docs.teamHidden, u.docs.privateDoc]) {
      const r = await bob.raw('read', { id: hidden });
      expect(r.status).toBe(404);
      expect(r.text).not.toContain('you_read_rev');
      expect(markOf('bob', hidden)).toBeUndefined();
    }
  });

  it('a binary document is never marked', async () => {
    const r = await u.client('alphabot').call<{ doc: { id: string } }>('write', { space: 'proj-alpha', path: 'team/pixel.bin', content_base64: Buffer.from([0, 1, 2, 3, 255]).toString('base64'), message: 'seed' });
    const read = await bob.call<{ encoding: string; truncated: boolean }>('read', { id: r.doc.id });
    expect(read).toMatchObject({ encoding: 'base64', truncated: false });
    expect(markOf('bob', r.doc.id)).toBeUndefined();
  });

  it('a token read (bob’s own token) returns bob’s mark but writes none; agents get no fields and no marks', async () => {
    const id = await freshDoc('token-read');
    await bob.call('read', { id });
    await edit(id, 1, '# token-read\n\nsecond\n');
    const token = await u.client('bob').call<ReadOut>('read', { id });
    expect(token).toMatchObject({ you_read_rev: 1, new_since_you_read: 1 });
    expect(markOf('bob', id)).toBe(1);
    for (const agent of ['bob-helper', 'alphabot'] as const) {
      for (const adapter of ['rest', 'mcp'] as const) {
        const r = await makeClient(adapter, h, u.tokens[agent]).raw('read', { id });
        expect(r.status, agent).toBe(200);
        expect(r.text, agent).not.toContain('you_read_rev');
        expect(r.text, agent).not.toContain('new_since_you_read');
      }
    }
    expect(marksOf('bob-helper')).toBe(0);
    expect(marksOf('alphabot')).toBe(0);
  });

  it('alice and bob: different marks of one document; recording for alice never moves bob’s', async () => {
    const id = await freshDoc('two-readers');
    await bob.call('read', { id });
    await edit(id, 1, '# two-readers\n\nsecond\n');
    await alice.call('read', { id });
    expect(markOf('bob', id)).toBe(1);
    expect(markOf('alice', id)).toBe(2);
    expect(await alice.call<ReadOut>('read', { id })).toMatchObject({ you_read_rev: 2, new_since_you_read: 0 });
    expect(await bob.call<ReadOut>('read', { id })).toMatchObject({ you_read_rev: 1, new_since_you_read: 1 });
  });

  it('a complete session read of a message writes none: by its recipient, by its sender, and by dora in handoff', async () => {
    const m = u.mail.visibleRoot; // bob → alphabot, bob is the sender
    const carol = u.mail.carolToBob; // bob is the recipient
    for (const id of [m.id, carol.id]) {
      const r = await bob.raw('read', { id });
      expect(r.status).toBe(200);
      expect(r.text).not.toContain('you_read_rev');
      expect(markOf('bob', id)).toBeUndefined();
    }
    const dora = await u.session('dora');
    for (const id of [u.mail.doraSent[0]!.id, u.mail.doraReceived[DORA_LAST]!.id, u.mail.studioToDora.id]) {
      const r = await dora.raw('read', { id });
      expect(r.status).toBe(200);
      expect(markOf('dora', id)).toBeUndefined();
    }
  });

  it('a mark inserted directly for a message document, or older than 180 days, is never returned', async () => {
    const msg = u.mail.visibleRoot.id;
    setReadMark(h.core.db, u.principals.bob.id, msg, 1, h.clock.now());
    expect((await bob.raw('read', { id: msg })).text).not.toContain('you_read_rev');
    const id = await freshDoc('old-mark');
    setReadMark(h.core.db, u.principals.bob.id, id, 1, h.clock.now() - 181 * DAY);
    const r = await u.client('bob').call<ReadOut>('read', { id });
    expect(r.you_read_rev).toBeUndefined();
    expect(r.new_since_you_read).toBeUndefined();
  });

  it('a mark in a space that became message-only for the reader is treated as absent and not advanced', async () => {
    // dora writes studio; she reads a plain studio document (a mark), then her grant there becomes Guest.
    const w = await u.client('alice').call<{ doc: { id: string } }>('write', { space: 'studio', path: '_notes/plan.md', content: '# Studio plan\n', message: 'seed' });
    const dora = await u.session('dora');
    await dora.call('read', { id: w.doc.id });
    expect(markOf('dora', w.doc.id)).toBe(1);
    expect(await dora.call<ReadOut>('read', { id: w.doc.id })).toMatchObject({ you_read_rev: 1 });
    u.grant('studio', 'dora', 'guest');
    const after = await dora.raw('read', { id: w.doc.id });
    // As a Guest she may no longer read that document at all; either way no counters.
    expect(after.text).not.toContain('you_read_rev');
    u.grant('studio', 'dora', 'write');
  });

  it('dora downgraded to Guest still reads her own envelope-less folder document (200): no mark fields, the stored mark and time unchanged', async () => {
    // An own-folder plain document in studio (dora/…, with no message envelope), marked while
    // dora is a writer there; then an edit (rev 2), the clock moves, and her grant becomes Guest.
    const dora = await u.session('dora');
    const w = await dora.call<{ doc: { id: string; path: string } }>('write', { space: 'studio', path: 'dora/own-notes.md', content: '# Own notes\n\none\n', message: 'seed' });
    // A write under a recipient folder of an inbox space stores an envelope; remove it (as for handoff/dora/report.md
    // in conversations.test.ts: a document from before dora was a recipient).
    h.core.db.prepare('DELETE FROM handoff_messages WHERE doc_id = ?').run(w.doc.id);
    expect(h.core.db.prepare('SELECT count(*) AS n FROM handoff_messages WHERE doc_id = ?').get(w.doc.id)).toEqual({ n: 0 });
    await dora.call('read', { id: w.doc.id });
    const before = getReadMark(h.core.db, u.principals.dora.id, w.doc.id, h.clock.now());
    expect(before?.rev).toBe(1);
    await u.client('alice').call('write', { space: 'studio', path: 'dora/own-notes.md', content: '# Own notes\n\ntwo\n', expected_rev: 1, message: 'edit' });
    h.clock.advance(60_000);
    u.grant('studio', 'dora', 'guest');
    try {
      // By id (a Guest addresses documents by id; the space itself is not visible to her for space+path).
      for (const input of [{ id: w.doc.id }]) {
        const r = await dora.raw<ReadOut>('read', input);
        expect(r.status, JSON.stringify(input)).toBe(200);
        const out = (r.body as { ok: true; result: ReadOut & { content?: string } }).result;
        expect(out.content, JSON.stringify(input)).toContain('two');
        expect(out.you_read_rev).toBeUndefined();
        expect(out.new_since_you_read).toBeUndefined();
        expect(r.text).not.toMatch(/you_read_rev|new_since_you_read/);
        expect(getReadMark(h.core.db, u.principals.dora.id, w.doc.id, h.clock.now()), JSON.stringify(input)).toEqual(before);
      }
    } finally {
      u.grant('studio', 'dora', 'write');
    }
  });

  it('a deleted document read by id records nothing', async () => {
    const id = await freshDoc('deleted-read');
    await u.client('alphabot').call('delete', { id });
    const r = await bob.raw('read', { id });
    expect(r.status).toBe(200);
    expect(markOf('bob', id)).toBeUndefined();
  });

  it('the audit row of a read carries no mark payload', async () => {
    const id = await freshDoc('audited');
    await bob.call('read', { id });
    const row = h.core.db.prepare("SELECT detail FROM audit WHERE op = 'read' AND doc_id = ? ORDER BY rowid DESC LIMIT 1").get(id) as { detail: string | null } | undefined;
    expect(row).toBeDefined();
    expect(String(row!.detail ?? '')).not.toMatch(/you_read_rev|read_mark|new_since/);
  });
});

const DORA_LAST = 55;
