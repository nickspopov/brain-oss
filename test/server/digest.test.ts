// digest and history.summary (contract 1.22; spec §6.5, §6.6, §9.2 `history`, §9.3.4; §10.5 W4). The world is the
// §9.4 world (test/helpers/uiworld.ts). Covered here: §6.5 grouping (count, thread sentence) and routine on real rows;
// routine, counts and per_actor computed after filtering (a hidden revision in the same folder, a hidden creation
// series, a hidden agent move); mail events without kind/trust/resolver, never routine, dated by id_at, none from
// message-only spaces; no from_path for a hidden old path; Event.id from the visible key only; nested caps and the
// in-day order; the page byte budget; the mailbot twin; the digest cells of the §9.4 matrix (W1's `it.todo` names are
// listed in final/W4-NOTES.md); history.summary against a fold over the newest 10,000 revisions of `history`.
// The last test archives old-space.
import { Client as SdkClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bumpAcl } from '../../src/core/access/snapshot.js';
import { compareEvents, dayFormatter, digest, eventId, idAt, type DigestEvent, type DigestOut } from '../../src/core/digest.js';
import { contextForRow } from '../../src/core/guard.js';
import { createPrincipal } from '../../src/core/principals.js';
import { getOp } from '../../src/ops/registry.js';
import type { PrincipalRow } from '../../src/store/types.js';
import type { WriteResult } from '../helpers/api.js';
import type { Client, RawResponse } from '../helpers/clients/index.js';
import { RANDOM_ID } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';
import { buildUiWorld, missingShape, type UiName, type UiWorld, type WMsg } from '../helpers/uiworld.js';

const TZ = 'Europe/Berlin';
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

type Ev = DigestEvent & { date: string };

let h: Harness;
let u: UiWorld;

beforeAll(async () => {
  h = await startHarness();
  u = await buildUiWorld(h);
}, 180_000);
afterAll(async () => {
  await h?.close();
});

const dg = (who: UiName, input: Record<string, unknown> = {}): Promise<DigestOut> => u.client(who).call<DigestOut>('digest', { tz: TZ, ...input });
const rawDg = (who: UiName, input: Record<string, unknown> = {}): Promise<RawResponse> => u.client(who).raw('digest', { tz: TZ, ...input });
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
const masked = (o: unknown): string => JSON.stringify(o, (k, v: unknown) => (k === 'next_cursor' && typeof v === 'string' ? '<cursor>' : v));

/** Writes a document; an existing one is overwritten at its current revision (alice reads it). The title is the file name. */
async function write(who: UiName, space: string, path: string, content = `# ${path.split('/').pop()}\n\nText.\n`): Promise<string> {
  const cur = await u.client('alice').raw<{ doc: { rev: number } }>('read', { space, path, format: 'meta' });
  const expected = cur.body.ok ? { expected_rev: cur.body.result.doc.rev } : {};
  return (await u.client(who).call<WriteResult>('write', { space, path, content, message: `w ${path}`, ...expected })).doc!.id;
}
const send = async (from: UiName, to: string, title: string, extra: Record<string, unknown> = {}): Promise<WMsg> =>
  (await u.client(from).call<{ message: WMsg }>('handoff_send', { to, title, body: `${title}.`, ...extra })).message;

describe('the op', () => {
  it('digest is registered human-only and REST-only, with isolation inputs', () => {
    const op = getOp('digest')!;
    expect(op.requires).toBe('human');
    expect([...op.expose]).toEqual(['rest']);
    expect(op.isolation.kind).toBe('inputs');
  });

  it('a plain agent’s tool lists are unchanged: no digest on REST (19 tools) or MCP tools/list (18 tools)', async () => {
    const token = u.tokens['bob-helper'];
    const r = await fetch(`${h.url}/api/v1/openapi.json`, { headers: { authorization: `Bearer ${token}` } });
    const rest = Object.keys(((await r.json()) as { paths: Record<string, unknown> }).paths).filter((k) => k.startsWith('/api/v1/ops/'));
    expect(rest).toHaveLength(19);
    expect(rest).not.toContain('/api/v1/ops/digest');
    const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp/v1`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    const c = new SdkClient({ name: 'brain-test', version: '0.0.0' });
    await c.connect(transport);
    try {
      const names = (await c.listTools()).tools.map((x) => x.name);
      expect(names).toHaveLength(18);
      expect(names).not.toContain('digest');
      expect(names).toContain('history');
    } finally {
      await c.close();
    }
  });

  it('window and time zone: tz is required, an unknown zone, since ≥ until and a window over 31 days are invalid_input', async () => {
    const now = h.clock.now();
    const code = async (input: Record<string, unknown>) => {
      const r = await u.client('bob').raw('digest', input);
      return r.body.ok ? 'ok' : r.body.error.code;
    };
    expect(await code({})).toBe('invalid_input');
    expect(await code({ tz: 'Mars/Olympus_Mons' })).toBe('invalid_input');
    expect(await code({ tz: TZ, since: now, until: now })).toBe('invalid_input');
    expect(await code({ tz: TZ, since: now - 32 * DAY, until: now })).toBe('invalid_input');
    expect(await code({ tz: TZ, since: now - 31 * DAY, until: now })).toBe('ok');
    expect(await code({ tz: TZ, reads: true })).toBe('invalid_input');
    expect(await code({ tz: TZ, kinds: ['reads'] })).toBe('invalid_input');
  });
});

describe('§6.5 grouping and routine on real rows', () => {
  it('same actor + verb + object → one event with count; an agent edit of a living document is routine, a person’s is not', async () => {
    const t0 = h.clock.now();
    const id = await write('bob-helper', 'proj-alpha', 'living/backlog.md', '# Backlog\n\nv1\n');
    for (let i = 2; i <= 4; i++) await write('bob-helper', 'proj-alpha', 'living/backlog.md', `# Backlog\n\nv${i}\n`);
    await write('alice', 'proj-alpha', 'living/backlog.md', '# Backlog\n\nby alice\n');
    const evs = ofObject(flat(await dg('bob', { since: t0 - 1, space: 'proj-alpha', kinds: ['docs'] })), id);
    const by = (verb: string, actor: string) => evs.filter((e) => e.verb === verb && e.actor.name === actor);
    expect(evs).toHaveLength(3);
    expect(by('doc.created', 'bob-helper')).toEqual([expect.objectContaining({ count: 1, routine: false, actor: { name: 'bob-helper', kind: 'agent', trust: 'trusted' } })]);
    expect(by('doc.edited', 'bob-helper')).toEqual([expect.objectContaining({ count: 3, routine: true, flagged: false })]);
    expect(by('doc.edited', 'alice')).toEqual([expect.objectContaining({ count: 1, routine: false, actor: { name: 'alice', kind: 'human', trust: 'admin' } })]);
    const edited = by('doc.edited', 'bob-helper')[0]!;
    expect(edited.objects).toEqual([{ kind: 'doc', id, title: 'Backlog', space: 'proj-alpha', path: 'living/backlog.md' }]);
    expect(edited.objects_more).toBe(0);
    expect(edited.first_at).toBeLessThanOrEqual(edited.last_at);
    expect(edited.date).toBe(dayFormatter(TZ)(edited.last_at));
  });

  it('creation series (R2): routine from the third visible creation in the same folder', async () => {
    const t0 = h.clock.now();
    const ids = [];
    for (let i = 1; i <= 3; i++) ids.push(await write('bob-helper', 'proj-alpha', `runs/r${i}.md`));
    const evs = flat(await dg('bob', { since: t0 - 1, space: 'proj-alpha' }));
    expect(ids.map((id) => ofObject(evs, id).map((e) => [e.verb, e.routine]))).toEqual([[['doc.created', false]], [['doc.created', false]], [['doc.created', true]]]);
  });

  it('a hidden creation series makes nothing routine (bob), while alice, who sees it, gets the routine mark', async () => {
    const t0 = h.clock.now();
    const h1 = await write('bob-helper', 'proj-alpha', 'series/h1.md');
    const h2 = await write('bob-helper', 'proj-alpha', 'series/h2.md');
    u.grant('proj-alpha', 'bob', 'none', { docId: h1 });
    u.grant('proj-alpha', 'bob', 'none', { docId: h2 });
    const v3 = await write('bob-helper', 'proj-alpha', 'series/v3.md');
    const bob = await rawDg('bob', { since: t0 - 1, space: 'proj-alpha' });
    const evs = flat((bob.body as { ok: true; result: DigestOut }).result);
    expect(ofObject(evs, v3)).toEqual([expect.objectContaining({ verb: 'doc.created', routine: false })]);
    expect(evs.filter((e) => e.objects.some((o) => o.path?.startsWith('series/')))).toHaveLength(1);
    noLeak(bob.text, [h1, h2, 'series/h1', 'series/h2'], 'bob digest');
    const alice = flat(await dg('alice', { since: t0 - 1, space: 'proj-alpha' }));
    expect(ofObject(alice, v3)).toEqual([expect.objectContaining({ routine: true })]);
  });

  it('a hidden revision in the same folder, hidden edits and hidden-space activity change neither routine nor counts (T1)', async () => {
    const t0 = h.clock.now();
    await write('bob-helper', 'proj-alpha', 'series/v4.md');
    const window = { since: t0 - 1, until: t0 + 60 * MIN };
    const calls = [{ space: 'proj-alpha' }, {}, { author: 'bob-helper' }, { per_actor: 1, notable_only: true }, { kinds: ['docs', 'notes'] }];
    const before = await Promise.all(calls.map((c) => dg('bob', { ...window, ...c })));
    // Hidden from bob: edits of series/h1.md, a new denied document in the same folder, gammabot's work in proj-beta.
    const h1 = (await u.client('alice').call<{ items: { doc: { id: string; path: string } }[] }>('activity', { space: 'proj-alpha', limit: 200 })).items.find((i) => i.doc.path === 'series/h1.md')!.doc.id;
    await write('bob-helper', 'proj-alpha', 'series/h1.md', '# h1\n\nhidden edit 1\n');
    await write('bob-helper', 'proj-alpha', 'series/h1.md', '# h1\n\nhidden edit 2\n');
    u.grant('proj-alpha', 'bob', 'none', { docId: await write('bob-helper', 'proj-alpha', 'series/h5.md') });
    await write('gammabot', 'proj-beta', 'gamma/more.md', `# More ${u.canary.gammaWord}\n`);
    expect(h1).toBeTruthy();
    const after = await Promise.all(calls.map((c) => dg('bob', { ...window, ...c })));
    for (let i = 0; i < calls.length; i++) expect(masked(after[i]), JSON.stringify(calls[i])).toBe(masked(before[i]));
    // Positive control: alice sees the hidden edits.
    const alice = flat(await dg('alice', { ...window, space: 'proj-alpha' }));
    expect(alice.some((e) => e.verb === 'doc.edited' && e.objects[0]!.path === 'series/h1.md')).toBe(true);
  });

  it('moves: from a visible unsorted/ (R3) routine with from_path; from a hidden path no from_path, no old space, notable', async () => {
    const t0 = h.clock.now();
    u.grant('proj-alpha', 'bob', 'none', { path: 'unsorted/hidden/' });
    const soup = await write('bob-helper', 'proj-alpha', 'unsorted/soup.md');
    const left = flat(await dg('bob', { since: t0 - 1, kinds: ['notes'] }));
    expect(ofObject(left, soup)).toEqual([expect.objectContaining({ verb: 'note.left', routine: false, space: 'proj-alpha' })]);
    await u.client('bob-helper').call('move', { id: soup, to_path: 'kitchen/soup.md' });
    const stew = await write('bob-helper', 'proj-alpha', 'unsorted/hidden/stew.md');
    await u.client('bob-helper').call('move', { id: stew, to_path: 'kitchen/stew.md' });
    const r = await rawDg('bob', { since: t0 - 1, space: 'proj-alpha' });
    const evs = flat((r.body as { ok: true; result: DigestOut }).result);
    const moved = (id: string) => ofObject(evs, id).find((e) => e.verb === 'doc.moved')!;
    expect(moved(soup)).toMatchObject({ routine: true, from_path: 'unsorted/soup.md', objects: [{ path: 'kitchen/soup.md' }] });
    expect(moved(stew).routine).toBe(false);
    expect('from_path' in moved(stew)).toBe(false);
    // The creation is now dated at its current place (a doc.created, not a note in a hidden folder).
    expect(ofObject(evs, stew).map((e) => e.verb).sort()).toEqual(['doc.created', 'doc.moved']);
    noLeak(r.text, ['unsorted/hidden', 'hidden/stew'], 'bob digest');
    const alice = flat(await dg('alice', { since: t0 - 1, space: 'proj-alpha' }));
    expect(ofObject(alice, stew).find((e) => e.verb === 'doc.moved')).toMatchObject({ routine: true, from_path: 'unsorted/hidden/stew.md' });
  });

  it('deletions and restores are never routine; a restore is doc.reverted with a note', async () => {
    const t0 = h.clock.now();
    const id = await write('bob-helper', 'proj-alpha', 'living/trash-me.md');
    await write('bob-helper', 'proj-alpha', 'living/trash-me.md', '# again\n');
    await u.client('bob-helper').call('delete', { id });
    await u.client('alice').call('restore', { id });
    const evs = ofObject(flat(await dg('bob', { since: t0 - 1 })), id);
    expect(evs.find((e) => e.verb === 'doc.edited')!.routine).toBe(true);
    expect(evs.find((e) => e.verb === 'doc.deleted')).toMatchObject({ routine: false });
    expect(evs.find((e) => e.verb === 'doc.reverted')).toMatchObject({ routine: false, note: { code: 'doc.restored', args: [] } });
  });

  it('a protected path the caller can see makes an otherwise routine edit notable', async () => {
    const t0 = h.clock.now();
    const id = await write('bob-helper', 'proj-alpha', 'team/rules.md', '# Rules\n');
    await write('bob-helper', 'proj-alpha', 'team/rules.md', '# Rules\n\nv2\n');
    const edited = () => dg('bob', { since: t0 - 1 }).then((o) => ofObject(flat(o), id).find((e) => e.verb === 'doc.edited')!);
    expect((await edited()).routine).toBe(true);
    await u.client('alice').call('admin_space_update', { slug: 'proj-alpha', protected_paths: ['team/rules.md'] });
    expect((await edited()).routine).toBe(false);
    await u.client('alice').call('admin_space_update', { slug: 'proj-alpha', protected_paths: [] });
  });
});

describe('mail events', () => {
  it('one event per sender, thread and local day of id_at; no kind or trust; never routine; counts in note.args; objects ≤ 5 + objects_more', async () => {
    const t0 = h.clock.now();
    const root = await send('bob', 'alphabot', 'Digest thread');
    const r1 = await send('alphabot', 'bob', 'Re: digest thread', { reply_to: root.id });
    const r2 = await send('alphabot', 'bob', 'Re: digest thread again', { reply_to: root.id });
    const mine: WMsg[] = [root];
    for (let i = 0; i < 6; i++) mine.push(await send('bob', 'alphabot', `Digest thread follow-up ${i}`, { reply_to: r2.id }));
    const r = await rawDg('bob', { since: t0 - 1, kinds: ['mail'] });
    const evs = flat((r.body as { ok: true; result: DigestOut }).result);
    expect(evs.every((e) => e.verb === 'mail.thread' && e.routine === false && !('kind' in e.actor) && !('trust' in e.actor))).toBe(true);
    const bobEv = evs.find((e) => e.actor.name === 'bob')!;
    const ats = mine.map((m) => idAt(m.id)!);
    expect(bobEv).toMatchObject({ count: 7, objects_more: 2, space: 'handoff', first_at: Math.min(...ats), last_at: Math.max(...ats), flagged: false });
    const newestFirst = [...mine].sort((a, b) => idAt(b.id)! - idAt(a.id)! || (a.id < b.id ? -1 : 1));
    expect(bobEv.objects.map((o) => o.id)).toEqual(newestFirst.slice(0, 5).map((m) => m.id));
    expect(bobEv.objects[0]).toEqual({ kind: 'message', id: newestFirst[0]!.id, title: newestFirst[0]!.title, space: 'handoff' });
    expect(bobEv.note).toEqual({ code: 'mail.thread', args: ['7', '2', String(Math.max(...ats, idAt(r1.id)!, idAt(r2.id)!))] });
    const alphaEv = evs.find((e) => e.actor.name === 'alphabot')!;
    expect(alphaEv).toMatchObject({ count: 2, objects_more: 0, note: { code: 'mail.thread', args: ['2', '7', expect.any(String)] } });
    // Waiting for bob (unresolved, to him): marked as already above.
    expect(alphaEv.waiting_item).toBe(r2.id);
    expect(bobEv.waiting_item).toBeUndefined();
    // No resolver, no resolution: after alphabot marks bob's root done nothing about it appears.
    await u.client('alphabot').call('handoff_ack', { id: root.id, expected_rev: root.rev, status: 'done', note: 'Handled it.' });
    const after = await rawDg('bob', { since: t0 - 1, kinds: ['mail'] });
    expect(masked((after.body as { ok: true; result: DigestOut }).result)).toBe(masked((r.body as { ok: true; result: DigestOut }).result));
    noLeak(after.text, ['Handled it', 'mail.closed', 'resolved', 'resolver'], 'mail digest');
  });

  it('an external sender carries external: true from its own row (ext-carol → bob), no kind, waiting for bob', async () => {
    const evs = flat(await dg('bob', { kinds: ['mail'], author: 'ext-carol' }));
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ actor: { name: 'ext-carol', external: true }, routine: false, waiting_item: u.mail.carolToBob.id });
    expect(evs[0]!.actor).toEqual({ name: 'ext-carol', external: true });
  });

  it('message-only spaces contribute no mail: dora (Guest on handoff) sees her studio mail and nothing from handoff', async () => {
    const r = await rawDg('dora', { limit: 100 });
    const evs = await allEvents(u.client('dora'));
    expect(evs.some((e) => e.objects.some((o) => o.id === u.mail.studioToDora.id))).toBe(true);
    expect(evs.some((e) => e.space === 'handoff' || e.objects.some((o) => o.space === 'handoff'))).toBe(false);
    noLeak(r.text, [...u.mail.doraSent, ...u.mail.doraReceived].map((m) => m.id), 'dora digest');
    // Her handoff mail (> 50 sent, > 50 received) counts for nothing; the studio message from alice does.
    const t = await dg('dora', { author: 'dora' });
    expect(t.totals).toMatchObject({ sent: 0, received: 1 });
  });

  it('the observer of mail between two others (alice, handoff admin) sees it as not routine and kindless', async () => {
    const evs = await allEvents(u.client('alice'), { kinds: ['mail'] });
    const ev = ofObject(evs, u.mail.privateRoot.id)[0]!;
    expect(ev).toMatchObject({ verb: 'mail.thread', routine: false, actor: { name: 'alice-helper' } });
    expect('kind' in ev.actor || 'trust' in ev.actor).toBe(false);
  });

  it('mailbot twin: turning mailbot from an agent into a person changes no byte of bob’s digest', async () => {
    const now = h.clock.now();
    const window = { since: now - 6 * DAY, until: now + 60 * MIN };
    const calls = [{}, { author: 'mailbot' }, { author: 'bob' }, { per_actor: 1, notable_only: true }, { kinds: ['mail'] }];
    const snap = async () => Promise.all(calls.map(async (c) => (await rawDg('bob', { ...window, ...c })).text.replace(/"next_cursor":"[^"]*"/g, '"next_cursor":"<c>"')));
    const before = await snap();
    expect(JSON.parse(before[1]!).result.totals).toMatchObject({ received: 1 });
    const mailbot = u.principals.mailbot.id;
    // Direct row update: the twin (no operation turns an agent into a person).
    h.core.db.prepare("UPDATE principals SET kind = 'human' WHERE id = ?").run(mailbot);
    bumpAcl(h.core);
    try {
      expect(await snap()).toEqual(before);
    } finally {
      h.core.db.prepare("UPDATE principals SET kind = 'agent' WHERE id = ?").run(mailbot);
      bumpAcl(h.core);
    }
    for (const text of before) {
      for (const e of flat(JSON.parse(text).result as DigestOut)) {
        if (e.verb === 'mail.thread') expect('kind' in e.actor || 'trust' in e.actor).toBe(false);
        if (e.actor.name === 'mailbot' || e.actor.name === 'pathbot') expect(e.actor).toEqual({ name: e.actor.name });
      }
    }
  });
});

describe('ids, order, caps, filters and paging', () => {
  it('Event.id is the hash of the visible key; days newest first, inside a day last_at desc then id asc; local days', async () => {
    const evs = await allEvents(u.client('bob'));
    expect(evs.length).toBeGreaterThan(10);
    for (const e of evs) {
      expect(e.date).toBe(dayFormatter(TZ)(e.last_at));
      expect(e.objects.length).toBeLessThanOrEqual(5);
      if (e.objects_more === 0) expect(e.id).toBe(eventId(e.verb, e.actor.name, e.objects.map((o) => o.id), e.date));
    }
    const sorted = [...evs].map((e) => ({ date: e.date, event: e })).sort(compareEvents).map((x) => x.event.id);
    expect(evs.map((e) => e.id)).toEqual(sorted);
    expect(new Set(evs.map((e) => e.id)).size).toBe(evs.length);
  });

  it('cursor pages cover the eligible list exactly; a cursor is bound to every filter', async () => {
    const whole = await allEvents(u.client('bob'));
    const small: Ev[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const p = await dg('bob', { limit: 3, ...(cursor ? { cursor } : {}) });
      expect(p.days.flatMap((d) => d.events).length).toBeLessThanOrEqual(3);
      small.push(...flat(p));
      cursor = p.next_cursor;
      pages++;
    } while (cursor && pages < 200);
    expect(small.map((e) => e.id)).toEqual(whole.map((e) => e.id));
    const first = await dg('bob', { limit: 2 });
    const bad = await rawDg('bob', { limit: 2, cursor: first.next_cursor, kinds: ['mail'] });
    expect(bad.body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const other = await u.client('alice').raw('digest', { tz: TZ, limit: 2, cursor: first.next_cursor });
    expect(other.body).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('a page ends at the last whole event within the byte budget and the next page starts at the first one not returned', () => {
    const ctx = contextForRow(h.core, u.principals.bob);
    const until = h.clock.now();
    const ids = (o: DigestOut) => o.days.flatMap((d) => d.events.map((e) => e.id));
    const whole: string[] = [];
    for (let c: string | undefined, i = 0; i < 100; i++) {
      const page = digest(ctx, { tz: TZ, until, limit: 100, ...(c ? { cursor: c } : {}) });
      whole.push(...ids(page));
      c = page.next_cursor;
      if (!c) break;
    }
    const budget = 4096;
    const out: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 200; i++) {
      const page = digest(ctx, { tz: TZ, until, limit: 100, pageBytes: budget, ...(cursor ? { cursor } : {}) });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(budget);
      expect(ids(page).length).toBeGreaterThan(0);
      out.push(...ids(page));
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    expect(out.length).toBeGreaterThan(5);
    expect(out).toEqual(whole);
  });

  it('kinds, notable_only and per_actor select over the eligible set; per_actor never comes from mail', async () => {
    await write('bob-helper', 'proj-alpha', 'unsorted/keep.md');
    const all = await allEvents(u.client('bob'));
    const kindsOf = async (kinds: string[]) => new Set((await allEvents(u.client('bob'), { kinds })).map((e) => e.verb));
    expect([...(await kindsOf(['mail']))]).toEqual(['mail.thread']);
    expect([...(await kindsOf(['notes']))]).toEqual(['note.left']);
    expect([...(await kindsOf(['proposals']))].every((v) => v.startsWith('proposal.'))).toBe(true);
    const notable = await allEvents(u.client('bob'), { notable_only: true });
    expect(notable.every((e) => !e.routine)).toBe(true);
    expect(notable.map((e) => e.id)).toEqual(all.filter((e) => !e.routine).map((e) => e.id));
    const rows = await allEvents(u.client('bob'), { per_actor: 1, notable_only: true });
    expect(rows.every((e) => !e.routine && e.verb !== 'mail.thread' && 'kind' in e.actor)).toBe(true);
    expect(new Set(rows.map((e) => e.actor.name)).size).toBe(rows.length);
    for (const r of rows) {
      const newest = all.filter((e) => e.actor.name === r.actor.name && !e.routine && e.verb !== 'mail.thread').sort((a, b) => b.last_at - a.last_at)[0]!;
      expect(r.last_at).toBe(newest.last_at);
    }
  });

  it('totals only with author: by_space ≤ 5 by edits then slug + by_space_more; sent and received; an unknown author is empty', async () => {
    const t0 = h.clock.now();
    for (let i = 0; i < 3; i++) await write('alice', 'shared', `tot/s${i}.md`);
    for (let i = 0; i < 2; i++) await write('alice', 'proj-alpha', `tot/a${i}.md`);
    for (const space of ['proj-beta', 'recipes', 'studio', 'old-space']) await write('alice', space, 'tot/x.md');
    await send('alice', 'bob', 'Totals one');
    await send('alice', 'bob', 'Totals two');
    const o = await dg('alice', { since: t0 - 1, author: 'alice' });
    expect(o.totals).toEqual({
      by_space: [
        { space: 'shared', edits: 3 },
        { space: 'proj-alpha', edits: 2 },
        { space: 'old-space', edits: 1 },
        { space: 'proj-beta', edits: 1 },
        { space: 'recipes', edits: 1 },
      ],
      by_space_more: 1,
      sent: 2,
      received: 0,
    });
    expect((await dg('alice', { since: t0 - 1 })).totals).toBeUndefined();
    expect(await dg('bob', { author: 'no-such' })).toEqual({ days: [], totals: { by_space: [], by_space_more: 0, sent: 0, received: 0 } });
  });

  it('no reads: a complete session read (which writes a read mark) changes nothing in the digest', async () => {
    const now = h.clock.now();
    const window = { since: now - 6 * DAY, until: now + 60 * MIN };
    const before = await dg('bob', window);
    const s = await u.session('bob');
    await s.call('read', { id: u.docs.alphaReadme });
    await s.call('read', { id: u.mail.carolToBob.id });
    expect(masked(await dg('bob', window))).toBe(masked(before));
    expect(JSON.stringify(before)).not.toMatch(/"verb":"(read|doc\.read|reads)/);
  });
});

describe('history.summary', () => {
  interface Rev {
    rev: number;
    author: { name: string };
    created_at: string;
  }
  interface HistOut {
    revisions: Rev[];
    next_cursor?: string;
    summary?: {
      total: number;
      first_at: string;
      by_author: { name: string; count: number }[];
      authors_more: number;
      by_week: { week_start: string; count: number; authors: string[]; authors_more: number }[];
      weeks_more: number;
      partial?: true;
    };
  }
  /** Every page of `history` (the public projection), newest first. */
  async function walk(c: Client, id: string): Promise<Rev[]> {
    const out: Rev[] = [];
    let cursor: string | undefined;
    for (;;) {
      const p = await c.call<HistOut>('history', { id, limit: 200, ...(cursor ? { cursor } : {}) });
      out.push(...p.revisions);
      cursor = p.next_cursor;
      if (!cursor) return out;
    }
  }
  /** An independent fold (the test's own), Monday 00:00 UTC weeks. */
  function fold(revs: Rev[], partial: boolean): NonNullable<HistOut['summary']> {
    const order = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const authors = new Map<string, number>();
    const weeks = new Map<string, Map<string, number>>();
    for (const r of revs) {
      authors.set(r.author.name, (authors.get(r.author.name) ?? 0) + 1);
      const d = new Date(r.created_at);
      const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      const w = new Date(monday).toISOString();
      const m = weeks.get(w) ?? new Map<string, number>();
      m.set(r.author.name, (m.get(r.author.name) ?? 0) + 1);
      weeks.set(w, m);
    }
    const a = order(authors);
    const ws = [...weeks].sort((x, y) => (x[0] < y[0] ? 1 : -1));
    return {
      total: revs.length,
      first_at: [...revs].sort((x, y) => Date.parse(x.created_at) - Date.parse(y.created_at))[0]!.created_at,
      by_author: a.slice(0, 20).map(([name, count]) => ({ name, count })),
      authors_more: Math.max(0, a.length - 20),
      by_week: ws.slice(0, 104).map(([week_start, m]) => {
        const n = order(m);
        return { week_start, count: n.reduce((s, x) => s + x[1], 0), authors: n.slice(0, 5).map((x) => x[0]), authors_more: Math.max(0, n.length - 5) };
      }),
      weeks_more: Math.max(0, ws.length - 104),
      ...(partial ? { partial: true as const } : {}),
    };
  }
  /** Direct row inserts: a long history (no operation writes thousands of back-dated revisions on demand). */
  function backfill(docId: string, authors: PrincipalRow[], n: number, oldest: number, step: number): void {
    const db = h.core.db;
    const head = db.prepare('SELECT head_rev, space_id, path, content_hash, size FROM documents WHERE id = ?').get(docId) as { head_rev: number; space_id: string; path: string; content_hash: string; size: number };
    const ins = db.prepare(
      `INSERT INTO revisions (doc_id, rev, kind, space_id, path, prev_space_id, prev_path, content_hash, size, author_id, author_trust, approved_by,
         proposal_id, via, message, ref_rev, attention, created_at) VALUES (?, ?, 'update', ?, ?, NULL, NULL, ?, ?, ?, 'trusted', NULL, NULL, 'rest', '', NULL, 0, ?)`,
    );
    db.transaction(() => {
      for (let i = 0; i < n; i++) {
        const a = authors[(i * 7 + Math.floor(i / 13)) % authors.length]!;
        ins.run(docId, head.head_rev + 1 + i, head.space_id, head.path, head.content_hash, head.size, a.id, oldest + i * step);
      }
      db.prepare('UPDATE documents SET head_rev = ? WHERE id = ?').run(head.head_rev + n, docId);
    })();
  }
  const authorsFor = (prefix: string, n: number): PrincipalRow[] =>
    Array.from({ length: n }, (_, i) =>
      createPrincipal(h.core, { name: `${prefix}${String(i).padStart(2, '0')}`, kind: 'agent', trust: 'trusted', ownerId: u.principals.alice.id }, u.principals.alice.id),
    );

  it('equals a fold over every page of the history projection, with every cap and *_more (incl. by_week[].authors_more)', async () => {
    const id = await write('alice', 'shared', 'hist/long.md');
    const now = h.clock.now();
    // 25 authors, 900 revisions over ~120 weeks, in the past (before the document's creation time is fine for history).
    backfill(id, authorsFor('hista-', 25), 900, now - 840 * DAY, Math.floor((840 * DAY) / 900) - 1);
    const revs = await walk(u.client('alice'), id);
    expect(revs.length).toBe(901);
    const out = await u.client('alice').call<HistOut>('history', { id, summary: true });
    expect(out.summary).toEqual(fold(revs, false));
    expect(out.summary!.authors_more).toBeGreaterThan(0);
    expect(out.summary!.weeks_more).toBeGreaterThan(0);
    expect(out.summary!.by_week.some((w) => w.authors_more > 0)).toBe(true);
    // The page is the ordinary first page.
    const plain = await u.client('alice').call<HistOut>('history', { id });
    expect(out.revisions).toEqual(plain.revisions);
  });

  it('over 10,000 revisions: partial, a fold over exactly the newest 10,000 of the projection', async () => {
    const id = await write('alice', 'shared', 'hist/huge.md');
    const now = h.clock.now();
    backfill(id, authorsFor('histb-', 8), 10_049, now - 300 * DAY, 2 * 60 * 1000);
    const revs = await walk(u.client('alice'), id);
    expect(revs.length).toBe(10_050);
    const out = await u.client('alice').call<HistOut>('history', { id, summary: true, limit: 1 });
    expect(out.summary).toEqual(fold(revs.slice(0, 10_000), true));
    expect(out.summary!.total).toBe(10_000);
  }, 60_000);

  it('without summary the output has no summary field (1.20 shape); a hidden document ≡ a missing one', async () => {
    const plain = await u.client('bob').raw<HistOut>('history', { id: u.docs.alphaReadme });
    const off = await u.client('bob').raw<HistOut>('history', { id: u.docs.alphaReadme, summary: false });
    expect(Object.keys((plain.body as { ok: true; result: HistOut }).result)).toEqual(['revisions']);
    expect(off.text).toBe(plain.text);
    const on = await u.client('bob').call<HistOut>('history', { id: u.docs.alphaReadme, summary: true });
    expect(on.summary).toMatchObject({ total: 1, by_author: [{ name: 'alphabot', count: 1 }], authors_more: 0, weeks_more: 0 });
    const missing = missingShape(await u.client('bob').raw('history', { id: RANDOM_ID, summary: true }));
    for (const id of [u.docs.privateDoc, u.docs.teamHidden, u.docs.gammaNote]) {
      expect(missingShape(await u.client('bob').raw('history', { id, summary: true }))).toBe(missing);
    }
  });
});

// --- §9.4 matrix, digest row (cells named as W1's it.todo in test/server/ui-v2-isolation.test.ts) ---------------------

describe('matrix: digest (W4)', () => {
  it('digest × proj-beta: author:gammabot ≡ author:no-such; space:proj-beta ≡ missing slug; no proj-beta event', async () => {
    for (const extra of [{}, { per_actor: 1 }, { kinds: ['docs', 'notes', 'proposals'] }]) {
      expect(missingShape(await rawDg('bob', { author: 'gammabot', ...extra }))).toBe(missingShape(await rawDg('bob', { author: 'no-such', ...extra })));
      expect(missingShape(await rawDg('bob', { space: 'proj-beta', ...extra }))).toBe(missingShape(await rawDg('bob', { space: 'no-such-space', ...extra })));
    }
    for (const input of [{ limit: 100 }, { per_actor: 1, notable_only: true }, { author: 'alphabot' }, { author: 'bob-helper' }]) {
      noLeak((await rawDg('bob', input)).text, u.hiddenForBob(), `digest ${JSON.stringify(input)}`);
    }
    // Positive control: alice sees gammabot's work.
    expect(flat(await dg('alice', { author: 'gammabot' })).length).toBeGreaterThan(0);
  });

  it('digest × thread between two others: absent, also from totals and per_actor', async () => {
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
  });

  it('digest × ext-carol / erin: not_found', async () => {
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
  });

  it('digest × old-indexer: its earlier proj-alpha edits stay; its per_actor row is there with a notable visible event, with no disabled marker', async () => {
    const evs = await allEvents(u.client('bob'));
    expect(ofObject(evs, u.docs.indexerDoc)).toEqual([expect.objectContaining({ verb: 'doc.created', routine: false, actor: { name: 'old-indexer', kind: 'agent', trust: 'trusted' } })]);
    const r = await rawDg('bob', { per_actor: 1, notable_only: true, limit: 100 });
    const row = flat((r.body as { ok: true; result: DigestOut }).result).find((e) => e.actor.name === 'old-indexer');
    expect(row).toMatchObject({ verb: 'doc.created', objects: [{ id: u.docs.indexerDoc }] });
    expect(r.text).not.toMatch(/disabled/i);
    expect((await u.client('old-indexer').raw('digest', { tz: TZ })).status).toBe(401);
  });

  it('digest × old-space: events vanish after archiving', async () => {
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
  });
});
