// Byte routes: file upload, document body and media class, file by path, export download, import.
// Adapter without logic: request → route operation input → executeRoute → response. The request
// body here is bytes, not JSON: its own parser in a separate Fastify scope.
import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Executor } from '../../ops/execute.js';
import { OpError } from '../../ops/errors.js';
import { authenticateRequest, presentedCredential, type AuthDeps, type RequestAuth } from './auth.js';
import { sendCode, sendError, sendOk } from './envelope.js';
import { CAPACITY_RETRY_MS, type Transfer } from './transfer.js';

export interface FilesDeps extends AuthDeps {
  executor: Executor;
  /** File upload body limit (BRAIN_MAX_FILE_MB). */
  maxFileBytes: number;
  /** Import archive limit (BRAIN_MAX_IMPORT_MB). */
  maxImportBytes: number;
  transfer: Transfer;
}

type Query = Record<string, string | string[] | undefined>;

/** String query parameters only (a repeated parameter → the first string). */
function q(query: unknown, name: string): string | undefined {
  const v = (query as Query | undefined)?.[name];
  return Array.isArray(v) ? v[0] : v;
}

/** `filename*` per RFC 5987 and an ASCII fallback without quotes and control characters. */
function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** What doc_raw returns: where the bytes are, the span, and the headers the class decided (core/media.ts). */
interface RawResult {
  hash: string;
  size: number;
  body: { storage: 'file'; file: string; size: number } | { storage: 'inline'; bytes: Buffer; size: number };
  headers: Record<string, string>;
  range?: { start: number; end: number } | 'unsatisfiable';
}

function defined(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
}

/** A request header as one string (a repeated one is unusable: undefined is a full answer for Range). */
function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

/** Route operation by method and template (to authenticate before reading the body). HEAD is its GET. */
const ROUTE_OPS: Record<string, string> = {
  'PUT /api/v1/files/:space/*': 'file_upload',
  'GET /api/v1/files/:space/*': 'file_get',
  'GET /api/v1/docs/:id/raw': 'doc_raw',
  'GET /api/v1/docs/:id/media': 'doc_media',
  'GET /api/v1/exports/:id': 'export_download',
  'POST /api/v1/import': 'import',
};

export function registerFiles(app: FastifyInstance, deps: FilesDeps): void {
  const { limits, uploads, streams } = deps.transfer;
  app.register(async (scope) => {
    // Authenticate before reading the body: without a token or session the body is not read at all,
    // and import (superadmin only) accepts a body from nobody else. Otherwise a request without a
    // token held up to BRAIN_MAX_IMPORT_MB in memory (a Buffer outside the V8 heap) and only then got 401.
    const authOf = new WeakMap<FastifyRequest, RequestAuth>();
    const bodyTimers = new WeakMap<FastifyRequest, NodeJS.Timeout>();
    const callerOf = (req: FastifyRequest, auth: RequestAuth, requestId?: string) => ({
      principal: auth.principal,
      tokenId: auth.tokenId,
      sessionId: auth.sessionId,
      via: auth.via,
      ip: req.ip ?? null,
      requestId,
    });
    const refuse = (req: FastifyRequest, reply: FastifyReply, auth: RequestAuth, op: string, err: OpError) => {
      const res = deps.executor.refuseRoute(op, callerOf(req, auth), err);
      if (!res.ok) sendError(reply, res.status, res.error);
      return reply;
    };

    /**
     * Upload capacity, decided from the headers before any body byte is read: the declared size must be known and
     * within the file limit, then it is reserved from the process budget (and one of the principal's upload slots).
     * Concurrent uploads therefore never buffer more than BRAIN_UPLOAD_INFLIGHT_MB. The reservation is released once,
     * when the response finishes or the connection closes; a body that does not arrive in time loses its socket.
     */
    function admitUpload(req: FastifyRequest, reply: FastifyReply, auth: RequestAuth): boolean {
      const declared = req.headers['content-length'];
      if (declared === undefined) {
        refuse(req, reply, auth, 'file_upload', new OpError('invalid_input', { issues: [{ path: 'content-length', message: 'Content-Length is required.' }] }));
        return false;
      }
      const bytes = Number(declared);
      if (!Number.isSafeInteger(bytes) || bytes < 0) {
        refuse(req, reply, auth, 'file_upload', new OpError('invalid_input', { issues: [{ path: 'content-length', message: 'Content-Length is required.' }] }));
        return false;
      }
      if (bytes > deps.maxFileBytes) {
        // As the body parser's own 413: not an operation call, no audit row.
        sendCode(reply, 'too_large', { limit: deps.maxFileBytes });
        return false;
      }
      const release = uploads.acquire(auth.principal.id, bytes);
      if (!release) {
        refuse(req, reply, auth, 'file_upload', new OpError('rate_limited', { retry_after_ms: CAPACITY_RETRY_MS }));
        return false;
      }
      const timer = setTimeout(() => req.raw.socket.destroy(), limits.uploadBodyMs);
      timer.unref();
      bodyTimers.set(req, timer);
      reply.raw.once('close', () => {
        clearTimeout(timer);
        release();
      });
      return true;
    }

    scope.addHook('onRequest', async (req, reply) => {
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      const op = ROUTE_OPS[`${method} ${req.routeOptions.url ?? ''}`] ?? 'unknown_route';
      const auth = authenticateRequest(req, deps);
      if (!auth) {
        const wait = deps.authFailed(req.ip ?? null, op, presentedCredential(req, deps.sessions.cookieName));
        sendCode(reply, wait > 0 ? 'rate_limited' : 'unauthenticated', wait > 0 ? { retry_after_ms: wait } : undefined);
        return reply;
      }
      authOf.set(req, auth);
      if (op === 'import' && auth.principal.role !== 'superadmin') {
        // The same answer the pipeline would give (operation not visible), but without reading the archive.
        const res = await deps.executor.executeRoute(op, {}, callerOf(req, auth));
        if (!res.ok) {
          sendError(reply, res.status, res.error);
          return reply;
        }
      }
      if (op === 'file_upload' && !admitUpload(req, reply, auth)) return reply;
      return undefined;
    });
    // The upload body has arrived: its deadline no longer applies (the commit may take its time).
    scope.addHook('preHandler', async (req) => {
      const timer = bodyTimers.get(req);
      if (timer) clearTimeout(timer);
    });

    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: Math.max(deps.maxFileBytes, deps.maxImportBytes) }, (_req, body, done) => {
      done(null, body);
    });
    scope.setErrorHandler((err: { statusCode?: number; code?: string }, req, reply) => {
      // The client went away mid-body, or its body deadline destroyed the socket: nobody to answer.
      if (req.raw.socket.destroyed) return reply.hijack();
      if (err.statusCode === 413 || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return sendCode(reply, 'too_large', { limit: req.url.startsWith('/api/v1/import') ? deps.maxImportBytes : deps.maxFileBytes });
      }
      if (err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 500) {
        return sendCode(reply, 'invalid_input', { issues: [{ path: '', message: 'Bad request.' }] });
      }
      req.log.error({ err }, 'unhandled error');
      return sendCode(reply, 'internal');
    });

    async function call(req: FastifyRequest, reply: FastifyReply, op: string, input: Record<string, unknown>) {
      const auth = authOf.get(req);
      if (!auth) {
        sendCode(reply, 'unauthenticated');
        return undefined;
      }
      const requestId = typeof input.request_id === 'string' ? input.request_id.slice(0, 128) : undefined;
      const res = await deps.executor.executeRoute(op, defined(input), callerOf(req, auth, requestId));
      if (!res.ok) {
        sendError(reply, res.status, res.error);
        return undefined;
      }
      return res.result;
    }

    scope.put<{ Params: { space: string; '*': string } }>('/api/v1/files/:space/*', { bodyLimit: deps.maxFileBytes }, async (req, reply) => {
      const result = await call(req, reply, 'file_upload', {
        space: req.params.space,
        path: req.params['*'],
        bytes: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        expected_rev: q(req.query, 'expected_rev'),
        message: q(req.query, 'message'),
        request_id: q(req.query, 'request_id'),
      });
      if (result !== undefined) return sendOk(reply, result);
      return reply;
    });

    // Markdown embeds: the live document at a path, then the inline body of its head revision (the redirect pins it).
    scope.get<{ Params: { space: string; '*': string } }>('/api/v1/files/:space/*', async (req, reply) => {
      const result = (await call(req, reply, 'file_get', { space: req.params.space, path: req.params['*'] })) as { doc_id: string; rev: number } | undefined;
      if (result === undefined) return reply;
      return reply
        .code(302)
        .header('location', `/api/v1/docs/${encodeURIComponent(result.doc_id)}/raw?rev=${result.rev}&inline=1`)
        .header('cache-control', 'private, no-store')
        .send();
    });

    scope.get<{ Params: { id: string } }>('/api/v1/docs/:id/media', async (req, reply) => {
      const result = await call(req, reply, 'doc_media', { id: req.params.id, rev: q(req.query, 'rev') });
      if (result === undefined) return reply;
      return sendOk(reply.header('cache-control', 'private, no-store'), result);
    });

    // GET and HEAD (declared, so a HEAD answer keeps the body's Content-Length and opens no stream).
    scope.route<{ Params: { id: string } }>({
      method: ['GET', 'HEAD'],
      url: '/api/v1/docs/:id/raw',
      handler: async (req, reply) => {
        const auth = authOf.get(req);
        if (!auth) return sendCode(reply, 'unauthenticated');
        const release = streams.acquire(auth.principal.id, 1);
        if (!release) return refuse(req, reply, auth, 'doc_raw', new OpError('rate_limited', { retry_after_ms: CAPACITY_RETRY_MS }));
        reply.raw.once('close', release);
        reply.raw.setTimeout(limits.streamIdleMs, () => reply.raw.destroy());
        const headersOnly = req.method === 'HEAD';
        const result = (await call(req, reply, 'doc_raw', {
          id: req.params.id,
          rev: q(req.query, 'rev'),
          inline: q(req.query, 'inline'),
          range: header(req, 'range'),
          if_range: header(req, 'if-range'),
          headers_only: headersOnly || undefined,
        })) as RawResult | undefined;
        if (result === undefined) return reply;
        // Type, disposition and CSP: decided together by the operation from the class of these bytes.
        reply.headers(result.headers).header('accept-ranges', 'bytes').header('etag', `"${result.hash}"`);
        if (result.range === 'unsatisfiable') return reply.code(416).header('content-range', `bytes */${result.size}`).send();
        const { start, end } = result.range ?? { start: 0, end: result.size - 1 };
        if (result.range) reply.code(206).header('content-range', `bytes ${start}-${end}/${result.size}`);
        else reply.code(200);
        reply.header('content-length', String(end - start + 1));
        if (headersOnly) return reply.send();
        const body = result.body;
        if (body.storage === 'inline') return reply.send(body.bytes.subarray(start, end + 1));
        if (end < start) return reply.send(Buffer.alloc(0));
        return reply.send(fs.createReadStream(body.file, { start, end }));
      },
    });

    scope.get<{ Params: { id: string } }>('/api/v1/exports/:id', async (req, reply) => {
      const result = (await call(req, reply, 'export_download', { id: req.params.id })) as
        | { file: string; size: number; filename: string }
        | undefined;
      if (result === undefined) return reply;
      return reply
        .code(200)
        .header('content-type', 'application/gzip')
        .header('content-length', String(result.size))
        .header('content-disposition', attachment(result.filename))
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'private, no-store')
        .send(fs.createReadStream(result.file));
    });

    scope.post('/api/v1/import', { bodyLimit: deps.maxImportBytes }, async (req, reply) => {
      const result = await call(req, reply, 'import', {
        space: q(req.query, 'space'),
        mode: q(req.query, 'mode'),
        confirm_secrets: q(req.query, 'confirm_secrets'),
        archive: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      });
      if (result !== undefined) return sendOk(reply, result);
      return reply;
    });
  });
}
