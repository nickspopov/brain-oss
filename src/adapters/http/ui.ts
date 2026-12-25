// Serving the built UI (`adapters/http/ui.ts`): static files from BRAIN_WEB_DIR
// (`web/dist`) and index.html for every app URL. No logic and no data access: the UI
// uses REST only. Security headers: CSP, nosniff, no framing.
// The secret sender page `/secrets/:id` (design §6) is a separate bundle (`secrets.html`) with a strict CSP of its own.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { sendCode } from './envelope.js';

/** CSP: no external images, scripts, styles or frames are loaded. */
export const UI_CSP = "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

/** URLs that do not belong to the UI: index.html is not served for them. */
const RESERVED = /^\/(api|mcp|mcpl)(\/|$)|^\/(healthz|agents\.md|llms\.txt|openapi\.json|inbox-poll\.sh)$|^\/\.well-known\//;

/** `/secrets/<channel id>`: 128 random bits, base64url. */
const SECRET_PAGE_RE = /^\/secrets\/[A-Za-z0-9_-]{22}$/;
/** The only ops the sender page calls. */
const SECRET_PAGE_OPS = ['secret_get', 'secret_send', 'secret_cancel'];

export interface SecretPage {
  /** secrets.html with SRI `integrity` on its script and stylesheet. */
  html: string;
  csp: string;
}

const sri = (file: string): string => `sha384-${createHash('sha384').update(fs.readFileSync(file)).digest('base64')}`;

/**
 * The sender page from the built `secrets.html`, found at startup: exactly one module script and at most one stylesheet,
 * both built files under /assets/, and nothing else that loads or runs code (no inline script or style, no other link).
 * Its CSP allows only those two files (by URL, and the tags carry SRI), only the secret ops for fetch, and enforces
 * Trusted Types with no policy (the page has no HTML sinks). `null` when the file is missing or not of that shape.
 */
export function loadSecretPage(root: string, origin: string): SecretPage | null {
  let html: string;
  try {
    html = fs.readFileSync(path.join(root, 'secrets.html'), 'utf8');
  } catch {
    return null;
  }
  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)];
  const links = [...html.matchAll(/<link\b[^>]*>/gi)];
  if (scripts.length !== 1 || links.length > 1 || /<style\b/i.test(html) || /\bintegrity=/i.test(html)) return null;
  const script = /^<script type="module" crossorigin src="(\/assets\/[\w.-]+\.js)"><\/script>/.exec(html.slice(scripts[0]!.index));
  const link = links[0] ? /^<link rel="stylesheet" crossorigin href="(\/assets\/[\w.-]+\.css)">/.exec(html.slice(links[0].index)) : null;
  if (!script || (links[0] && !link)) return null;
  const files = [script[1]!, ...(link ? [link[1]!] : [])].map((u) => resolveStatic(root, u));
  if (files.some((f) => f === null)) return null;
  const [js, css] = files as string[];
  let out = html.replace('<script type="module" crossorigin', `<script type="module" crossorigin integrity="${sri(js!)}"`);
  if (css) out = out.replace('<link rel="stylesheet" crossorigin', `<link rel="stylesheet" crossorigin integrity="${sri(css)}"`);
  const csp = [
    "default-src 'none'",
    `script-src ${origin}${script[1]}`,
    `style-src ${link ? `${origin}${link[1]}` : "'none'"}`,
    `connect-src ${SECRET_PAGE_OPS.map((op) => `${origin}/api/v1/ops/${op}`).join(' ')}`,
    "img-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ].join('; ');
  return { html: out, csp };
}

function secure(reply: FastifyReply): FastifyReply {
  return reply
    .header('content-security-policy', UI_CSP)
    .header('x-content-type-options', 'nosniff')
    .header('x-frame-options', 'DENY')
    .header('referrer-policy', 'no-referrer');
}

/** A file inside the UI directory, or `null` (escape from the directory, hidden names, no file). */
export function resolveStatic(dir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segs = decoded.split('/').filter((s) => s !== '');
  if (segs.length === 0 || segs.some((s) => s === '..' || s.startsWith('.'))) return null;
  const file = path.resolve(dir, ...segs);
  if (!file.startsWith(dir + path.sep)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

/**
  * Registers the UI if the directory has a built index.html. Otherwise does nothing:
  * the server works as before (REST, MCP), and a hint is logged.
 */
export function registerUi(app: FastifyInstance, dir: string | null, origin: string): boolean {
  if (dir === null) return false;
  const root = path.resolve(dir);
  const indexFile = path.join(root, 'index.html');
  if (!fs.existsSync(indexFile)) {
    app.log.info({ dir: root }, 'UI is not built (npm run build:web); serving the API only');
    return false;
  }
  const secretPage = loadSecretPage(root, origin);
  if (!secretPage) app.log.warn({ dir: root }, 'UI has no usable secrets.html (npm run build:web); /secrets/* answers 404');

  app.get('/*', async (req, reply) => {
    const urlPath = req.url.split('?')[0] ?? '/';
    if (RESERVED.test(urlPath)) return sendCode(reply, 'not_found');
    // The sender page: only under its own URL and headers, never as a plain file under the app's CSP.
    if (urlPath === '/secrets.html') return sendCode(reply, 'not_found');
    if (urlPath.startsWith('/secrets/')) {
      // A malformed link gets the same page (it finds no channel id and says the link does not work); API clients get JSON.
      const known = SECRET_PAGE_RE.test(urlPath);
      if (!secretPage || !(known || /\btext\/html\b/i.test(req.headers.accept ?? ''))) return sendCode(reply, 'not_found');
      return reply
        .code(known ? 200 : 404)
        .header('content-type', TYPES['.html']!)
        .header('content-security-policy', secretPage.csp)
        .header('x-content-type-options', 'nosniff')
        .header('x-frame-options', 'DENY')
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'no-store')
        .send(secretPage.html);
    }
    // Built files (`/assets/*` with a hash in the name, favicon and the like).
    if (urlPath !== '/' && urlPath !== '/index.html') {
      const file = resolveStatic(root, urlPath);
      if (file) {
        const ext = path.extname(file).toLowerCase();
        const immutable = urlPath.startsWith('/assets/');
        return secure(reply)
          .code(200)
          .header('content-type', TYPES[ext] ?? 'application/octet-stream')
          .header('cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache')
          .send(fs.createReadStream(file));
      }
      // A missing built file is an honest 404, not index.html.
      if (urlPath.startsWith('/assets/')) return sendCode(reply, 'not_found');
    }
    // App URL (`/`, `/s/…`, `/search`): the UI does its own routing.
    return secure(reply).code(200).header('content-type', TYPES['.html']!).header('cache-control', 'no-cache').send(fs.createReadStream(indexFile));
  });
  return true;
}
