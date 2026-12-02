// admin_webhook_create | update | delete | list | test: webhooks were removed in contract 1.17.
// The operations stay registered with their v1 schemas (the contract stays compatible and old callers
// get a clear answer instead of "unknown tool"), are not advertised (`removed`), and every call answers
// `gone` from execute before input validation. The tables `webhooks` and `webhook_outbox` are left in place.
import { z } from 'zod';
import { EVENT_TYPES } from '../../core/events.js';
import { OpError } from '../../core/errors.js';
import { defineOp } from '../define.js';
import { IdSchema, SlugSchema } from '../types.js';
import { ADMIN, ADMIN_ISOLATION, RequestId } from './common.js';

const EventSchema = z.enum(EVENT_TYPES as unknown as [string, ...string[]]);
const UrlSchema = z.string().min(1).max(2048);

const WebhookViewSchema = z.object({
  id: z.string(),
  url: z.string(),
  events: z.array(z.string()),
  space: z.string().nullable(),
  attention_only: z.boolean(),
  enabled: z.boolean(),
  created_at: z.string(),
  pending: z.number().int(),
  failed: z.number().int(),
  last_error: z.string().nullable(),
  last_delivered_at: z.string().nullable(),
});

/** Never reached (execute answers `gone` first); kept so a direct handler call cannot do anything. */
const removedHandler = (): never => {
  throw new OpError('gone');
};

const REMOVED = 'Removed in contract 1.17: every call answers gone (HTTP 410). Wake-ups: GET /api/v1/inbox?wait= (inbox-poll.sh) or handoff_wait.';

export const adminWebhookCreateOp = defineOp({
  name: 'admin_webhook_create',
  summary: 'Removed in contract 1.17 (webhooks); answers gone.',
  description: REMOVED,
  input: z
    .object({
      url: UrlSchema,
      events: z.array(EventSchema).min(1).max(10).optional(),
      space: SlugSchema.optional(),
      attention_only: z.boolean().optional(),
      enabled: z.boolean().optional(),
      ...RequestId,
    })
    .strict(),
  output: z.object({ webhook: WebhookViewSchema, secret: z.string() }),
  ...ADMIN,
  idempotent: true,
  withholdReplay: 'webhook_already_created',
  handler: removedHandler,
  removed: true,
  isolation: ADMIN_ISOLATION,
});

export const adminWebhookUpdateOp = defineOp({
  name: 'admin_webhook_update',
  summary: 'Removed in contract 1.17 (webhooks); answers gone.',
  description: REMOVED,
  input: z
    .object({
      id: IdSchema,
      url: UrlSchema.optional(),
      events: z.array(EventSchema).min(1).max(10).optional(),
      space: SlugSchema.nullable().optional(),
      attention_only: z.boolean().optional(),
      enabled: z.boolean().optional(),
      rotate_secret: z.boolean().optional(),
      ...RequestId,
    })
    .strict(),
  output: z.object({ webhook: WebhookViewSchema, secret: z.string().optional() }),
  ...ADMIN,
  idempotent: true,
  withholdReplay: 'webhook_already_updated',
  handler: removedHandler,
  removed: true,
  isolation: ADMIN_ISOLATION,
});

export const adminWebhookDeleteOp = defineOp({
  name: 'admin_webhook_delete',
  summary: 'Removed in contract 1.17 (webhooks); answers gone.',
  description: REMOVED,
  input: z.object({ id: IdSchema, ...RequestId }).strict(),
  output: z.object({ deleted: z.literal(true) }),
  ...ADMIN,
  idempotent: true,
  handler: removedHandler,
  removed: true,
  isolation: ADMIN_ISOLATION,
});

export const adminWebhookListOp = defineOp({
  name: 'admin_webhook_list',
  summary: 'Removed in contract 1.17 (webhooks); answers gone.',
  description: REMOVED,
  input: z.object({}).strict(),
  output: z.object({ webhooks: z.array(WebhookViewSchema) }),
  ...ADMIN,
  idempotent: false,
  handler: removedHandler,
  removed: true,
  isolation: ADMIN_ISOLATION,
});

export const adminWebhookTestOp = defineOp({
  name: 'admin_webhook_test',
  summary: 'Removed in contract 1.17 (webhooks); answers gone.',
  description: REMOVED,
  input: z.object({ id: IdSchema }).strict(),
  output: z.object({ delivered: z.boolean(), status: z.number().int().nullable(), error: z.string().nullable() }),
  ...ADMIN,
  idempotent: false,
  handler: removedHandler,
  removed: true,
  isolation: ADMIN_ISOLATION,
});
