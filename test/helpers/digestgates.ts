// Shared kit of the W4 release gates (test/server/digest-gates-t1.test.ts and digest-gates-t23.test.ts; spec §9.4,
// §9.4.1 T1–T3) on the §9.4 world (test/helpers/uiworld.ts). A "complete envelope" is the HTTP status, the headers the
// API sets (all but the transport's date/connection/keep-alive) and the body, with cursor *values* masked and their
// presence kept; every page is followed with the credential that received the cursor. The gates were one file; they are
// two so that T1 and T2 (each ~40 s behind > 2,000 hidden proposals) run in parallel, each on its own world built the
// same way (`seedGate` + `seedHidden`, the state T2 used to inherit from T1).
import { ulid } from 'ulid';
import { expect } from 'vitest';
import { bumpAcl } from '../../src/core/access/snapshot.js';
import { pathKey } from '../../src/core/paths.js';
import { insertProposal, type ProposalRow } from '../../src/store/proposals.js';
import type { WriteResult } from './api.js';
import type { Client, RawResponse } from './clients/index.js';
import type { Harness } from './harness.js';
import type { UiName, UiSpace, UiWorld, WMsg } from './uiworld.js';

export const TZ = 'Europe/Berlin';
export const MIN = 60 * 1000;
export const DAY = 24 * 60 * MIN;

export interface Ev {
  id: string;
  verb: string;
  actor: { name: string };
  objects: { kind: string; id: string; space: string; path?: string }[];
  space: string;
  note?: { code: string; args: string[] };
  from_path?: string;
}
export interface Out {
  days: { date: string; events: Ev[] }[];
  totals?: unknown;
  next_cursor?: string;
}

const TRANSPORT_HEADERS = new Set(['date', 'connection', 'keep-alive']);
/** The complete public envelope of a response: status, API-set headers and body, cursor values masked. */
export function envelope(r: RawResponse): string {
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
export async function walk(c: Client, op: string, input: Record<string, unknown>): Promise<{ envelopes: string[]; events: Ev[]; texts: string[] }> {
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
export const noLeak = (text: string, markers: readonly string[], where: string): void => {
  const lower = text.toLowerCase();
  for (const m of markers) expect(lower.includes(m.toLowerCase()), `${where} leaks ${m.slice(0, 16)}`).toBe(false);
};
export const ofObject = (evs: Ev[], id: string): Ev[] => evs.filter((e) => e.objects.some((o) => o.id === id));

/** Writes, proposals, mail and the transfer fixture on the world the getters return (set in each file's beforeAll). */
export function gateKit(getH: () => Harness, getU: () => UiWorld) {
  async function write(who: UiName, space: string, path: string, content = `# ${path.split('/').pop()}\n\nText.\n`): Promise<string> {
    const u = getU();
    const cur = await u.client('alice').raw<{ doc: { rev: number } }>('read', { space, path, format: 'meta' });
    const expected = cur.body.ok ? { expected_rev: cur.body.result.doc.rev } : {};
    return (await u.client(who).call<WriteResult>('write', { space, path, content, message: `w ${path}`, ...expected })).doc!.id;
  }
  async function propose(who: UiName, space: string, path: string, content: string, expectedRev?: number): Promise<string> {
    const r = await getU().client(who).call<WriteResult>('write', { space, path, content, message: `proposal ${path}`, ...(expectedRev ? { expected_rev: expectedRev } : {}) });
    if (r.status !== 'proposed' || !r.proposal) throw new Error(`not a proposal: ${space}/${path}`);
    return r.proposal.id;
  }
  const send = async (from: UiName, to: string, title: string, extra: Record<string, unknown> = {}): Promise<WMsg> =>
    (await getU().client(from).call<{ message: WMsg }>('handoff_send', { to, title, body: `${title}.`, ...extra })).message;
  /** Fixture: moves a document to another space (the admin transfer path; ordinary `move` refuses other spaces). */
  function transfer(docId: string, space: UiSpace, path: string): void {
    const h = getH();
    h.core.db.prepare('UPDATE documents SET space_id = ?, path = ?, path_key = ? WHERE id = ?').run(getU().spaces[space].id, path, pathKey(path), docId);
    bumpAcl(h.core);
  }
  /**
   * The visible part of the T1 world: a proposal bob and olga may see (bob-helper may propose under team/review/), made
   * before the hidden ones so it sits behind them in every scan, and enough documents for several full pages.
   */
  async function seedGate(): Promise<string> {
    const u = getU();
    u.grant('proj-alpha', 'bob-helper', 'propose', { path: 'team/review/' });
    await write('alice', 'proj-alpha', 'team/review/gate.md', '# Gate\n\nv1\n');
    const visibleProposal = await propose('bob-helper', 'proj-alpha', 'team/review/gate.md', '# Gate\n\nv2\n', 1);
    for (let i = 0; i < 6; i++) await write('bob-helper', 'proj-alpha', `gate/d${i}.md`);
    return visibleProposal;
  }
  /**
   * The hidden part of the T1 world: > 2,000 open proposals under proj-alpha/private/ (newest, so the first scanned
   * batches are all hidden), by direct row inserts (no operation makes thousands of proposals on demand); hidden private
   * edits, gammabot's work and proposal in proj-beta, and a thread between two others.
   */
  async function seedHidden(visibleProposal: string): Promise<void> {
    const h = getH();
    const u = getU();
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
  }
  return { write, propose, send, transfer, seedGate, seedHidden };
}
