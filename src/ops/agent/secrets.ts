// secret_*: one-shot secret channels (contract 1.25). REST only, `ephemeral` (no request_id, no idempotency row, no
// post-handler audit: core/secrets/channels writes one metadata-only row per state transition). The values travel
// HPKE-sealed for the receiver's one-time key; the server holds only names, the public key and the ciphertext, in
// memory, until ack or expiry. Callers: the `brain secret` CLI and the web sender page.
import { z } from 'zod';
import {
  ackChannel,
  cancelChannel,
  getChannel,
  listChannels,
  openChannel,
  sendChannel,
  SECRET_CT_MAX_BYTES,
  SECRET_TTL_DEFAULT_S,
  SECRET_TTL_MAX_S,
  SECRET_TTL_MIN_S,
  SECRET_WAIT_MAX_S,
  waitChannel,
  type ChannelView,
  type SecretActor,
} from '../../core/secrets/channels.js';
import { MAX_SECRET_NAMES, secretNameProblem } from '../../core/secrets/names.js';
import { defineOp, type OpContext } from '../define.js';
import { toIso } from '../types.js';

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
/** An X25519 public key or HPKE `enc`: 32 bytes, base64url without padding. */
const Key32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** 128 random bits, base64url. */
const ChannelId = z.string().regex(/^[A-Za-z0-9_-]{22}$/).describe('The channel id from secret_open.');
const Ciphertext = z
  .string()
  .min(1)
  .max(Math.ceil((SECRET_CT_MAX_BYTES * 4) / 3))
  .regex(B64URL_RE)
  .describe('HPKE ciphertext, base64url.');

/** A name list: each name by the shared rule; the message never quotes the name (it may be a mis-pasted value). */
const Names = z
  .array(z.string().max(64))
  .min(1)
  .max(MAX_SECRET_NAMES)
  .superRefine((names, rc) => {
    const seen = new Set<string>();
    names.forEach((n, i) => {
      const p = secretNameProblem(n);
      if (p) rc.addIssue({ code: 'custom', path: [i], message: p });
      else if (seen.has(n)) rc.addIssue({ code: 'custom', path: [i], message: 'is a duplicate' });
      seen.add(n);
    });
  });

const Party = z.object({
  name: z.string(),
  display_name: z.string(),
  kind: z.enum(['human', 'agent']),
  external: z.boolean(),
  manager: z.string().nullable(),
  owner_label: z.string().nullable(),
});

const View = z.object({
  channel_id: z.string(),
  state: z.enum(['open', 'accepted', 'delivered']),
  role: z.enum(['receiver', 'sender']),
  receiver: Party,
  sender: Party,
  names: z.array(z.string()),
  pubkey: z.string(),
  expires_at: z.string(),
});

const viewOut = (v: ChannelView): z.input<typeof View> => ({ ...v, expires_at: toIso(v.expires_at) });

function actor(ctx: OpContext): SecretActor {
  const c = ctx.caller;
  return { principalId: c.principal.id, tokenId: c.tokenId, via: c.via === 'ui' ? 'ui' : 'rest', route: c.route, ip: c.ip };
}

const common = { requires: 'any', expose: ['rest'], idempotent: false, ephemeral: true } as const;
const noIsolation = {
  kind: 'not_applicable',
  reason: 'Not space-addressed: a channel is reachable only by its two parties under the mail pair rule (test/server/secrets-*.test.ts).',
} as const;

export const secretOpenOp = defineOp({
  ...common,
  name: 'secret_open',
  summary: 'Ask one sender for named secrets, sealed for your one-time key (use `brain secret request`).',
  description:
    'Opens a one-shot secret channel: you are the receiver, `sender` must be someone you can mail and who can mail you. ' +
    'pubkey: your one-time X25519 public key (base64url). The sender seals the values for it with HPKE; Brain never sees them.',
  input: z
    .object({
      pubkey: Key32.describe('X25519 public key, 32 bytes base64url.'),
      names: Names.describe('Names of the secrets, e.g. STRIPE_KEY.'),
      sender: z.string().min(1).max(64).describe('Who sends: a principal name.'),
      ttl_seconds: z.number().int().min(SECRET_TTL_MIN_S).max(SECRET_TTL_MAX_S).optional().describe(`Lifetime, default ${SECRET_TTL_DEFAULT_S}.`),
    })
    .strict(),
  output: z.object({ channel_id: z.string(), expires_at: z.string(), url: z.string() }),
  effect: 'write',
  featureSet: 'brain.write',
  handler: (ctx, input) => {
    const r = openChannel(ctx, actor(ctx), { pubkey: input.pubkey, names: input.names, sender: input.sender, ttlSeconds: input.ttl_seconds ?? SECRET_TTL_DEFAULT_S });
    return { channel_id: r.channel_id, expires_at: toIso(r.expires_at), url: `${ctx.core.config.origin}/secrets/${r.channel_id}` };
  },
  isolation: noIsolation,
});

export const secretGetOp = defineOp({
  ...common,
  name: 'secret_get',
  summary: 'A secret channel you receive or send: who receives, who sends, the names, the state.',
  description: 'For the receiver and the one named sender only; anything else is not_found.',
  input: z.object({ channel_id: ChannelId }).strict(),
  output: View,
  effect: 'read',
  featureSet: 'brain.read',
  handler: (ctx, input) => viewOut(getChannel(ctx, actor(ctx), input.channel_id)),
  isolation: noIsolation,
});

export const secretListOp = defineOp({
  ...common,
  name: 'secret_list',
  summary: 'Your open secret channels, as receiver or sender.',
  description: 'Channels where you are the receiver or the named sender, soonest expiry first.',
  input: z.object({}).strict(),
  output: z.object({ channels: z.array(View) }),
  effect: 'read',
  featureSet: 'brain.read',
  handler: (ctx) => ({ channels: listChannels(ctx, actor(ctx)).map(viewOut) }),
  isolation: noIsolation,
});

export const secretSendOp = defineOp({
  ...common,
  name: 'secret_send',
  summary: 'Send the sealed secrets of a channel you were asked for (use `brain secret send` or the web page).',
  description:
    'For the named sender. receiver and names must restate the request exactly (checked against the channel). ' +
    'enc and ct: the HPKE base-mode output for the channel key. A repeat with the same ciphertext is accepted again; a different one is a conflict.',
  input: z
    .object({
      channel_id: ChannelId,
      receiver: z.string().min(1).max(64).describe('Who receives, as you understand it.'),
      names: Names.describe('The names you are sending.'),
      enc: Key32.describe('HPKE enc, base64url.'),
      ct: Ciphertext,
    })
    .strict(),
  output: z.object({ state: z.literal('accepted') }),
  effect: 'write',
  featureSet: 'brain.write',
  handler: (ctx, input) => sendChannel(ctx, actor(ctx), { channelId: input.channel_id, receiver: input.receiver, names: input.names, enc: input.enc, ct: input.ct }),
  isolation: noIsolation,
});

export const secretWaitOp = defineOp({
  ...common,
  name: 'secret_wait',
  summary: 'Receiver: wait for the sealed secrets of your channel (opening token only).',
  description: `Parks up to wait_seconds (≤ ${SECRET_WAIT_MAX_S}). delivered: names, sender, enc and ct (repeated until you ack). open: call again. superseded: a newer wait took over.`,
  input: z.object({ channel_id: ChannelId, wait_seconds: z.number().int().min(0).max(SECRET_WAIT_MAX_S).optional() }).strict(),
  output: z.object({
    state: z.enum(['open', 'superseded', 'cancelled', 'declined', 'delivered']),
    expires_at: z.string(),
    sender: z.string().optional(),
    names: z.array(z.string()).optional(),
    enc: z.string().optional(),
    ct: z.string().optional(),
  }),
  effect: 'read',
  featureSet: 'brain.read',
  handler: async (ctx, input) => {
    const r = await waitChannel(ctx, actor(ctx), input.channel_id, (input.wait_seconds ?? SECRET_WAIT_MAX_S) * 1000, ctx.caller.signal);
    return { ...r, expires_at: toIso(r.expires_at) };
  },
  isolation: noIsolation,
});

export const secretAckOp = defineOp({
  ...common,
  name: 'secret_ack',
  summary: 'Receiver: report how the install went and close the channel (opening token only).',
  description: 'Closes a delivered channel and drops the ciphertext. outcome and sink are your own claims, recorded as such.',
  input: z
    .object({
      channel_id: ChannelId,
      outcome: z.enum(['installed', 'decrypt_failed', 'names_rejected', 'sink_failed', 'expired_locally']),
      sink: z.enum(['env', 'files']).optional(),
    })
    .strict(),
  output: z.object({ state: z.literal('closed'), outcome: z.string() }),
  effect: 'write',
  featureSet: 'brain.write',
  handler: (ctx, input) => ackChannel(ctx, actor(ctx), input.channel_id, input.outcome, input.sink),
  isolation: noIsolation,
});

export const secretCancelOp = defineOp({
  ...common,
  name: 'secret_cancel',
  summary: 'Close a secret channel: the receiver cancels (opening token), the sender declines.',
  description: 'The sender can decline only before sending; after that only the receiver closes it.',
  input: z.object({ channel_id: ChannelId }).strict(),
  output: z.object({ state: z.literal('closed'), outcome: z.enum(['cancelled', 'declined']) }),
  effect: 'write',
  featureSet: 'brain.write',
  handler: (ctx, input) => cancelChannel(ctx, actor(ctx), input.channel_id),
  isolation: noIsolation,
});

export const SECRET_OP_DEFS = [secretOpenOp, secretGetOp, secretListOp, secretSendOp, secretWaitOp, secretAckOp, secretCancelOp];
