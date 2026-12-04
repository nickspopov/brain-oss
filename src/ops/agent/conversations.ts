// conversations and conversation_get (contract 1.22): the UI's thread index and one thread with bodies and links.
// Human-only UI reads (`requires: 'human'`, REST only): no agent gets them, so an agent cannot browse all readable mail
// here either (as with handoff_inbox(box:"all")); agents keep read + read.handoff.thread. Field sources: core/conversations.ts.
import { z } from 'zod';
import { OpError } from '../../core/errors.js';
import { conversationGet, conversations } from '../../core/conversations.js';
import { MESSAGE_STATUSES, type MessageStatus } from '../../core/inbox.js';
import { defineOp } from '../define.js';
import { CursorSchema, IdSchema, IsoTime, SlugSchema } from '../types.js';
import { MISSING_ID } from './common.js';

const NameSchema = z.string().min(1).max(63);
const StateSchema = z.enum(['waiting', 'open', 'closed']);
const MsgStatus = z.enum(MESSAGE_STATUSES as [MessageStatus, ...MessageStatus[]]);

const ThreadSchema = z.object({
  thread_id: z.string(),
  title: z.string(),
  space: z.string(),
  participants: z.array(z.string()),
  count: z.number().int(),
  last_at: IsoTime,
  last_from: z.string(),
  snippet: z.string(),
  state: StateSchema,
  waiting_on: z.string().optional(),
  waiting_since: IsoTime.optional(),
  related: z.array(z.object({ thread_id: z.string(), title: z.string() })),
  related_more: z.number().int(),
});

export const conversationsOp = defineOp({
  name: 'conversations',
  summary: 'Threads you can read, newest first, by participant, space and state.',
  description:
    'Lists the message threads you can read (inbox spaces where you are an ordinary member), newest last_at first. ' +
    'participant / with: threads with that principal; space: one inbox space; state: waiting (the newest open message is ' +
    'not received yet), open (not closed: waiting or received), closed (nothing open), all (default); ' +
    'exclude_waiting_on_me: leave out threads waiting on you; match: words in a subject. Continue with next_cursor.',
  input: z
    .object({
      participant: NameSchema.optional(),
      with: NameSchema.optional(),
      space: SlugSchema.optional(),
      state: z.enum(['open', 'waiting', 'closed', 'all']).optional(),
      exclude_waiting_on_me: z.boolean().optional(),
      match: z.string().min(1).max(200).optional(),
      cursor: CursorSchema.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  output: z.object({ threads: z.array(ThreadSchema), next_cursor: z.string().optional() }),
  effect: 'read',
  requires: 'human',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  peopleOnlyUi: true,
  handler: (ctx, input) => {
    // Snippets are body text: they come from the shared live-head reader and are charged to `read_bytes` like `read`.
    const limiter = ctx.core.limiter;
    const wait = limiter.blocked('read_bytes', ctx.principal.id);
    if (wait > 0) throw new OpError('rate_limited', { retry_after_ms: wait });
    const { out, bodyBytes } = conversations(
      ctx,
      {
        participant: input.participant,
        with: input.with,
        space: input.space,
        state: input.state,
        exclude_waiting_on_me: input.exclude_waiting_on_me,
        match: input.match,
      },
      input.limit ?? 20,
      input.cursor,
    );
    limiter.charge('read_bytes', ctx.principal.id, bodyBytes);
    return out;
  },
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({
      addressed: [{ input: { space: hidden.space }, missing: { space: 'no-such-space' } }],
      broad: [{}, { state: 'open' }, { state: 'closed' }, ...hidden.queries.map((q) => ({ match: q }))],
    }),
  },
});

const ThreadMessageSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  /** The time encoded in the message id (not necessarily when it reached this Brain). */
  id_at: IsoTime,
  updated_at: IsoTime,
  rev: z.number().int(),
  title: z.string(),
  body: z.string(),
  truncated: z.boolean(),
  status: MsgStatus,
  note: z.string().optional(),
  external_from: z.object({ owner: z.string().nullable() }).optional(),
  options: z.array(z.string()).optional(),
  due_at: IsoTime.optional(),
});

export const conversationGetOp = defineOp({
  name: 'conversation_get',
  summary: 'One thread you can read: its messages with bodies, oldest first, and its links.',
  description:
    'Opens a thread by thread_id or by the id of one of its messages: the messages you can read, oldest first, with ' +
    'bodies (each at most 64 KB), and the threads and documents its messages link to (headers only). Continue with ' +
    'next_cursor.',
  input: z
    .object({
      thread_id: IdSchema.optional(),
      id: IdSchema.optional(),
      cursor: CursorSchema.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict()
    .superRefine((v, c) => {
      if ((v.thread_id === undefined) === (v.id === undefined)) c.addIssue({ code: 'custom', path: ['thread_id'], message: 'Pass either thread_id or id.' });
    }),
  output: z.object({
    thread_id: z.string(),
    title: z.string(),
    space: z.string(),
    participants: z.array(z.string()),
    participants_more: z.number().int(),
    you: z.enum(['sender', 'recipient', 'observer']),
    messages: z.array(ThreadMessageSchema),
    next_cursor: z.string().optional(),
    related: z.array(
      z.object({
        thread_id: z.string(),
        title: z.string(),
        participants: z.array(z.string()),
        participants_more: z.number().int(),
        count: z.number().int(),
        last_at: IsoTime,
      }),
    ),
    related_more: z.number().int(),
    related_docs: z.array(z.object({ id: z.string(), title: z.string(), space: z.string(), path: z.string() })),
    related_docs_more: z.number().int(),
  }),
  effect: 'read',
  requires: 'human',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  peopleOnlyUi: true,
  handler: (ctx, input) => {
    // Bodies are charged to the same per-principal byte budget as `read`.
    const limiter = ctx.core.limiter;
    const wait = limiter.blocked('read_bytes', ctx.principal.id);
    if (wait > 0) throw new OpError('rate_limited', { retry_after_ms: wait });
    const { out, bodyBytes } = conversationGet(ctx, { thread_id: input.thread_id, id: input.id }, input.limit ?? 20, input.cursor);
    limiter.charge('read_bytes', ctx.principal.id, bodyBytes);
    return out;
  },
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({
      addressed: hidden.docIds.flatMap((id) => [
        { input: { id }, missing: { id: MISSING_ID } },
        { input: { thread_id: id }, missing: { thread_id: MISSING_ID } },
      ]),
      broad: [],
    }),
  },
});
