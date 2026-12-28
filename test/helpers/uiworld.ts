// The UI v2 isolation world (spec §9.4): `buildWorld` from fixtures.ts (unchanged) plus the callers, spaces and mail
// of the non-leakage matrix. Everything is built through core functions and real operation calls; the few direct
// row updates are marked and stand for states no 1.20 operation produces on demand (an import's `received` status,
// two answers at the same instant, the sender-authored M1 fields that W3's `handoff_send` will write).
//
// Who / what (§9.4): bob (main caller), gammabot (hidden identity), ext-carol (external agent, Guest on handoff),
// erin (pure Guest human), dora (mixed Guest: Guest on handoff, read on recipes, write on studio), studio (second
// inbox space), pathbot (folder access only: no mail), mailbot (digest-only twin: mail with bob from an earlier membership,
// now folder access only, so no public profile), olga (delegated
// admin, overseer of proj-alpha with a narrower deny), ops-admin (admin-capable agent without document read),
// bob-helper (bob's own agent), old-space (archived during a test), old-indexer (disabled), and the partial threads.
import { randomBytes } from 'node:crypto';
import { removeGrant, setGrant } from '../../src/core/grants.js';
import { createPrincipal, setDisabled } from '../../src/core/principals.js';
import { createSpace, findSpace, setArchived } from '../../src/core/spaces.js';
import { issueToken } from '../../src/core/tokens.js';
import { hasOp } from '../../src/ops/registry.js';
import { insertItemLinks } from '../../src/store/itemlinks.js';
import { setMessageMeta } from '../../src/store/messagemeta.js';
import type { PrincipalRow, Role, SpaceRow } from '../../src/store/types.js';
import type { WriteResult } from './api.js';
import { ApiError, makeClient, type Client, type Envelope, type RawRequest, type RawResponse } from './clients/index.js';
import { ALICE_PASSWORD, buildWorld, seedBeta, type BetaDocs, type PrincipalName, type World } from './fixtures.js';
import type { Harness } from './harness.js';
import { Unimplemented } from './pending.js';

export const UI_HUMANS = ['bob', 'erin', 'dora', 'olga'] as const;
export const UI_AGENTS = ['gammabot', 'ext-carol', 'pathbot', 'mailbot', 'ops-admin', 'bob-helper', 'old-indexer'] as const;
export type UiHuman = (typeof UI_HUMANS)[number];
export type UiAgent = (typeof UI_AGENTS)[number];
export type UiName = PrincipalName | UiHuman | UiAgent;
export type UiSpace = 'shared' | 'proj-alpha' | 'proj-beta' | 'handoff' | 'recipes' | 'studio' | 'old-space';

/** Password of a world human (synthetic). alice keeps ALICE_PASSWORD from fixtures.ts. */
export const uiPassword = (name: UiHuman): string => `uiworld-${name}-password-123`;

/** The eight new ops of contract 1.21–1.23 (§9.3); all `requires: 'human'`, `expose: ['rest']`. */
export const NEW_OPS = ['today', 'space_pin', 'recents', 'digest', 'conversations', 'conversation_get', 'jump', 'catalog'] as const;
export type NewOp = (typeof NEW_OPS)[number];

/** The subset of a handoff message the world keeps. */
export interface WMsg {
  id: string;
  path: string;
  title: string;
  from: string;
  to: string;
  rev: number;
  thread_id: string;
}

export interface UiDocs {
  beta: BetaDocs;
  /** gammabot's own proj-beta note and its open proposal there (hidden identity's work). */
  gammaNote: string;
  gammaProposal: string;
  /** proj-alpha: readable by bob. */
  alphaReadme: string;
  /** proj-alpha/team/: bob is admin on the path. */
  teamPlan: string;
  /** proj-alpha/team/hidden.md: doc-level `none` for bob. */
  teamHidden: string;
  /** proj-alpha/private/: `none` for bob, olga and ops-admin (alice, the superadmin, sees it). */
  privateDoc: string;
  /** Written in proj-alpha by old-indexer before it was disabled. */
  indexerDoc: string;
  /** old-space: an ordinary document and the open proposal bob can decide. */
  oldDoc: string;
  oldProposal: string;
}

export interface UiMail {
  /** alice-helper → alphabot in handoff, with alphabot's reply: a thread between two others. */
  privateRoot: WMsg;
  privateReply: WMsg;
  /** bob → alphabot root denied to bob by a doc-level `none`, alphabot's reply visible. */
  deniedRoot: WMsg;
  deniedRootReply: WMsg;
  /** bob → alphabot root visible, alphabot's reply denied to bob by a doc-level `none`. */
  visibleRoot: WMsg;
  deniedReply: WMsg;
  /** ext-carol → bob (bob is the recipient). */
  carolToBob: WMsg;
  /** old-indexer → bob, sent before old-indexer was disabled. */
  indexerToBob: WMsg;
  /** alice-helper → bob in old-space. */
  oldSpaceToBob: WMsg;
  /** bob → mailbot, answered by mailbot's ack (done, with a note). */
  bobToMailbot: WMsg;
  /** dora's sent mail in handoff, oldest first (> 50); answers already seen by dora. */
  doraSent: WMsg[];
  /** Among doraSent: declined by its recipient (bob) and declined by alice (superadmin), same note, status and time. */
  doraDeclinedByRecipient: WMsg;
  doraDeclinedByOwner: WMsg;
  /** Unresolved inbound handoff mail to dora, oldest first (> 50), each its own thread. */
  doraReceived: WMsg[];
  /** The older inbound ones (outside the newest 50), status `received` as an import leaves it; dora never got their ids. */
  doraReceivedOld: WMsg[];
  /** Two of doraReceivedOld with `due_at` within 48 h. */
  doraDue: WMsg[];
  /** alice → dora in studio, linking (`related_to`) one of doraReceivedOld. */
  studioToDora: WMsg;
  studioLinkTarget: WMsg;
}

export interface UiWorld {
  h: Harness;
  base: World;
  principals: Record<UiName, PrincipalRow>;
  /** Bearer tokens (agents; humans too: bob's own token is a second credential of bob). */
  tokens: Record<UiName, string>;
  spaces: Record<UiSpace, SpaceRow>;
  docs: UiDocs;
  mail: UiMail;
  /** Canary words of hidden content (proj-beta, proj-alpha/private/, team/hidden.md, gammabot). */
  canary: { beta: World['canary']; privateWord: string; hiddenWord: string; gammaWord: string };
  /** REST client with the principal's bearer token. */
  client(name: UiName): Client;
  /** UI client: logs the human in (`/api/v1/auth/login`) and calls ops with the session cookie, as web/ does. */
  session(name: 'alice' | UiHuman): Promise<SessionClient>;
  grant(space: UiSpace, principal: UiName, role: Role, target?: { path?: string; docId?: string }): void;
  /** Runs `fn` while `who` is a Guest of handoff, then ends that membership. */
  asGuest<T>(who: UiName, fn: () => Promise<T>): Promise<T>;
  /** Archives old-space (by alice). */
  archiveOldSpace(): void;
  /**
   * Only for a world built with `deferDoraReceived`: seeds dora's received, unresolved handoff population (the older
   * ones `received`, two due within 48 h) and the studio message's link to one of them, exactly as the default world
   * has them. Until then `mail.doraReceived*`/`doraDue` are empty and `studioToDora` has no link.
   */
  seedDoraReceived?(): Promise<void>;
  /** Strings that must never reach bob: canaries, hidden ids, the hidden identity. */
  hiddenForBob(): string[];
}

/** REST calls with a UI session cookie and the headers web/src/api/client.ts sends. */
export class SessionClient implements Client {
  readonly adapter = 'rest' as const;
  constructor(
    private readonly h: Harness,
    readonly cookie: string,
  ) {}

  private headers(): Record<string, string> {
    return { 'x-brain-client': 'brain-web', origin: this.h.config.origin, 'content-type': 'application/json', accept: 'application/json', cookie: this.cookie };
  }

  request(op: string, input: unknown = {}): RawRequest {
    return { url: `${this.h.url}/api/v1/ops/${op}`, headers: this.headers(), body: JSON.stringify(input) };
  }

  async raw<T = unknown>(op: string, input: unknown = {}): Promise<RawResponse<T>> {
    if (!hasOp(op) && !op.startsWith('no_such')) throw new Unimplemented(`operation ${op}`);
    const req = this.request(op, input);
    const res = await fetch(req.url, { method: 'POST', headers: req.headers, body: req.body });
    const text = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    return { status: res.status, headers, text, body: JSON.parse(text) as Envelope<T> };
  }

  async call<T = unknown>(op: string, input: unknown = {}): Promise<T> {
    const r = await this.raw<T>(op, input);
    if (r.body.ok) return r.body.result;
    throw new ApiError(op, r, r.body.error);
  }
}

export async function sessionLogin(h: Harness, name: string, password: string): Promise<SessionClient> {
  const res = await fetch(`${h.url}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'x-brain-client': 'brain-web', origin: h.config.origin, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  if (res.status !== 200) throw new Error(`login ${name}: ${res.status}`);
  const m = /brain_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '');
  if (!m) throw new Error(`login ${name}: no cookie`);
  return new SessionClient(h, `brain_session=${m[1]}`);
}

/**
 * "≡ missing" (§9.4): status, error code, text and body equal, each cursor value replaced by a placeholder while its
 * presence is kept (stricter than `withoutCursor` of a01, which deletes the field).
 */
export function missingShape(r: RawResponse): string {
  const mask = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(mask);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, /cursor$/.test(k) && typeof x === 'string' ? '<cursor>' : mask(x)]));
    }
    return v;
  };
  return JSON.stringify({ status: r.status, body: mask(JSON.parse(r.text)) });
}

interface Sent {
  message: WMsg;
}

const DAY = 24 * 60 * 60 * 1000;
/** dora's sent and received mail: more than the 50 rows `handoff_inbox` shows. */
export const DORA_SENT = 54;
export const DORA_RECEIVED = 56;

export interface UiWorldOptions {
  /**
   * Build everything except dora's received handoff population (and the studio link to it), so that a twin can be
   * copied first (§9.4.1 T1: none in one world, > 50 in the other); then call `world.seedDoraReceived()`.
   */
  deferDoraReceived?: boolean;
}

export async function buildUiWorld(h: Harness, opts: UiWorldOptions = {}): Promise<UiWorld> {
  const core = h.core;
  const base = buildWorld(h);
  const alice = base.principals.alice;
  const tag = randomBytes(4).toString('hex');
  const canary = { beta: base.canary, privateWord: `zqprivate${tag}`, hiddenWord: `zqhidden${tag}`, gammaWord: `zqgamma${tag}` };

  // --- principals ------------------------------------------------------------------------------------
  const principals = { ...base.principals } as Record<UiName, PrincipalRow>;
  const human = (name: UiHuman, admin = false) =>
    createPrincipal(core, { name, kind: 'human', trust: 'trusted', password: uiPassword(name), admin }, alice.id);
  principals.bob = human('bob');
  principals.erin = human('erin');
  principals.dora = human('dora');
  principals.olga = human('olga', true);
  const agent = (name: UiAgent, opts: { trust?: 'trusted' | 'limited'; owner?: string; admin?: boolean; external?: boolean } = {}) =>
    createPrincipal(
      core,
      {
        name,
        kind: 'agent',
        trust: opts.trust ?? 'trusted',
        ownerId: opts.external ? null : (opts.owner ?? alice.id),
        admin: opts.admin ?? false,
        external: opts.external ?? false,
        ownerLabel: opts.external ? 'Carol' : null,
      },
      alice.id,
    );
  principals.gammabot = agent('gammabot');
  principals['ext-carol'] = agent('ext-carol', { trust: 'limited', external: true });
  principals.pathbot = agent('pathbot');
  principals.mailbot = agent('mailbot');
  principals['ops-admin'] = agent('ops-admin', { admin: true });
  principals['bob-helper'] = agent('bob-helper', { owner: principals.bob.id });
  principals['old-indexer'] = agent('old-indexer');

  const tokens = { ...base.tokens } as Record<UiName, string>;
  for (const n of [...UI_HUMANS, ...UI_AGENTS]) tokens[n] = issueToken(core, principals[n].id, { label: `${n} test`, createdBy: alice.id }).token;

  // --- spaces and grants -----------------------------------------------------------------------------
  const spaces = {
    ...base.spaces,
    studio: createSpace(core, { slug: 'studio', name: 'Studio', inbox: true }, alice.id),
    'old-space': createSpace(core, { slug: 'old-space', name: 'Old space', inbox: true }, alice.id),
  } as Record<UiSpace, SpaceRow>;
  const grant = (space: UiSpace, who: UiName, role: Role, target?: { path?: string; docId?: string }) =>
    setGrant(
      core,
      {
        spaceId: spaces[space].id,
        scope: target?.docId ? 'doc' : target?.path ? 'path' : 'space',
        pathPrefix: target?.path ?? null,
        docId: target?.docId ?? null,
        role,
        subjectType: 'principal',
        subjectId: principals[who].id,
      },
      alice.id,
    );

  grant('proj-alpha', 'bob', 'read');
  grant('proj-alpha', 'bob', 'admin', { path: 'team/' });
  grant('proj-alpha', 'bob', 'none', { path: 'private/' });
  grant('handoff', 'bob', 'write');
  grant('old-space', 'bob', 'admin');
  grant('proj-beta', 'gammabot', 'write');
  grant('handoff', 'ext-carol', 'guest');
  grant('handoff', 'erin', 'guest');
  grant('handoff', 'dora', 'guest');
  grant('recipes', 'dora', 'read');
  grant('studio', 'dora', 'write');
  grant('handoff', 'pathbot', 'write', { path: 'pathbot/' });
  grant('handoff', 'mailbot', 'write', { path: 'mailbot/' });
  grant('proj-alpha', 'olga', 'admin');
  grant('proj-alpha', 'olga', 'none', { path: 'private/' });
  grant('proj-alpha', 'ops-admin', 'read');
  grant('proj-alpha', 'ops-admin', 'none', { path: 'private/' });
  grant('proj-alpha', 'bob-helper', 'write');
  grant('handoff', 'bob-helper', 'write');
  grant('proj-alpha', 'old-indexer', 'write');
  grant('handoff', 'old-indexer', 'write');
  grant('old-space', 'alice-helper', 'write');
  // Proposals: gammabot and alice-helper may only propose under review/.
  grant('proj-beta', 'gammabot', 'propose', { path: 'review/' });
  grant('old-space', 'alice-helper', 'propose', { path: 'review/' });

  const client = (name: UiName): Client => makeClient('rest', h, tokens[name]);
  const write = async (who: UiName, space: UiSpace, path: string, content: string): Promise<string> => {
    const r = await client(who).call<WriteResult>('write', { space, path, content, message: `seed ${path}` });
    if (!r.doc) throw new Error(`uiworld: write ${space}/${path} did not commit`);
    return r.doc.id;
  };
  /** A write under a path where the author has only `propose`: routed to an open proposal (agents have no `propose` op). */
  const propose = async (who: UiName, space: UiSpace, path: string, content: string, expectedRev?: number): Promise<string> => {
    const r = await client(who).call<WriteResult>('write', { space, path, content, message: `proposal ${path}`, ...(expectedRev ? { expected_rev: expectedRev } : {}) });
    if (r.status !== 'proposed' || !r.proposal) throw new Error(`uiworld: write ${space}/${path} was not routed to a proposal`);
    return r.proposal.id;
  };
  const send = async (from: UiName, to: string, title: string, extra: Record<string, unknown> = {}): Promise<WMsg> =>
    (await client(from).call<Sent>('handoff_send', { to, title, body: `${title}.`, ...extra })).message;

  // --- documents and proposals -----------------------------------------------------------------------
  const beta = await seedBeta(base);
  const gammaNote = await write('gammabot', 'proj-beta', 'gamma/notes.md', `# Gamma notes ${canary.gammaWord}\n\nBeta work by gammabot.\n`);
  const gammaProposal = await propose('gammabot', 'proj-beta', 'review/plan.md', `# Gamma plan ${canary.gammaWord}\n`);
  const alphaReadme = await write('alphabot', 'proj-alpha', 'readme.md', '# Alpha readme\n\nVisible to bob.\n');
  const teamPlan = await write('alphabot', 'proj-alpha', 'team/plan.md', '# Team plan\n\nbob administers team/.\n');
  const teamHidden = await write('alphabot', 'proj-alpha', 'team/hidden.md', `# Hidden ${canary.hiddenWord}\n\nDenied to bob by a doc grant.\n`);
  grant('proj-alpha', 'bob', 'none', { docId: teamHidden });
  const privateDoc = await write('alphabot', 'proj-alpha', 'private/salary.md', `# Salary ${canary.privateWord}\n\nDenied to bob, olga and ops-admin.\n`);
  const indexerDoc = await write('old-indexer', 'proj-alpha', 'index/summary.md', '# Index summary\n\nWritten by old-indexer.\n');
  const oldDoc = await write('alice', 'old-space', 'review/history.md', '# Old notes\n');
  const oldProposal = await propose('alice-helper', 'old-space', 'review/history.md', '# Old notes\n\nProposed change for bob.\n', 1);

  // --- mail ------------------------------------------------------------------------------------------
  const privateRoot = await send('alice-helper', 'alphabot', 'Private plan between two others');
  const privateReply = await send('alphabot', 'alice-helper', 'Re: private plan', { reply_to: privateRoot.id });
  const deniedRoot = await send('bob', 'alphabot', 'Thread with a denied root');
  const deniedRootReply = await send('alphabot', 'bob', 'Re: denied root (visible reply)', { reply_to: deniedRoot.id });
  const visibleRoot = await send('bob', 'alphabot', 'Thread with a denied reply');
  const deniedReply = await send('alphabot', 'bob', 'Re: visible root (denied reply)', { reply_to: visibleRoot.id });
  grant('handoff', 'bob', 'none', { docId: deniedRoot.id });
  grant('handoff', 'bob', 'none', { docId: deniedReply.id });
  const carolToBob = await send('ext-carol', 'bob', 'Question from Carol');
  const indexerToBob = await send('old-indexer', 'bob', 'Index rebuilt');
  const oldSpaceToBob = await send('alice-helper', 'bob', 'Old space handover', { space: 'old-space' });
  // mailbot is a member only while mail is exchanged; what stays is its own folder, where it reads that mail. bob then has
  // mail with someone whose profile he cannot see.
  const asGuest = async <T,>(who: UiName, fn: () => Promise<T>): Promise<T> => {
    grant('handoff', who, 'guest');
    try {
      return await fn();
    } finally {
      removeGrant(core, { spaceId: spaces.handoff.id, scope: 'space', subjectType: 'principal', subjectId: principals[who].id });
    }
  };
  const bobToMailbot = await asGuest('mailbot', () => send('bob', 'mailbot', 'Report request for mailbot'));
  await client('mailbot').call('handoff_ack', { id: bobToMailbot.id, expected_rev: bobToMailbot.rev, status: 'done', note: 'Report filed.' });

  // dora: > 50 sent in handoff (to bob and alphabot); two older ones declined, by the recipient and by alice.
  const doraSent: WMsg[] = [];
  for (let i = 0; i < DORA_SENT; i++) doraSent.push(await send('dora', i % 2 === 0 ? 'bob' : 'alphabot', `Dora request ${i}`));
  const doraDeclinedByRecipient = doraSent[2]!;
  const doraDeclinedByOwner = doraSent[3]!;
  const note = 'Not this week.';
  await client('bob').call('handoff_ack', { id: doraDeclinedByRecipient.id, expected_rev: doraDeclinedByRecipient.rev, status: 'declined', note });
  await client('alice').call('handoff_ack', { id: doraDeclinedByOwner.id, expected_rev: doraDeclinedByOwner.rev, status: 'declined', note });
  // Direct row update: both answers at the same instant (no operation sets a resolution time).
  const at = core.now();
  core.db.prepare('UPDATE handoff_messages SET resolved_at = ? WHERE doc_id IN (?, ?)').run(at, doraDeclinedByRecipient.id, doraDeclinedByOwner.id);
  await client('dora').call('handoff_inbox', { box: 'out' });

  // dora: > 50 received, unresolved, each its own thread (from alice and bob); the older ones (outside the newest 50)
  // carry status `received` as an import with that status leaves them, and dora never got their ids.
  const doraReceived: WMsg[] = [];
  const doraReceivedOld: WMsg[] = [];
  const doraDue: WMsg[] = [];
  const seedReceived = async (): Promise<void> => {
    for (let i = 0; i < DORA_RECEIVED; i++) doraReceived.push(await send(i % 2 === 0 ? 'alice' : 'bob', 'dora', `For dora ${i}`, { space: 'handoff' }));
    doraReceivedOld.push(...doraReceived.slice(0, DORA_RECEIVED - 50));
    for (const m of doraReceivedOld) {
      core.db.prepare('UPDATE handoff_messages SET received_rev = content_rev, received_at = ? WHERE doc_id = ?').run(core.now(), m.id);
    }
    // Sender-authored M1 fields (written by W3's handoff_send later): two older ones due within 48 h.
    doraDue.push(...doraReceivedOld.slice(0, 2));
    for (const [i, m] of doraDue.entries()) setMessageMeta(core.db, m.id, { options: null, due_at: core.now() + (12 + 12 * i) * 60 * 60 * 1000 });
  };
  if (!opts.deferDoraReceived) await seedReceived();

  // studio: alice → dora, linking one of the older handoff messages (item_links as W3's send would store it).
  const studioToDora = await send('alice', 'dora', 'Studio brief', { space: 'studio' });
  const linkStudio = (): void => {
    world.mail.studioLinkTarget = doraReceivedOld[2]!;
    insertItemLinks(core.db, studioToDora.id, [{ kind: 'message', id: world.mail.studioLinkTarget.id }]);
  };

  // old-indexer: wrote in proj-alpha and sent bob a message (above), then disabled.
  setDisabled(core, principals['old-indexer'], true);
  principals['old-indexer'] = { ...principals['old-indexer'], disabled_at: core.now() };

  const world: UiWorld = {
    h,
    base,
    principals,
    tokens,
    spaces,
    canary,
    docs: { beta, gammaNote, gammaProposal, alphaReadme, teamPlan, teamHidden, privateDoc, indexerDoc, oldDoc, oldProposal },
    mail: {
      privateRoot,
      privateReply,
      deniedRoot,
      deniedRootReply,
      visibleRoot,
      deniedReply,
      carolToBob,
      indexerToBob,
      oldSpaceToBob,
      bobToMailbot,
      doraSent,
      doraDeclinedByRecipient,
      doraDeclinedByOwner,
      doraReceived,
      doraReceivedOld,
      doraDue,
      studioToDora,
      // Set by linkStudio (at once, or by seedDoraReceived in a deferred world).
      studioLinkTarget: undefined as unknown as WMsg,
    },
    client,
    asGuest,
    session: (name) => sessionLogin(h, name, name === 'alice' ? ALICE_PASSWORD : uiPassword(name)),
    grant,
    archiveOldSpace() {
      const s = findSpace(core, 'old-space');
      if (!s) throw new Error('old-space missing');
      spaces['old-space'] = setArchived(core, s, true, alice.id);
    },
    hiddenForBob: () => [
      canary.beta.prefix,
      canary.privateWord,
      canary.hiddenWord,
      canary.gammaWord,
      'proj-beta',
      'gammabot',
      spaces['proj-beta'].id,
      principals.gammabot.id,
      beta.secret.doc.id,
      beta.plain.doc.id,
      gammaNote,
      gammaProposal,
      teamHidden,
      privateDoc,
      privateRoot.id,
      privateReply.id,
      deniedRoot.id,
      deniedReply.id,
    ],
    ...(opts.deferDoraReceived
      ? {
          async seedDoraReceived() {
            if (doraReceived.length > 0) throw new Error('uiworld: dora’s received mail is already seeded');
            await seedReceived();
            linkStudio();
          },
        }
      : {}),
  };
  if (!opts.deferDoraReceived) linkStudio();
  return world;
}

/** Days helper for tests that move the world clock. */
export const days = (n: number): number => n * DAY;
