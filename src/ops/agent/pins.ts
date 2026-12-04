// space_pin: pin or unpin a space for yourself (spec §9.3.2; contract 1.21). People only. A set operation with no
// request_id: a repeat has the same end state, so nothing is stored for replay; the receipt names only the addressed
// space and its new state (order and the visible pins come from `spaces`).
import { z } from 'zod';
import { pinSpace } from '../../core/pins.js';
import { defineOp } from '../define.js';
import { SlugSchema } from '../types.js';
import { writeCtx } from './common.js';

export const spacePinOp = defineOp({
  name: 'space_pin',
  summary: 'People: pin or unpin a space for yourself (private; spaces shows the order).',
  description:
    'Pins (pinned: true) or unpins (pinned: false) a space you can see, for yourself only. before: one of your ' +
    'pinned spaces to place the pin in front of; without it the pin goes last. Returns the space and its new state; ' +
    'spaces lists your pins with pinned and pin_order.',
  input: z.object({ space: SlugSchema, pinned: z.boolean(), before: SlugSchema.optional() }).strict(),
  output: z.object({ space: z.string(), pinned: z.boolean() }),
  effect: 'write',
  requires: 'human',
  expose: ['rest'],
  featureSet: 'brain.write',
  // A set operation: no request_id (strict input), nothing stored or replayed, so not advertised as idempotent. The
  // explicit opt-out of defineOp's every-write-is-idempotent rule (the registry test allows only this op).
  idempotent: false,
  replay: false,
  peopleOnlyUi: true,
  handler: (ctx, input) => pinSpace(writeCtx(ctx, 'space_pin', undefined), input.space, input.pinned, input.before),
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({
      addressed: [{ input: { space: hidden.space, pinned: true }, missing: { space: 'no-such-space', pinned: true } }],
      broad: [],
    }),
  },
});
