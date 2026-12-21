// Media classification of one revision's bytes (contract 1.26). Uploaded bytes are untrusted: what a body may be shown
// as inline is decided here, from the bytes at offset 0 of that exact revision, never from a stored `mime` (current
// document, import manifest, history). The path extension only narrows. Anything ambiguous is `none` (download).
import { sniffMime, textMime } from './content.js';

export const MEDIA_CLASSES = ['image', 'svg', 'video', 'html', 'html_active', 'pdf', 'none'] as const;
export type MediaClass = (typeof MEDIA_CLASSES)[number];

export interface Classification {
  class: MediaClass;
  mime: string;
  width?: number;
  height?: number;
}

/** Bytes read from offset 0 for signatures and image headers (a JPEG's SOF can sit behind large EXIF/ICC segments). */
export const SNIFF_BYTES = 256 * 1024;
/** HTML and SVG are scanned whole, so they are inline only up to this size. */
export const MARKUP_MAX_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 16384;
const MAX_PIXELS = 40_000_000;

type ExtClass = 'html' | 'svg' | 'image' | 'video' | 'pdf' | 'other';

function extClass(path: string): ExtClass {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'svg') return 'svg';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'image';
  if (['mp4', 'm4v', 'webm'].includes(ext)) return 'video';
  if (ext === 'pdf') return 'pdf';
  return 'other';
}

/** How many bytes from offset 0 `classify` needs for a body of `size` bytes at `path`. */
export function prefixLength(path: string, size: number): number {
  const e = extClass(path);
  return Math.min(size, e === 'html' || e === 'svg' ? MARKUP_MAX_BYTES : SNIFF_BYTES);
}

const ascii = (b: Uint8Array, at: number, len: number): string => String.fromCharCode(...b.subarray(at, at + len));
const u16be = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const u16le = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, at: number): number => u16le(b, at) | ((b[at + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, at: number): number => u16be(b, at) * 65536 + u16be(b, at + 2);

type Dims = { mime: string; width: number; height: number } | null;

function pngDims(b: Uint8Array): Dims {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || !sig.every((x, i) => b[i] === x) || ascii(b, 12, 4) !== 'IHDR') return null;
  return { mime: 'image/png', width: u32be(b, 16), height: u32be(b, 20) };
}

function gifDims(b: Uint8Array): Dims {
  const head = ascii(b, 0, 6);
  if (b.length < 10 || (head !== 'GIF87a' && head !== 'GIF89a')) return null;
  return { mime: 'image/gif', width: u16le(b, 6), height: u16le(b, 8) };
}

function webpDims(b: Uint8Array): Dims {
  if (b.length < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null;
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8 ') {
    // Key frame: start code 9d 01 2a, then 14-bit width and height.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { mime: 'image/webp', width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24);
    return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') return { mime: 'image/webp', width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  return null;
}

function jpegDims(b: Uint8Array): Dims {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    let marker = b[i + 1] ?? 0;
    // Fill bytes before a marker.
    while (marker === 0xff && i + 2 < b.length) {
      i++;
      marker = b[i + 1] ?? 0;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI or start of scan before any frame header
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    const len = u16be(b, i + 2);
    if (len < 2) return null;
    // SOF0..SOF15 except DHT (c4), JPG (c8) and DAC (cc).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > b.length) return null;
      return { mime: 'image/jpeg', width: u16be(b, i + 7), height: u16be(b, i + 5) };
    }
    i += 2 + len;
  }
  return null;
}

function image(b: Uint8Array): Classification | null {
  const d = pngDims(b) ?? gifDims(b) ?? webpDims(b) ?? jpegDims(b);
  if (!d) return null;
  if (d.width < 1 || d.height < 1 || d.width > MAX_SIDE || d.height > MAX_SIDE || d.width * d.height > MAX_PIXELS) return null;
  return { class: 'image', mime: d.mime, width: d.width, height: d.height };
}

const MP4_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash']);

/** EBML variable-length integer at `at`: value (marker bit removed unless `keepMarker`) and length. */
function vint(b: Uint8Array, at: number, keepMarker: boolean): { value: number; len: number } | null {
  const first = b[at];
  if (first === undefined || first === 0) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || at + len > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> len);
  for (let k = 1; k < len; k++) value = value * 256 + (b[at + k] ?? 0);
  return { value, len };
}

function video(b: Uint8Array): Classification | null {
  if (b.length >= 12 && ascii(b, 4, 4) === 'ftyp' && MP4_BRANDS.has(ascii(b, 8, 4))) return { class: 'video', mime: 'video/mp4' };
  if (b[0] !== 0x1a || b[1] !== 0x45 || b[2] !== 0xdf || b[3] !== 0xa3) return null;
  const size = vint(b, 4, false);
  if (!size) return null;
  let i = 4 + size.len;
  const end = Math.min(b.length, i + size.value);
  while (i < end) {
    const id = vint(b, i, true);
    if (!id) return null;
    const len = vint(b, i + id.len, false);
    if (!len) return null;
    const data = i + id.len + len.len;
    if (id.value === 0x4282) return ascii(b, data, len.value) === 'webm' ? { class: 'video', mime: 'video/webm' } : null;
    i = data + len.value;
  }
  return null;
}

/** Text of a markup body, or null when it is not valid UTF-8, contains NUL or is too large to scan whole. */
function markupText(b: Uint8Array, size: number): string | null {
  if (size > MARKUP_MAX_BYTES || b.length < size) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return null;
  }
  return text.includes('\0') ? null : text.replace(/^\uFEFF/, '');
}

/** Position after leading whitespace and comments (and, for XML, the prolog and a doctype without an internal subset). */
function skipProlog(t: string, xml: boolean): number {
  let i = 0;
  for (;;) {
    while (i < t.length && /\s/.test(t[i]!)) i++;
    if (t.startsWith('<!--', i)) {
      const e = t.indexOf('-->', i + 4);
      if (e === -1) return -1;
      i = e + 3;
    } else if (xml && t.startsWith('<?xml', i)) {
      const e = t.indexOf('?>', i);
      if (e === -1) return -1;
      i = e + 2;
    } else if (xml && /^<!doctype\s/i.test(t.slice(i, i + 10))) {
      const e = t.indexOf('>', i);
      // An internal subset (entity declarations) is not worth parsing: such a file is downloaded.
      if (e === -1 || t.slice(i, e).includes('[')) return -1;
      i = e + 1;
    } else {
      return i;
    }
  }
}

function svg(t: string): boolean {
  const i = skipProlog(t, true);
  return i !== -1 && /^<svg[\s>/]/.test(t.slice(i, i + 5));
}

/** Markup that can run script, submit, embed or redirect: such HTML is only downloaded. */
const ACTIVE_HTML = [/<script/i, /[\s"'/]on[a-z0-9_-]*\s*=/i, /javascript:/i, /<(iframe|object|embed|form)/i, /<meta[^>]*http-equiv/i];

function html(t: string): MediaClass | null {
  const i = skipProlog(t, false);
  if (i === -1 || !/^<(!doctype\s+html|html|head|body)[\s>/]/i.test(t.slice(i, i + 15))) return null;
  return ACTIVE_HTML.some((re) => re.test(t)) ? 'html_active' : 'html';
}

/**
 * Class of a body from its first bytes (`head`, at least `prefixLength(path, size)` of them) and its total size.
 * Images, video and PDF only for files; SVG and HTML for files and text documents.
 */
export function classify(head: Uint8Array, size: number, path: string, kind: 'text' | 'file'): Classification {
  const ext = extClass(path);
  const fallback: Classification = { class: 'none', mime: kind === 'text' ? textMime(path) : sniffMime(head) };
  if (ext === 'html' || ext === 'svg') {
    const t = markupText(head, size);
    if (t === null) return fallback;
    if (ext === 'svg') return svg(t) ? { class: 'svg', mime: 'image/svg+xml' } : fallback;
    const c = html(t);
    return c ? { class: c, mime: 'text/html' } : fallback;
  }
  if (kind !== 'file') return fallback;
  if (ext === 'image' || ext === 'other') {
    const c = image(head);
    if (c) return c;
  }
  if (ext === 'video' || ext === 'other') {
    const c = video(head);
    if (c) return c;
  }
  if ((ext === 'pdf' || ext === 'other') && ascii(head, 0, 5) === '%PDF-') return { class: 'pdf', mime: 'application/pdf' };
  return fallback;
}

// --- cache ----------------------------------------------------------------------------------------------------------

const CACHE_MAX = 2000;
const cache = new Map<string, Classification>();

/**
 * `classify` memoised by content hash, extension class and kind (all it depends on besides the bytes): the bytes behind
 * a hash never change. A small LRU: a hit moves the key to the end, the oldest goes first.
 */
export function classifyCached(hash: string, size: number, path: string, kind: 'text' | 'file', readHead: (n: number) => Buffer): Classification {
  const key = `${hash}:${extClass(path)}:${kind}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const c = classify(readHead(prefixLength(path, size)), size, path, kind);
  cache.set(key, c);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return c;
}

export function mediaCacheSize(): number {
  return cache.size;
}

// --- serving policy -------------------------------------------------------------------------------------------------

/** Whether a class is ever served inline; PDF only with BRAIN_PDF_INLINE. */
export function inlineAllowed(c: MediaClass, pdfInline: boolean): boolean {
  return c === 'image' || c === 'svg' || c === 'video' || c === 'html' || (c === 'pdf' && pdfInline);
}

/** `filename*` per RFC 5987 and an ASCII fallback without quotes and control characters. */
export function contentDisposition(type: 'attachment' | 'inline', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

const INLINE_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src 'self'; form-action 'none'; base-uri 'none'";

export interface PolicyInput {
  media: Classification;
  /** The request asked for inline (`inline=1`). */
  inline: boolean;
  pdfInline: boolean;
  filename: string;
  /** Content-Type of the attachment answer (the stored MIME: harmless as an attachment with nosniff and sandbox). */
  attachmentType: string;
}

/**
 * Response headers of a document body, one pure function of the class: type, disposition and CSP are derived together,
 * so no stored value can pair an inline disposition with another class's type. Inline html, svg and video always carry
 * `sandbox` (opaque origin, no script); only PDF behind BRAIN_PDF_INLINE goes without it (browser viewers refuse it).
 * A class that is not inline, or no `inline` flag, gives today's attachment answer.
 */
export function bodyHeaders(p: PolicyInput): { inline: boolean; headers: Record<string, string> } {
  const c = p.media.class;
  if (!p.inline || !inlineAllowed(c, p.pdfInline)) {
    return {
      inline: false,
      headers: {
        'content-type': p.attachmentType,
        'content-disposition': contentDisposition('attachment', p.filename),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'private, no-store',
      },
    };
  }
  const csp = c === 'pdf' ? `${INLINE_CSP}; frame-ancestors 'none'` : `sandbox; ${INLINE_CSP}; frame-ancestors ${c === 'html' ? "'self'" : "'none'"}`;
  return {
    inline: true,
    headers: {
      'content-type': c === 'html' ? 'text/html; charset=utf-8' : p.media.mime,
      'content-disposition': contentDisposition('inline', p.filename),
      'x-content-type-options': 'nosniff',
      'content-security-policy': csp,
      'cache-control': 'private, no-store',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
    },
  };
}

// --- Range ------------------------------------------------------------------------------------------------------------

export type RangeResult = { start: number; end: number } | 'unsatisfiable' | undefined;

/**
 * One `Range: bytes=a-b | a- | -n` against a body of `size` bytes: the inclusive span, `unsatisfiable` (416), or
 * `undefined` for a full answer (no header, multi-range, anything malformed, or `If-Range` not our ETag).
 */
export function parseRange(header: string | undefined, ifRange: string | undefined, size: number, etag: string): RangeResult {
  if (header === undefined) return undefined;
  if (ifRange !== undefined && ifRange !== etag) return undefined;
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return undefined;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? Infinity : Number(m[2]);
  if (end < start) return undefined;
  if (start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}
