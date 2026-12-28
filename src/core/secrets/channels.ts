// Secret channels (contract 1.25): a one-shot, receiver-made request for named secrets from exactly one sender.
// Everything lives in process memory only: the receiver's public key, the names and, once sent, the HPKE ciphertext
// (sealed by the sender for the receiver's one-time key; the server can't read it). A restart loses every channel.
// Nothing here touches the database except the audit: each state transition writes its own metadata-only row first
// and does not happen if that row fails (fail closed); closes that drop data (revoked, expired) never wait on it.
//
// Who: receiver R may name sender S only while S ∈ sendableRecipients(R) and R ∈ sendableRecipients(S), each computed
// with a fresh context by principal id — at open, at send, and on every read, wait and release. When it stops holding,
// the channel closes `revoked` and is gone for both. Anything missing, closed or not the caller's is `not_found`.
import { createHash, randomBytes } from 'node:crypto';
import { getPrincipalById, getPrincipalByName } from '../../store/principals.js';
import { getTokenById } from '../../store/tokens.js';
import type { PrincipalRow } from '../../store/types.js';
import { recordAudit } from '../audit.js';
import type { Core } from '../context.js';
import { conflict, invalidInput, notFound, OpError } from '../errors.js';
import { contextForRow, type AccessContext } from '../guard.js';
import { sendableRecipients, type SendableRecipient } from '../messages.js';
import { WaiterMap } from '../waiters.js';
import { sortedNames } from './names.js';

export const SECRET_TTL_MIN_S = 60;
export const SECRET_TTL_MAX_S = 3600;
export const SECRET_TTL_DEFAULT_S = 600;
export const SECRET_WAIT_MAX_S = 50;
/** Ciphertext: at most 64 KiB of bytes (32 names × values ≤ 16 KiB are refused by the clients before sealing). */
export const SECRET_CT_MAX_BYTES = 64 * 1024;
export const SECRET_LIMITS = { openPerReceiver: 5, openServer: 100, holding: 50, waiters: 50 } as const;
/** Closed channels are remembered (no names, no key, no ciphertext) until their expiry, for the opening token only. */
const TOMBSTONES_MAX = 200;

export type ChannelState = 'open' | 'accepted' | 'delivered';
export type AckOutcome = 'installed' | 'decrypt_failed' | 'names_rejected' | 'sink_failed' | 'expired_locally';
export type SinkType = 'env' | 'files';
type CloseOutcome = AckOutcome | 'cancelled' | 'declined';

interface Channel {
  id: string;
  receiverId: string;
  senderId: string;
  /** The credential that opened the channel: only it may wait, ack or cancel as the receiver. */
  tokenId: string;
  names: string[];
  pubkey: string;
  openedAt: number;
  expiresAt: number;
  state: ChannelState;
  enc?: string;
  ct?: string;
  ctHash?: string;
}

interface Tombstone {
  receiverId: string;
  tokenId: string;
  outcome: CloseOutcome;
  expiresAt: number;
}

/** Who acts, for the audit rows (the adapter's caller without its input). */
export interface SecretActor {
  principalId: string;
  tokenId: string | undefined;
  via: 'rest' | 'ui';
  route?: string | undefined;
  ip: string | null;
}

export interface PartyView {
  name: string;
  display_name: string;
  /** Shown on the sender page's button ("agent, internal"); co-members see it in profile_get too. */
  kind: 'human' | 'agent';
  external: boolean;
  manager: string | null;
  owner_label: string | null;
}

export interface ChannelView {
  channel_id: string;
  state: ChannelState;
  role: 'receiver' | 'sender';
  receiver: PartyView;
  sender: PartyView;
  names: string[];
  pubkey: string;
  expires_at: number;
}

export type WaitResult =
  | { state: 'open' | 'superseded'; expires_at: number }
  | { state: 'cancelled' | 'declined'; expires_at: number }
  | { state: 'delivered'; expires_at: number; sender: string; names: string[]; enc: string; ct: string };

export class SecretChannels {
  readonly channels = new Map<string, Channel>();
  readonly tombstones = new Map<string, Tombstone>();
  /** Parked waits, keyed by channel: a newer wait on the same channel supersedes the older one. */
  readonly waiters = new WaiterMap(SECRET_LIMITS.waiters);

  /** A token was revoked: waits opened with it end at once (and then find the channel revoked). */
  revokeToken(tokenId: string): void {
    this.waiters.revokeToken(tokenId);
  }

  /** A principal was disabled: its channels' waits re-check at once. */
  wakePrincipal(principalId: string): void {
    const ids = [...this.channels.values()].filter((c) => c.receiverId === principalId || c.senderId === principalId).map((c) => c.id);
    this.waiters.wake(ids);
  }

  closeAll(): void {
    this.waiters.closeAll();
    this.channels.clear();
    this.tombstones.clear();
  }
}

/**
 * 128 random bits, base64url. Never starting with `-`: the id is a positional argument of `brain secret send|status|…`,
 * and a leading dash reads as an option there (and in most CLIs). A redraw costs nothing (1 in 64) and leaves 127.9 bits.
 */
export function newChannelId(): string {
  for (;;) {
    const id = randomBytes(16).toString('base64url');
    if (!id.startsWith('-')) return id;
  }
}

// --- audit ----------------------------------------------------------------------------------------------

function audit(core: Core, actor: SecretActor, op: string, detail: Record<string, unknown>): void {
  recordAudit(core, {
    principal_id: actor.principalId,
    token_id: actor.tokenId ?? null,
    via: actor.via,
    route: actor.route,
    op,
    outcome: 'ok',
    request_id: null,
    ip: actor.ip,
    detail,
  });
}

/** A close that drops data: it happens whatever the audit does; a failed row is only logged. */
function auditBestEffort(core: Core, entry: { principalId: string | null; via: 'rest' | 'ui' | 'system'; tokenId?: string | undefined; ip?: string | null }, detail: Record<string, unknown>): void {
  try {
    recordAudit(core, { principal_id: entry.principalId, token_id: entry.tokenId ?? null, via: entry.via, op: 'secret_close', outcome: 'ok', request_id: null, ip: entry.ip ?? null, detail });
  } catch (err) {
    core.log.error({ err }, 'audit insert failed');
  }
}

// --- the pair rule ----------------------------------------------------------------------------------------

function enabledRow(core: Core, id: string): PrincipalRow | undefined {
  const row = getPrincipalById(core.db, id);
  return row && row.disabled_at === null && row.kind !== 'system' ? row : undefined;
}

interface Pair {
  receiver: PrincipalRow;
  sender: PrincipalRow;
  /** How the sender sees the receiver (its To picker entry), and the receiver the sender. */
  receiverAsSeenBySender: SendableRecipient;
  senderAsSeenByReceiver: SendableRecipient;
}

/** Both directions with fresh, separate contexts; `null` when either side is gone or can't mail the other. */
function pairOf(core: Core, receiverId: string, senderId: string): Pair | null {
  const receiver = enabledRow(core, receiverId);
  const sender = enabledRow(core, senderId);
  if (!receiver || !sender || receiver.id === sender.id) return null;
  const s = sendableRecipients(contextForRow(core, receiver)).find((x) => x.name === sender.name);
  if (!s) return null;
  const r = sendableRecipients(contextForRow(core, sender)).find((x) => x.name === receiver.name);
  if (!r) return null;
  return { receiver, sender, receiverAsSeenBySender: r, senderAsSeenByReceiver: s };
}

function tokenValid(core: Core, tokenId: string, principalId: string): boolean {
  const t = getTokenById(core.db, tokenId);
  return t !== undefined && t.principal_id === principalId && t.revoked_at === null && (t.expires_at === null || t.expires_at > core.now());
}

// --- lifecycle --------------------------------------------------------------------------------------------

function close(core: Core, ch: Channel, outcome: CloseOutcome | 'revoked' | 'expired' | 'unknown'): void {
  core.secrets.channels.delete(ch.id);
  if (outcome !== 'revoked' && outcome !== 'expired' && outcome !== 'unknown') {
    const t = core.secrets.tombstones;
    if (t.size >= TOMBSTONES_MAX) {
      const oldest = t.keys().next().value;
      if (oldest !== undefined) t.delete(oldest);
    }
    t.set(ch.id, { receiverId: ch.receiverId, tokenId: ch.tokenId, outcome, expiresAt: ch.expiresAt });
  }
  core.secrets.waiters.wake([ch.id]);
}

/** Expired channels close (`expired`, or `unknown` once delivered without an ack); expired tombstones go. */
export function sweepSecrets(core: Core): void {
  const now = core.now();
  for (const ch of [...core.secrets.channels.values()]) {
    if (ch.expiresAt > now) continue;
    const outcome = ch.state === 'delivered' ? 'unknown' : 'expired';
    close(core, ch, outcome);
    auditBestEffort(core, { principalId: ch.receiverId, via: 'system' }, { channel: ch.id, closed: outcome });
  }
  for (const [id, t] of core.secrets.tombstones) if (t.expiresAt <= now) core.secrets.tombstones.delete(id);
}

/**
 * The channel as the caller may use it, after the expiry sweep and the pair re-check; otherwise `not_found`. A channel
 * whose receiver, opening token or pair rule no longer holds closes `revoked` here, for both sides.
 */
function live(ctx: AccessContext, actor: SecretActor, id: string): { ch: Channel; pair: Pair; role: 'receiver' | 'sender' } {
  const core = ctx.core;
  sweepSecrets(core);
  const ch = core.secrets.channels.get(id);
  const me = ctx.principal.id;
  if (!ch || (ch.receiverId !== me && ch.senderId !== me)) throw notFound();
  const pair = tokenValid(core, ch.tokenId, ch.receiverId) ? pairOf(core, ch.receiverId, ch.senderId) : null;
  if (!pair) {
    close(core, ch, 'revoked');
    auditBestEffort(core, { principalId: actor.principalId, tokenId: actor.tokenId, via: actor.via, ip: actor.ip }, { channel: ch.id, closed: 'revoked' });
    throw notFound();
  }
  return { ch, pair, role: ch.receiverId === me ? 'receiver' : 'sender' };
}

function requireOpeningToken(ch: Channel, actor: SecretActor): void {
  if (actor.tokenId === undefined || actor.tokenId !== ch.tokenId) throw notFound();
}

const kindOf = (row: PrincipalRow): 'human' | 'agent' => (row.kind === 'human' ? 'human' : 'agent');

function party(p: SendableRecipient, row: PrincipalRow): PartyView {
  return { name: p.name, display_name: p.display_name, kind: kindOf(row), external: p.external, manager: p.manager, owner_label: p.owner_label };
}

function selfView(core: Core, row: PrincipalRow): PartyView {
  const manager = row.owner_id ? (getPrincipalById(core.db, row.owner_id)?.name ?? null) : null;
  return { name: row.name, display_name: row.display_name, kind: kindOf(row), external: row.external === 1, manager, owner_label: row.owner_label };
}

function view(core: Core, ch: Channel, pair: Pair, role: 'receiver' | 'sender'): ChannelView {
  return {
    channel_id: ch.id,
    state: ch.state,
    role,
    receiver: role === 'sender' ? party(pair.receiverAsSeenBySender, pair.receiver) : selfView(core, pair.receiver),
    sender: role === 'receiver' ? party(pair.senderAsSeenByReceiver, pair.sender) : selfView(core, pair.sender),
    names: [...ch.names],
    pubkey: ch.pubkey,
    expires_at: ch.expiresAt,
  };
}

// --- operations -------------------------------------------------------------------------------------------

export interface OpenInput {
  pubkey: string;
  names: string[];
  sender: string;
  ttlSeconds: number;
}

export function openChannel(ctx: AccessContext, actor: SecretActor, input: OpenInput): { channel_id: string; expires_at: number } {
  const core = ctx.core;
  // The receiver's wait, ack and cancel are bound to the credential that opened it: a token (the CLI). A browser
  // receiver is v2.
  if (actor.tokenId === undefined) throw new OpError('unsupported', undefined, 'Open secret requests with the brain CLI (a token), not a browser session.');
  sweepSecrets(core);
  // An unknown name and one outside the pair rule get the same answer for the same work, as in handoff_send: only a name
  // from the caller's own To picker is looked up at all.
  const name = input.sender.trim();
  const sender = sendableRecipients(ctx).some((r) => r.name === name) ? getPrincipalByName(core.db, core.tenantId, name) : undefined;
  const pair = sender ? pairOf(core, ctx.principal.id, sender.id) : null;
  if (!pair) throw invalidInput('sender', 'No such recipient.');
  const all = [...core.secrets.channels.values()];
  if (all.filter((c) => c.receiverId === ctx.principal.id).length >= SECRET_LIMITS.openPerReceiver) {
    throw new OpError('quota_exceeded', { reason: 'open_requests', limit: SECRET_LIMITS.openPerReceiver }, `You have ${SECRET_LIMITS.openPerReceiver} open secret requests; cancel one first.`);
  }
  if (all.length >= SECRET_LIMITS.openServer) throw new OpError('rate_limited', { reason: 'server_busy', retry_after_ms: 60_000 }, 'Too many open secret requests on this server; try again later.');
  const now = core.now();
  const ch: Channel = {
    id: newChannelId(),
    receiverId: ctx.principal.id,
    senderId: pair.sender.id,
    tokenId: actor.tokenId,
    names: [...input.names],
    pubkey: input.pubkey,
    openedAt: now,
    expiresAt: now + input.ttlSeconds * 1000,
    state: 'open',
  };
  audit(core, actor, 'secret_open', { channel: ch.id, receiver: pair.receiver.name, sender: pair.sender.name, names: sortedNames(ch.names), ttl_seconds: input.ttlSeconds });
  core.secrets.channels.set(ch.id, ch);
  return { channel_id: ch.id, expires_at: ch.expiresAt };
}

export function getChannel(ctx: AccessContext, actor: SecretActor, id: string): ChannelView {
  const { ch, pair, role } = live(ctx, actor, id);
  return view(ctx.core, ch, pair, role);
}

export function listChannels(ctx: AccessContext, actor: SecretActor): ChannelView[] {
  sweepSecrets(ctx.core);
  const me = ctx.principal.id;
  const out: ChannelView[] = [];
  for (const ch of [...ctx.core.secrets.channels.values()]) {
    if (ch.receiverId !== me && ch.senderId !== me) continue;
    try {
      const l = live(ctx, actor, ch.id);
      out.push(view(ctx.core, l.ch, l.pair, l.role));
    } catch (err) {
      // Revoked on the way: gone for both, so simply absent from the list.
      if (!(err instanceof OpError) || err.code !== 'not_found') throw err;
    }
  }
  return out.sort((a, b) => a.expires_at - b.expires_at || a.channel_id.localeCompare(b.channel_id));
}

export interface SendInput {
  channelId: string;
  receiver: string;
  names: string[];
  enc: string;
  ct: string;
}

function ctHashOf(enc: string, ct: string): string {
  return createHash('sha256').update(enc).update('.').update(ct).digest('hex');
}

export function sendChannel(ctx: AccessContext, actor: SecretActor, input: SendInput): { state: 'accepted' } {
  const core = ctx.core;
  const { ch, pair, role } = live(ctx, actor, input.channelId);
  if (role !== 'sender') throw notFound();
  // The sender restates the receiver and the names on its own; the request alone never authorizes a release.
  if (input.receiver.trim() !== pair.receiver.name) throw invalidInput('receiver', 'Does not match the receiver of this request.');
  const want = sortedNames(ch.names);
  const got = sortedNames(input.names);
  if (want.length !== got.length || want.some((n, i) => n !== got[i])) throw invalidInput('names', 'Do not match the requested names.');
  const hash = ctHashOf(input.enc, input.ct);
  if (ch.state !== 'open') {
    if (ch.ctHash === hash) return { state: 'accepted' };
    throw conflict('already_sent');
  }
  const holding = [...core.secrets.channels.values()].filter((c) => c.ct !== undefined).length;
  if (holding >= SECRET_LIMITS.holding) throw new OpError('rate_limited', { reason: 'server_busy', retry_after_ms: 60_000 }, 'Too many secrets in transit on this server; try again later.');
  audit(core, actor, 'secret_send', { channel: ch.id, sender: pair.sender.name });
  ch.state = 'accepted';
  ch.enc = input.enc;
  ch.ct = input.ct;
  ch.ctHash = hash;
  core.secrets.waiters.wake([ch.id]);
  return { state: 'accepted' };
}

/**
 * The receiver's wait, with the opening token only. Parks up to `ms` until the sender sends, re-checking the channel
 * after every wake. Hands out the ciphertext (again, until ack or expiry) once it's there; the first hand-out is the
 * `delivered` transition. A cancel or decline during the life of the channel is told to the opening token once more.
 */
export async function waitChannel(ctx: AccessContext, actor: SecretActor, id: string, ms: number, signal?: AbortSignal): Promise<WaitResult> {
  const core = ctx.core;
  const deadline = performance.now() + Math.min(ms, SECRET_WAIT_MAX_S * 1000);
  for (;;) {
    let found: ReturnType<typeof live>;
    try {
      found = live(ctx, actor, id);
    } catch (err) {
      const t = core.secrets.tombstones.get(id);
      if (err instanceof OpError && err.code === 'not_found' && t && t.receiverId === ctx.principal.id && t.tokenId === actor.tokenId && (t.outcome === 'cancelled' || t.outcome === 'declined')) {
        return { state: t.outcome, expires_at: t.expiresAt };
      }
      throw err;
    }
    const { ch, pair, role } = found;
    if (role !== 'receiver') throw notFound();
    requireOpeningToken(ch, actor);
    if (ch.state !== 'open' && ch.enc !== undefined && ch.ct !== undefined) {
      if (ch.state === 'accepted') {
        audit(core, actor, 'secret_wait', { channel: ch.id, delivered: true });
        ch.state = 'delivered';
      }
      return { state: 'delivered', expires_at: ch.expiresAt, sender: pair.sender.name, names: [...ch.names], enc: ch.enc, ct: ch.ct };
    }
    const left = Math.min(deadline - performance.now(), ch.expiresAt - core.now());
    if (left <= 0) return { state: 'open', expires_at: ch.expiresAt };
    const r = await core.secrets.waiters.park(ch.id, actor.tokenId, left, signal);
    if (r === 'superseded') return { state: 'superseded', expires_at: ch.expiresAt };
    if (r === 'aborted' || r === 'shutdown') return { state: 'open', expires_at: ch.expiresAt };
    // event, timeout or revoked: look again (a timeout with time left is impossible; the loop ends on `left`).
  }
}

export function ackChannel(ctx: AccessContext, actor: SecretActor, id: string, outcome: AckOutcome, sink: SinkType | undefined): { state: 'closed'; outcome: AckOutcome } {
  const core = ctx.core;
  let found: ReturnType<typeof live>;
  try {
    found = live(ctx, actor, id);
  } catch (err) {
    // A retried ack whose answer was lost: the same outcome by the same token is answered again.
    const t = core.secrets.tombstones.get(id);
    if (err instanceof OpError && err.code === 'not_found' && t && t.receiverId === ctx.principal.id && t.tokenId === actor.tokenId && t.outcome === outcome) {
      return { state: 'closed', outcome };
    }
    throw err;
  }
  const { ch, role } = found;
  if (role !== 'receiver') throw notFound();
  requireOpeningToken(ch, actor);
  if (ch.state !== 'delivered') throw conflict('not_delivered');
  // What the receiver says happened on its machine: recorded as its claim.
  audit(core, actor, 'secret_ack', { channel: ch.id, outcome, sink: sink ?? null, claimed_by: 'receiver' });
  close(core, ch, outcome);
  return { state: 'closed', outcome };
}

export function cancelChannel(ctx: AccessContext, actor: SecretActor, id: string): { state: 'closed'; outcome: 'cancelled' | 'declined' } {
  const core = ctx.core;
  const { ch, role } = live(ctx, actor, id);
  if (role === 'receiver') requireOpeningToken(ch, actor);
  // Nobody but the receiver stops a drop once it was sent.
  else if (ch.state !== 'open') throw conflict('already_sent');
  const outcome = role === 'receiver' ? 'cancelled' : 'declined';
  audit(core, actor, 'secret_cancel', { channel: ch.id, closed: outcome });
  close(core, ch, outcome);
  return { state: 'closed', outcome };
}
