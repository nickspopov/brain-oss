// jump: one search across kinds for ⌘K and the Search tab (contract 1.23). People only (UI op, REST only).
import { z } from 'zod';
import { jump } from '../../core/jump.js';
import { defineOp } from '../define.js';

const DocPreview = z.object({
  id: z.string(),
  space: z.string(),
  path: z.string(),
  title: z.string(),
  updated_at: z.string(),
  snippet: z.string().optional(),
});
const Conversation = z.object({
  thread_id: z.string(),
  title: z.string(),
  participants: z.tuple([z.string(), z.string()]),
  space: z.string(),
});
const Person = z.object({
  name: z.string(),
  display_name: z.string(),
  kind: z.enum(['human', 'agent', 'system']).optional(),
  external: z.boolean(),
  disabled: z.literal(true).optional(),
});
const Space = z.object({
  slug: z.string(),
  name: z.string(),
  kind: z.literal('home').optional(),
  archived: z.literal(true).optional(),
});

export const jumpOp = defineOp({
  name: 'jump',
  summary: 'Find documents, conversations, people and spaces by one query (people only; the UI palette).',
  description:
    'One query across kinds, each ranked only among what you can see: docs (the search operation, top limit, as a ' +
    'compact preview), your conversations by title, people you can message (admins: every principal, disabled ' +
    'marked) and your spaces by slug or name. Ranking within a kind: exact, then prefix, then substring match, then ' +
    'name or title. Titles and names are cut to 200 characters, snippets to 300. limit is per kind (default 5, max ' +
    '10). There is no count and no cursor: use search for all documents.',
  input: z
    .object({
      query: z.string().min(1).max(200),
      limit: z.number().int().min(1).max(10).optional(),
    })
    .strict(),
  output: z.object({
    docs: z.array(DocPreview),
    conversations: z.array(Conversation),
    people: z.array(Person),
    spaces: z.array(Space),
  }),
  effect: 'read',
  requires: 'human',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => jump(ctx, { query: input.query, limit: input.limit ?? 5 }),
  auditDetail: (input, output) => ({
    query: input.query,
    results: output.docs.length + output.conversations.length + output.people.length + output.spaces.length,
  }),
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({
      addressed: [],
      broad: [...hidden.queries.map((query) => ({ query })), { query: hidden.space }, { query: hidden.space, limit: 10 }],
    }),
  },
});
