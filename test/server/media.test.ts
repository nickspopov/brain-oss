// Media serving (contract 1.26, design media.md rev 2): doc_media, raw?inline=1 with the header policy, Range and HEAD,
// and the Astra R1 blocker 1 cases: the type of an inline answer comes only from the bytes of the requested revision,
// read from offset 0, never from a stored MIME (current document, import manifest).
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tarPack } from '../../src/core/export/tar.js';
import { sha256 } from '../../src/core/content.js';
import type { WriteResult } from '../helpers/api.js';
import { plainArchive, untarBytes } from '../helpers/archive.js';
import { buildWorld, RANDOM_ID, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const png = (w: number, h: number, tail = Buffer.alloc(16)) =>
  Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), u32(w), u32(h), Buffer.from('0806000000', 'hex'), tail]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const WEBM = Buffer.from('1a45dfa38b428681014282847765626d1f43b675', 'hex'); // EBML header, DocType "webm"
const STATIC_HTML = '<!doctype html>\n<html><head><title>acme report</title></head><body><p>Quarterly numbers</p></body></html>\n';
const ACTIVE_HTML = '<!doctype html>\n<html><body><script>fetch("/api/v1/ops/whoami")</script></body></html>\n';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n';

const SANDBOX_CSP = (ancestors: string) =>
  `sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors ${ancestors}`;
const PDF_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const ATTACHMENT_CSP = "default-src 'none'; sandbox";

interface Answer {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function setup(env: Record<string, string> = {}) {
  const s = {} as { h: Harness; w: World };
  beforeEach(async () => {
    s.h = await startHarness({ env });
    s.w = buildWorld(s.h, 'rest');
  });
  afterEach(async () => {
    // One audit row per request of every byte route, Range, HEAD and 416 included.
    expect(s.h.auditedCalls()).toBe(s.h.opCalls());
    await s.h.close();
  });
  return s;
}

function helpers(s: { h: Harness; w: World }) {
  async function get(token: string | undefined, url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Answer> {
    const res = await fetch(`${s.h.url}${url}`, { method, redirect: 'manual', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: Buffer.from(await res.arrayBuffer()) };
  }
  async function put(path: string, body: Buffer | string, expectedRev?: number): Promise<string> {
    const input = typeof body === 'string' ? { content: body } : { content_base64: body.toString('base64') };
    const r = await s.w.client('alice-helper').call<WriteResult>('write', { space: 'shared', path, ...input, message: 'm', ...(expectedRev !== undefined ? { expected_rev: expectedRev } : {}) });
    return r.doc!.id;
  }
  const reader = () => s.w.tokens.alphabot;
  const media = async (id: string, rev?: number) => {
    const a = await get(reader(), `/api/v1/docs/${id}/media${rev ? `?rev=${rev}` : ''}`);
    expect(a.status, a.body.toString()).toBe(200);
    return (JSON.parse(a.body.toString()) as { ok: true; result: Record<string, unknown> }).result;
  };
  const raw = (id: string, query = '', headers: Record<string, string> = {}, method = 'GET') => get(reader(), `/api/v1/docs/${id}/raw${query}`, headers, method);
  return { get, put, media, raw, reader };
}

/** Only the headers the policy decides (fetch adds date, connection, keep-alive). */
const POLICY_KEYS = [
  'content-type',
  'content-disposition',
  'x-content-type-options',
  'content-security-policy',
  'cache-control',
  'cross-origin-resource-policy',
  'referrer-policy',
  'accept-ranges',
  'etag',
  'content-length',
  'content-range',
];
const policy = (a: Answer) => Object.fromEntries(Object.entries(a.headers).filter(([k]) => POLICY_KEYS.includes(k)));

describe('media serving, BRAIN_PDF_INLINE off (default)', () => {
  const s = setup();
  const { put, media, raw } = helpers(s);

  it('doc_media and raw?inline=1 per class; html, svg and video only sandboxed; pdf and active html stay attachments', async () => {
    const ids = {
      png: await put('m/pic.png', png(2, 3)),
      svg: await put('m/icon.svg', SVG),
      webm: await put('m/clip.webm', WEBM),
      html: await put('m/report.html', STATIC_HTML),
      active: await put('m/active.html', ACTIVE_HTML),
      pdf: await put('m/doc.pdf', PDF),
      md: await put('m/notes.md', '# Notes\n'),
    };
    const expected: Record<keyof typeof ids, { class: string; mime: string; inline: boolean; type?: string; csp?: string }> = {
      png: { class: 'image', mime: 'image/png', inline: true, type: 'image/png', csp: SANDBOX_CSP("'none'") },
      svg: { class: 'svg', mime: 'image/svg+xml', inline: true, type: 'image/svg+xml', csp: SANDBOX_CSP("'none'") },
      webm: { class: 'video', mime: 'video/webm', inline: true, type: 'video/webm', csp: SANDBOX_CSP("'none'") },
      html: { class: 'html', mime: 'text/html', inline: true, type: 'text/html; charset=utf-8', csp: SANDBOX_CSP("'self'") },
      active: { class: 'html_active', mime: 'text/html', inline: false },
      pdf: { class: 'pdf', mime: 'application/pdf', inline: false },
      md: { class: 'none', mime: 'text/markdown', inline: false },
    };
    for (const [k, id] of Object.entries(ids) as [keyof typeof ids, string][]) {
      const e = expected[k];
      const m = await media(id);
      expect(m, k).toMatchObject({ doc_id: id, rev: 1, class: e.class, mime: e.mime, inline: e.inline });
      expect(typeof m.hash, k).toBe('string');
      const inlineAnswer = await raw(id, '?inline=1');
      const plain = await raw(id);
      expect(inlineAnswer.status, k).toBe(200);
      expect(inlineAnswer.body.equals(plain.body), k).toBe(true);
      expect(inlineAnswer.headers.etag, k).toBe(`"${m.hash as string}"`);
      if (e.inline) {
        const name = (await s.w.client('alphabot').call<{ doc: { path: string } }>('read', { id, format: 'meta' })).doc.path.split('/').pop()!;
        expect(policy(inlineAnswer), k).toEqual({
          'content-type': e.type,
          'content-disposition': `inline; filename="${name}"; filename*=UTF-8''${name}`,
          'x-content-type-options': 'nosniff',
          'content-security-policy': e.csp,
          'cache-control': 'private, no-store',
          'cross-origin-resource-policy': 'same-origin',
          'referrer-policy': 'no-referrer',
          'accept-ranges': 'bytes',
          etag: `"${m.hash as string}"`,
          'content-length': String(plain.body.length),
        });
      } else {
        // Not an inline class: exactly the attachment answer of a request without the flag.
        expect(policy(inlineAnswer), k).toEqual(policy(plain));
      }
      // Without the flag: the attachment answer as before 1.26, plus accept-ranges and etag.
      expect(Object.keys(policy(plain)).sort(), k).toEqual(['accept-ranges', 'cache-control', 'content-disposition', 'content-length', 'content-security-policy', 'content-type', 'etag', 'x-content-type-options']);
      expect(plain.headers['content-disposition'], k).toMatch(/^attachment; /);
      expect(plain.headers['content-security-policy'], k).toBe(ATTACHMENT_CSP);
      expect(plain.headers['x-content-type-options'], k).toBe('nosniff');
      expect(plain.headers['cache-control'], k).toBe('private, no-store');
    }
    expect((await raw(ids.png)).headers['content-type']).toBe('image/png');
    expect((await raw(ids.md)).headers['content-type']).toBe('text/markdown; charset=utf-8');
    // A malformed flag is invalid input (audited), not silently inline.
    expect((await raw(ids.png, '?inline=yes')).status).toBe(400);
  });

  it('doc_media: purged revision is purged, a bad rev is invalid, missing is not_found', async () => {
    const id = await put('m/p.png', png(1, 1));
    await put('m/p.png', png(2, 2), 1);
    await s.w.client('alice').call('admin_purge', { id, revs: [1], reason: 'test' });
    const { get } = helpers(s);
    expect((await get(s.w.tokens.alphabot, `/api/v1/docs/${id}/media?rev=1`)).status).toBe(410);
    expect((await get(s.w.tokens.alphabot, `/api/v1/docs/${id}/media?rev=x`)).status).toBe(400);
    expect((await get(s.w.tokens.alphabot, `/api/v1/docs/${RANDOM_ID}/media`)).status).toBe(404);
    expect(await media(id, 2)).toMatchObject({ rev: 2, class: 'image', width: 2, height: 2 });
  });

  it('new uploads store the classified MIME as display metadata', async () => {
    const r = await s.w.client('alice-helper').call<WriteResult>('write', { space: 'shared', path: 'm/clip.webm', content_base64: WEBM.toString('base64'), message: 'm' });
    expect(r.doc!.mime).toBe('video/webm');
  });
});

describe('media serving, BRAIN_PDF_INLINE=1', () => {
  const s = setup({ BRAIN_PDF_INLINE: '1' });
  const { get, put, media, raw } = helpers(s);

  it('pdf is inline without sandbox only with the flag; frame-ancestors none', async () => {
    const id = await put('m/doc.pdf', PDF);
    expect(await media(id)).toMatchObject({ class: 'pdf', inline: true });
    const a = await raw(id, '?inline=1');
    expect(a.headers['content-type']).toBe('application/pdf');
    expect(a.headers['content-disposition']).toMatch(/^inline; /);
    expect(a.headers['content-security-policy']).toBe(PDF_CSP);
  });

  it('blocker 1: an old revision is served as its own bytes after the file was replaced by a PDF / by HTML', async () => {
    // rev 1 PNG, rev 2 PDF: the head's stored MIME is application/pdf, rev 1 stays a sandboxed PNG.
    const bin = await put('m/asset.bin', png(5, 7));
    await put('m/asset.bin', PDF, 1);
    expect((await s.w.client('alphabot').call<{ doc: { mime: string } }>('read', { id: bin, format: 'meta' })).doc.mime).toBe('application/pdf');
    expect(await media(bin, 1)).toMatchObject({ rev: 1, class: 'image', mime: 'image/png', width: 5, height: 7 });
    const old = await raw(bin, '?rev=1&inline=1');
    expect(old.headers['content-type']).toBe('image/png');
    expect(old.headers['content-security-policy']).toBe(SANDBOX_CSP("'none'"));
    expect(old.body.equals(png(5, 7))).toBe(true);
    const head = await raw(bin, '?rev=2&inline=1');
    expect(head.headers['content-security-policy']).toBe(PDF_CSP);
    // The attachment answer of rev 1 is typed by rev 1's bytes too, not by the head's stored application/pdf.
    const oldAttachment = await raw(bin, '?rev=1');
    expect(oldAttachment.headers['content-type']).toBe('image/png');
    expect(oldAttachment.headers['content-disposition']).toMatch(/^attachment; /);

    // rev 1 static HTML, rev 2 scripted, rev 3 PNG bytes: each answer follows its own revision.
    const page = await put('m/page.html', Buffer.from(STATIC_HTML));
    await put('m/page.html', Buffer.from(ACTIVE_HTML), 1);
    await put('m/page.html', png(3, 3), 2);
    expect((await media(page, 1)).class).toBe('html');
    expect((await media(page, 2)).class).toBe('html_active');
    expect((await media(page, 3)).class).toBe('none');
    expect((await raw(page, '?rev=1&inline=1')).headers['content-security-policy']).toBe(SANDBOX_CSP("'self'"));
    for (const rev of [2, 3]) {
      const a = await raw(page, `?rev=${rev}&inline=1`);
      expect(a.headers['content-disposition'], `rev ${rev}`).toMatch(/^attachment; /);
      expect(a.headers['content-security-policy'], `rev ${rev}`).toBe(ATTACHMENT_CSP);
    }
  });

  it('blocker 1: an imported manifest saying application/pdf over PNG and HTML bytes is not trusted', async () => {
    const bodies: Record<string, Buffer> = { 'pic.png': png(4, 4), 'page.html': Buffer.from(STATIC_HTML), 'x.bin': Buffer.from(ACTIVE_HTML) };
    // A head-mode archive of file documents, every manifest entry claiming application/pdf.
    const files = untarBytes(await plainArchive(Object.fromEntries(Object.keys(bodies).map((p) => [p, 'placeholder']))));
    const manifest = JSON.parse(files.get('brain-export/manifest.json')!.toString()) as {
      documents: { path: string; kind: string; mime: string; revisions: { content_hash: string; size: number }[] }[];
    };
    for (const d of manifest.documents) {
      const b = bodies[d.path]!;
      Object.assign(d, { kind: 'file', mime: 'application/pdf' });
      Object.assign(d.revisions[0]!, { content_hash: sha256(b), size: b.length });
      files.set(`brain-export/tree/${d.path}`, b);
    }
    files.set('brain-export/manifest.json', Buffer.from(JSON.stringify(manifest)));
    const archive = zlib.gzipSync(tarPack([...files].map(([name, data]) => ({ name, data, mtime: 0 }))));
    const imp = await fetch(`${s.h.url}/api/v1/import?space=imp&mode=restore`, { method: 'POST', headers: { authorization: `Bearer ${s.w.tokens.alice}` }, body: archive });
    expect(imp.status, await imp.clone().text()).toBe(200);
    const alice = s.w.tokens.alice;
    const idOf = async (path: string) => (await s.w.client('alice').call<{ doc: { id: string; mime: string } }>('read', { space: 'imp', path, format: 'meta' })).doc;
    const want = { 'pic.png': ['image', 'image/png', SANDBOX_CSP("'none'")], 'page.html': ['html', 'text/html; charset=utf-8', SANDBOX_CSP("'self'")], 'x.bin': ['none', 'application/octet-stream', ATTACHMENT_CSP] } as const;
    for (const [path, [cls, type, csp]] of Object.entries(want)) {
      const doc = await idOf(path);
      expect(doc.mime, path).toBe('application/pdf'); // display metadata as imported
      const m = await get(alice, `/api/v1/docs/${doc.id}/media`);
      expect((JSON.parse(m.body.toString()) as { result: { class: string } }).result.class, path).toBe(cls);
      const a = await get(alice, `/api/v1/docs/${doc.id}/raw?inline=1`);
      expect(a.headers['content-type'], path).toBe(type);
      expect(a.headers['content-security-policy'], path).toBe(csp);
    }
  });

  it('Range: one span is 206 and classified from offset 0 of the revision; 416; multi-range and If-Range mismatch are full', async () => {
    // PNG at offset 0 with "%PDF-" further in: a range starting at the PDF marker is still a sandboxed PNG.
    const bytes = png(8, 8, Buffer.concat([Buffer.alloc(24), PDF]));
    const at = bytes.indexOf('%PDF-');
    const id = await put('m/poly.bin', bytes);
    const m = await media(id);
    const tag = `"${m.hash as string}"`;
    const part = await raw(id, '?inline=1', { range: `bytes=${at}-` });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes ${at}-${bytes.length - 1}/${bytes.length}`);
    expect(part.headers['content-type']).toBe('image/png');
    expect(part.headers['content-security-policy']).toBe(SANDBOX_CSP("'none'"));
    expect(part.headers['content-length']).toBe(String(bytes.length - at));
    expect(part.body.equals(bytes.subarray(at))).toBe(true);
    const suffix = await raw(id, '', { range: 'bytes=-10' });
    expect(suffix.status).toBe(206);
    expect(suffix.body.equals(bytes.subarray(bytes.length - 10))).toBe(true);
    expect(suffix.headers['content-disposition']).toMatch(/^attachment; /);
    const none = await raw(id, '?inline=1', { range: `bytes=${bytes.length}-` });
    expect(none.status).toBe(416);
    expect(none.headers['content-range']).toBe(`bytes */${bytes.length}`);
    expect(none.body.length).toBe(0);
    for (const range of ['bytes=0-1,4-5', 'bytes=5-1', 'lines=1-2']) {
      const full = await raw(id, '', { range });
      expect(full.status, range).toBe(200);
      expect(full.body.equals(bytes), range).toBe(true);
    }
    expect((await raw(id, '', { range: 'bytes=0-3', 'if-range': '"stale"' })).status).toBe(200);
    const matched = await raw(id, '', { range: 'bytes=0-3', 'if-range': tag });
    expect(matched.status).toBe(206);
    expect(matched.body.equals(bytes.subarray(0, 4))).toBe(true);
    // Inline text blobs too (an HTML text document).
    const html = await put('m/r.html', STATIC_HTML);
    const t = await raw(html, '?inline=1', { range: 'bytes=0-8' });
    expect({ status: t.status, body: t.body.toString(), type: t.headers['content-type'] }).toEqual({ status: 206, body: '<!doctype', type: 'text/html; charset=utf-8' });
    // Audit: one row per request; partial answers say so.
    const rows = s.h.core.db.prepare("SELECT outcome, detail FROM audit WHERE op = 'doc_raw' AND doc_id = ? ORDER BY id").all(id) as { outcome: string; detail: string }[];
    const ranges = rows.map((r) => (JSON.parse(r.detail) as { range?: unknown }).range ?? null);
    expect(rows.every((r) => r.outcome === 'ok')).toBe(true);
    expect(ranges).toEqual([true, true, 'unsatisfiable', null, null, null, null, true]);
  });

  it('HEAD: the same headers and Content-Length, no body; read marks only for a full GET of the head', async () => {
    const id = await put('m/h.png', png(6, 6));
    const reads = () => (s.h.core.db.prepare('SELECT read_count AS n FROM documents WHERE id = ?').get(id) as { n: number }).n;
    const before = reads();
    const head = await raw(id, '?inline=1', {}, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    expect(head.headers['content-length']).toBe(String(png(6, 6).length));
    expect(head.headers['content-type']).toBe('image/png');
    expect(head.headers['content-security-policy']).toBe(SANDBOX_CSP("'none'"));
    await raw(id, '', { range: 'bytes=0-3' });
    await raw(id, '', { range: 'bytes=999-' });
    expect(reads()).toBe(before);
    await raw(id);
    expect(reads()).toBe(before + 1);
    const rows = s.h.core.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE op = 'doc_raw' AND doc_id = ?").get(id) as { n: number };
    expect(rows.n).toBe(4);
  });

  it('Range, HEAD and 416 come after authentication and authorization: hidden is missing, nothing else answers', async () => {
    const id = await put('m/a.png', png(2, 2));
    const hidden = await s.w.client('betabot').call<WriteResult>('write', { space: 'proj-beta', path: 'b.png', content_base64: png(9, 9).toString('base64'), message: 'b' });
    const hid = hidden.doc!.id;
    for (const [headers, method] of [[{ range: 'bytes=0-0' }, 'GET'], [{ range: 'bytes=99999-' }, 'GET'], [{}, 'HEAD']] as const) {
      const anon = await get(undefined, `/api/v1/docs/${id}/raw?inline=1`, headers, method);
      expect(anon.status, `${method} ${JSON.stringify(headers)}`).toBe(401);
      expect(anon.headers['content-range']).toBeUndefined();
      expect(anon.headers.etag).toBeUndefined();
      const a = await get(s.w.tokens.alphabot, `/api/v1/docs/${hid}/raw?inline=1`, headers, method);
      const b = await get(s.w.tokens.alphabot, `/api/v1/docs/${RANDOM_ID}/raw?inline=1`, headers, method);
      expect({ status: a.status, body: a.body.toString(), type: a.headers['content-type'], len: a.headers['content-length'] }).toEqual({
        status: b.status,
        body: b.body.toString(),
        type: b.headers['content-type'],
        len: b.headers['content-length'],
      });
      expect(a.status).toBe(404);
      expect(a.headers.etag).toBeUndefined();
    }
    const refused = s.h.core.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE op = 'doc_raw' AND outcome = 'not_found' AND principal_id = ?").get(s.w.principals.alphabot.id) as { n: number };
    expect(refused.n).toBe(6);
  });
});
