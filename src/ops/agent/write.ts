// write: create a document or replace its body, checking expected_rev.
import { z } from 'zod';
import { withAddressHelp } from '../../core/addresshelp.js';
import { writeDocument } from '../../core/documents.js';
import { invalidInput } from '../../core/errors.js';
import { requireDoc, type AccessContext } from '../../core/guard.js';
import { pathlessSpace, UNSORTED, unsortedPath } from '../../core/homespace.js';
import { lastRead } from '../../core/readstate.js';
import type { OpContext } from '../define.js';
import { documentAddress } from '../aliases.js';
import { defineOp } from '../define.js';
import { PathSchema, SlugSchema } from '../types.js';
import {
  allowSecretField,
  ExpectedRev,
  readerKey,
  recheckDocReplay,
  renderWrite,
  requiredMessage,
  writeCtx,
  writeMeta,
  WriteResultSchema,
} from './common.js';
import { quoted } from './llmtext.js';

export const writeOp = defineOp({
  name: 'write',
  summary: 'Create a document or replace its whole content (optimistic concurrency via expected_rev).',
  description:
    'Writes the full content of the document at space/path (path="space/file.md" alone works too). Paths are case-insensitive (a.md and A.md are the same ' +
    'document). To create, omit expected_rev (or pass 0). To update an ' +
    'existing document you must pass expected_rev = the rev you read; if someone wrote in between you get ' +
    'conflict (reason "stale") with the current text and a diff, and nothing is written: merge and retry with the new ' +
    'rev. There is no blind overwrite and no force flag. Pass request_id to make retries safe: the same request_id ' +
    'with the same input returns the stored response without writing twice. content is UTF-8 text (Markdown with ' +
    'optional YAML frontmatter). Omit path to file a note into your home space\'s unsorted/; write only what you were asked ' +
    'to remember or what another agent will need. With space and no path the note goes to that space\'s unsorted/; the answer ' +
    'gives the path chosen. content_base64 stores a binary file up to 1 MB. message says why (required). ' +
    'Content, path and message are checked for secrets (API keys, tokens, private keys): a hit answers ' +
    'secret_detected with the rule and position, and nothing is written — remove the secret and retry. ' +
    'allow_secret is reserved for the human superadmin in the UI. If this write needs review for you (protected path, role propose, or the space review_mode), it is not applied but saved as a proposal: the answer is status "proposed" with proposal (a success, not an error); a space admin accepts or rejects it.',
  input: z
    .object({
      space: SlugSchema.optional(),
      path: PathSchema.optional(),
      content: z.string().optional(),
      content_base64: z.string().optional(),
      expected_rev: ExpectedRev.optional(),
      ttl_days: z.number().int().min(1).max(3650).optional(),
      message: requiredMessage,
      /** 1.28, web UI only: the editor showed the whole text of the space's rules (AGENTS.md); writing them there needs it. */
      rules_reviewed: z.literal(true).optional(),
      ...allowSecretField,
      ...writeMeta,
    })
    .strict(),
  aliases: [documentAddress],
  output: WriteResultSchema,
  effect: 'write',
  requires: 'any',
  expose: ['mcp', 'mcpl', 'rest'],
  featureSet: 'brain.write',
  idempotent: true,
  handler: (ctx, input) => {
    let space: string;
    let path: string;
    if (input.path === undefined) {
      // Path-less: a new note in <space>/unsorted/ (the given space, else the caller's home space).
      if (input.content === undefined) throw invalidInput('path', 'required with content_base64');
      if (input.expected_rev !== undefined && input.expected_rev > 0) throw invalidInput('path', 'required with expected_rev');
      space = pathlessSpace(ctx, input.space);
      path = unsortedPath(ctx, space, input.content);
    } else {
      if (input.space === undefined) throw invalidInput('space', 'required when path is given (or path="space/file.md")');
      space = input.space;
      path = input.path;
    }
    const before = input.expected_rev !== undefined && input.expected_rev > 0 ? shrinkBase(ctx, space, path, input.expected_rev) : undefined;
    const out = withAddressHelp(ctx, { ref: { space, path: input.path ?? `${UNSORTED}/` }, create: 'expected_rev' }, () =>
      writeDocument(writeCtx(ctx, 'write', input.request_id, input.allow_secret), {
        space,
        path,
        content: input.content,
        contentBase64: input.content_base64,
        expectedRev: input.expected_rev,
        ttlDays: input.ttl_days,
        message: input.message,
        rulesReviewed: input.rules_reviewed,
      }),
    );
    if (before && out.status === 'committed' && !out.unchanged && out.doc.size * 2 < before.size) {
      const d = out.doc;
      const warning =
        `this write shrank ${d.space}/${d.path} from ${before.size} to ${d.size} bytes after a partial read; if that was not intended: ` +
        `revert(space=${quoted(d.space)}, path=${quoted(d.path)}, to_rev=${before.rev}, message="undo shrink").`;
      return { ...out, warnings: [...(out.warnings ?? []), warning] };
    }
    return out;
  },
  replayCheck: recheckDocReplay,
  render: (o) => renderWrite('Committed', o),
  isolation: {
    kind: 'inputs',
    build: (hidden) => ({
      addressed: [
        ...hidden.paths.map((path) => ({
          input: { space: hidden.space, path, content: 'x\n', expected_rev: 1, message: 'isolation' },
          missing: { space: 'no-such-space', path, content: 'x\n', expected_rev: 1, message: 'isolation' },
        })),
        {
          input: { space: hidden.space, path: 'isolation-new.md', content: 'x\n', message: 'isolation' },
          missing: { space: 'no-such-space', path: 'isolation-new.md', content: 'x\n', message: 'isolation' },
        },
      ],
      broad: [],
    }),
  },
});

/**
 * Shrink guard: the head this write replaces, when the caller's last read of exactly that rev was
 * partial (a section or a slice). Then a write that more than halves the document gets a warning.
 */
function shrinkBase(ctx: OpContext & AccessContext, space: string, path: string, expectedRev: number): { rev: number; size: number } | undefined {
  try {
    const access = requireDoc(ctx, { space, path }, 'read');
    if (access.doc.head_rev !== expectedRev) return undefined;
    const last = lastRead(ctx.core, readerKey(ctx.caller), access.doc.id);
    return last?.partial === true && last.rev === expectedRev ? { rev: expectedRev, size: access.doc.size } : undefined;
  } catch {
    // Missing or hidden: the write itself answers.
    return undefined;
  }
}
