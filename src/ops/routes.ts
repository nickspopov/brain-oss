// Byte route operations: file upload, document body, export download,
// archive import. They are not described by a JSON schema, so they are not in the registry (contract, MCP, OpenAPI),
// but they go through the same execute pipeline: visibility, limit, validation, guard, audit, idempotency.
// The HTTP adapter (adapters/http/files.ts) only maps the request to input and the result to a response.
import { z } from 'zod';
import { writeDocument } from '../core/documents.js';
import { openExport } from '../core/export/export.js';
import { importArchive } from '../core/export/import.js';
import { bodyHeaders, MEDIA_CLASSES } from '../core/media.js';
import { fileAtPath, mediaInfo, rawBody } from '../core/revisions.js';
import { defineOp, type AnyOp, type IsolationSpec } from './define.js';
import { IdSchema, PathSchema, RequestIdSchema, SlugSchema } from './types.js';
import { recheckDocReplay, writeCtx, WriteResultSchema } from './agent/common.js';

const ROUTE_ISOLATION: IsolationSpec = {
  kind: 'not_applicable',
  reason: 'byte routes are checked by the explicit route list of the isolation test',
};

/** A number from the query string (`?rev=3`). */
const QueryInt = (min: number) =>
  z
    .string()
    .regex(/^\d{1,15}$/, 'Expected a non-negative integer.')
    .transform(Number)
    .pipe(z.number().int().min(min));

const QueryFlag = z
  .enum(['1', 'true', '0', 'false'])
  .transform((v) => v === '1' || v === 'true');

const BytesSchema = z.instanceof(Buffer);

const MediaClassSchema = z.enum(MEDIA_CLASSES);
const ClassificationSchema = z.object({
  class: MediaClassSchema,
  mime: z.string(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
});
const BlobSourceSchema = z.union([
  z.object({ storage: z.literal('file'), file: z.string(), size: z.number().int() }),
  z.object({ storage: z.literal('inline'), bytes: BytesSchema, size: z.number().int() }),
]);

export const docRawRoute = defineOp({
  name: 'doc_raw',
  summary: 'GET /api/v1/docs/{id}/raw?rev=&inline=: the body as is.',
  description: 'Body of the head or of revision rev: an attachment, or with inline=1 inline for an inline class of its bytes. Range supported.',
  input: z
    .object({
      id: IdSchema,
      rev: QueryInt(1).optional(),
      inline: QueryFlag.optional(),
      // Request headers (adapter): any value is accepted, an unusable one means a full answer.
      range: z.string().optional(),
      if_range: z.string().optional(),
      headers_only: z.boolean().optional(),
    })
    .strict(),
  output: z.object({
    doc_id: z.string(),
    rev: z.number().int(),
    hash: z.string(),
    size: z.number().int(),
    body: BlobSourceSchema,
    media: ClassificationSchema,
    mime: z.string(),
    filename: z.string(),
    range: z.union([z.object({ start: z.number().int(), end: z.number().int() }), z.literal('unsatisfiable')]).optional(),
    headers: z.record(z.string(), z.string()),
  }),
  effect: 'read',
  requires: 'any',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => {
    const raw = rawBody(ctx, { id: input.id, rev: input.rev, range: input.range, ifRange: input.if_range, headersOnly: input.headers_only });
    // Type, disposition and CSP together, from the class of this revision's bytes only (never a stored MIME's say).
    const policy = bodyHeaders({ media: raw.media, inline: input.inline ?? false, pdfInline: ctx.core.config.pdfInline, filename: raw.filename, attachmentType: raw.mime });
    return { ...raw, headers: policy.headers };
  },
  // The read audit row names the document (as for read); a partial answer (206, 416) says so.
  auditTarget: (o) => ({ doc_id: o.doc_id, rev: o.rev }),
  auditDetail: (_input, o) => (o.range === undefined ? undefined : { range: o.range === 'unsatisfiable' ? 'unsatisfiable' : true }),
  isolation: ROUTE_ISOLATION,
});

export const docMediaRoute = defineOp({
  name: 'doc_media',
  summary: 'GET /api/v1/docs/{id}/media?rev=: the media class of a revision.',
  description: 'Class, MIME and image size of the bytes of the head or of revision rev, and whether raw?inline=1 shows them inline.',
  input: z.object({ id: IdSchema, rev: QueryInt(1).optional() }).strict(),
  output: z.object({
    doc_id: z.string(),
    rev: z.number().int(),
    hash: z.string(),
    size: z.number().int(),
    class: MediaClassSchema,
    mime: z.string(),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    inline: z.boolean(),
  }),
  effect: 'read',
  requires: 'any',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => mediaInfo(ctx, input.id, input.rev),
  auditTarget: (o) => ({ doc_id: o.doc_id, rev: o.rev }),
  isolation: ROUTE_ISOLATION,
});

export const fileGetRoute = defineOp({
  name: 'file_get',
  summary: 'GET /api/v1/files/{space}/{path…}: redirect to the inline body of the live document at a path.',
  description: 'Guarded as read by path (missing, hidden and deleted are the same not_found); 302 to raw?rev=<head>&inline=1.',
  input: z.object({ space: SlugSchema, path: PathSchema }).strict(),
  output: z.object({ doc_id: z.string(), rev: z.number().int() }),
  effect: 'read',
  requires: 'any',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => fileAtPath(ctx, input.space, input.path),
  auditTarget: (o) => ({ doc_id: o.doc_id, rev: o.rev }),
  isolation: ROUTE_ISOLATION,
});

export const exportDownloadRoute = defineOp({
  name: 'export_download',
  summary: 'GET /api/v1/exports/{export_id}: the export archive.',
  description: 'Only for its creator, before expires_at, and only while every object inside is still readable.',
  input: z.object({ id: IdSchema }).strict(),
  output: z.object({ file: z.string(), size: z.number().int(), filename: z.string() }),
  effect: 'read',
  requires: 'any',
  expose: ['rest'],
  featureSet: 'brain.read',
  idempotent: false,
  handler: (ctx, input) => openExport(ctx, input.id),
  auditDetail: (input) => ({ export_id: input.id }),
  isolation: ROUTE_ISOLATION,
});

export const fileUploadRoute = defineOp({
  name: 'file_upload',
  summary: 'PUT /api/v1/files/{space}/{path…}: upload a file body.',
  description: 'The request body is the file; then the usual commit (expected_rev, quotas, secrets, audit).',
  input: z
    .object({
      space: SlugSchema,
      path: PathSchema,
      bytes: BytesSchema,
      expected_rev: QueryInt(0).optional(),
      message: z.string().max(500).optional(),
      request_id: RequestIdSchema.optional(),
    })
    .strict(),
  output: WriteResultSchema,
  effect: 'write',
  requires: 'any',
  expose: ['rest'],
  featureSet: 'brain.write',
  idempotent: true,
  handler: (ctx, input) =>
    writeDocument(writeCtx(ctx, 'file_upload', input.request_id), {
      space: input.space,
      path: input.path,
      bytes: input.bytes,
      expectedRev: input.expected_rev,
      message: input.message || 'upload',
    }),
  replayCheck: recheckDocReplay,
  isolation: ROUTE_ISOLATION,
});

export const importRoute = defineOp({
  name: 'import',
  summary: 'POST /api/v1/import?space=&mode=: import an export archive into a new space.',
  description: 'Superadmin only.',
  input: z
    .object({
      space: SlugSchema,
      mode: z.enum(['restore', 'as-new']),
      archive: BytesSchema,
      confirm_secrets: QueryFlag.optional(),
    })
    .strict(),
  output: z.object({
    space: z.string(),
    mode: z.enum(['restore', 'as-new']),
    documents: z.number().int(),
    revisions: z.number().int(),
    principals_created: z.array(z.string()),
    secrets_confirmed: z.number().int().optional(),
  }),
  effect: 'admin',
  requires: 'superadmin',
  expose: ['rest'],
  featureSet: 'brain.admin',
  idempotent: false,
  handler: (ctx, input) =>
    importArchive(ctx, { archive: input.archive, space: input.space, mode: input.mode, confirmSecrets: input.confirm_secrets }),
  auditDetail: (input, o) => ({ space: input.space, mode: input.mode, documents: o.documents, revisions: o.revisions }),
  isolation: ROUTE_ISOLATION,
});

const ROUTES = new Map<string, AnyOp>(
  ([docRawRoute, docMediaRoute, fileGetRoute, exportDownloadRoute, fileUploadRoute, importRoute] as unknown as AnyOp[]).map((op) => [op.name, op]),
);

export function getRouteOp(name: string): AnyOp | undefined {
  return ROUTES.get(name);
}

export function listRouteOps(): AnyOp[] {
  return [...ROUTES.values()];
}
