// Media classification and the inline header policy (design media.md rev 2): pure functions, table-tested.
import { describe, expect, it } from 'vitest';
import { bodyHeaders, classify, classifyCached, inlineAllowed, MARKUP_MAX_BYTES, MEDIA_CLASSES, mediaCacheSize, parseRange, type Classification } from '../../src/core/media.js';

const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const le16 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255]);
const le24 = (n: number) => Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255]);
const be16 = (n: number) => Buffer.from([(n >> 8) & 255, n & 255]);

export const png = (w: number, h: number) =>
  Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), u32(w), u32(h), Buffer.from('0806000000', 'hex'), Buffer.alloc(16)]);
const gif = (w: number, h: number) => Buffer.concat([Buffer.from('GIF89a'), le16(w), le16(h), Buffer.alloc(8)]);
const riff = (chunk: string, payload: Buffer) => Buffer.concat([Buffer.from('RIFF'), u32(0), Buffer.from('WEBP'), Buffer.from(chunk), u32(payload.length), payload, Buffer.alloc(8)]);
const webpLossy = (w: number, h: number) => riff('VP8 ', Buffer.concat([Buffer.from([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a]), le16(w), le16(h)]));
const webpLossless = (w: number, h: number) => {
  const bits = (w - 1) | ((h - 1) << 14);
  return riff('VP8L', Buffer.from([0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255]));
};
const webpExtended = (w: number, h: number) => riff('VP8X', Buffer.concat([Buffer.alloc(4), le24(w - 1), le24(h - 1)]));
/** A JPEG with APP1 segments of `appBytes` in total (at most 60000 each) before the frame header. */
const jpeg = (w: number, h: number, appBytes = 14, sof = 0xc0) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...Array.from({ length: Math.ceil(appBytes / 60000) }, (_, i) => {
      const n = Math.min(60000, appBytes - i * 60000);
      return Buffer.concat([Buffer.from([0xff, 0xe1]), be16(n + 2), Buffer.alloc(n)]);
    }),
    Buffer.from([0xff, 0xdb]),
    be16(4),
    Buffer.alloc(2),
    Buffer.from([0xff, sof]),
    be16(17),
    Buffer.from([8]),
    be16(h),
    be16(w),
    Buffer.alloc(12),
    Buffer.from([0xff, 0xda]),
  ]);
const mp4 = (brand: string) => Buffer.concat([u32(24), Buffer.from('ftyp'), Buffer.from(brand), Buffer.alloc(12)]);
const webm = (docType: string) => {
  const dt = Buffer.concat([Buffer.from([0x42, 0x82, 0x80 | docType.length]), Buffer.from(docType)]);
  const version = Buffer.from([0x42, 0x86, 0x81, 0x01]);
  const body = Buffer.concat([version, dt]);
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length]), body, Buffer.alloc(8)]);
};
const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

const file = (bytes: Buffer, path: string): Classification => classify(bytes, bytes.length, path, 'file');
const text = (s: string, path: string): Classification => {
  const b = Buffer.from(s, 'utf8');
  return classify(b, b.length, path, 'text');
};

describe('classify: images (signature + header dimensions within bounds)', () => {
  it.each([
    ['png', png(640, 480), 'image/png'],
    ['gif', gif(32, 16), 'image/gif'],
    ['webp VP8', webpLossy(300, 200), 'image/webp'],
    ['webp VP8L', webpLossless(300, 200), 'image/webp'],
    ['webp VP8X', webpExtended(300, 200), 'image/webp'],
    ['jpeg baseline', jpeg(300, 200), 'image/jpeg'],
    ['jpeg progressive behind 100 KB of EXIF', jpeg(300, 200, 100_000, 0xc2), 'image/jpeg'],
  ] as const)('%s', (_n, bytes, mime) => {
    const c = file(bytes, 'pics/x.img');
    expect(c).toEqual({ class: 'image', mime, width: mime === 'image/gif' ? 32 : mime === 'image/png' ? 640 : 300, height: mime === 'image/gif' ? 16 : mime === 'image/png' ? 480 : 200 });
  });

  it('unknown or out-of-bound dimensions are none', () => {
    expect(file(png(16385, 1), 'a.png').class).toBe('none');
    expect(file(png(0, 10), 'a.png').class).toBe('none');
    expect(file(png(8000, 8000), 'a.png').class).toBe('none'); // 64 MP
    expect(file(png(16384, 2441), 'a.png')).toMatchObject({ class: 'image', width: 16384, height: 2441 }); // < 40 MP
    expect(file(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'a.jpg').class).toBe('none'); // no frame header
    expect(file(jpeg(300, 200).subarray(0, 30), 'a.jpg').class).toBe('none'); // truncated before SOF
    expect(file(Buffer.from('89504e470d0a1a0a', 'hex'), 'a.png').class).toBe('none'); // no IHDR
    expect(file(Buffer.from('GIF89a'), 'a.gif').class).toBe('none');
  });
});

describe('classify: video, pdf', () => {
  it.each(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'dash'])('mp4 brand %s', (brand) => {
    expect(file(mp4(brand), 'v.mp4')).toEqual({ class: 'video', mime: 'video/mp4' });
  });
  it('webm by EBML DocType; other brands and matroska are none', () => {
    expect(file(webm('webm'), 'v.webm')).toEqual({ class: 'video', mime: 'video/webm' });
    expect(file(webm('matroska'), 'v.webm').class).toBe('none');
    expect(file(mp4('qt  '), 'v.mp4').class).toBe('none');
  });
  it('pdf only for files', () => {
    expect(file(pdf, 'd.pdf')).toEqual({ class: 'pdf', mime: 'application/pdf' });
    expect(text(pdf.toString(), 'd.pdf').class).toBe('none');
  });
});

describe('classify: svg', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
  it('root <svg after BOM, whitespace, prolog, comments and a plain doctype', () => {
    expect(text(svg, 'a.svg')).toEqual({ class: 'svg', mime: 'image/svg+xml' });
    const prolog = `\uFEFF  <?xml version="1.0"?>\n<!-- made by acme -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${svg}`;
    expect(file(Buffer.from(prolog), 'a.svg').class).toBe('svg');
  });
  it('anything else is none: other root, internal subset, NUL, invalid UTF-8, other extension, too large', () => {
    expect(text(`<html>${svg}</html>`, 'a.svg').class).toBe('none');
    expect(text(`<!DOCTYPE svg [<!ENTITY x "y">]>${svg}`, 'a.svg').class).toBe('none');
    expect(file(Buffer.from(`${svg}\0`), 'a.svg').class).toBe('none');
    expect(file(Buffer.concat([Buffer.from(svg), Buffer.from([0xc3])]), 'a.svg').class).toBe('none');
    expect(text(svg, 'a.xml').class).toBe('none');
    const big = Buffer.from(svg + ' '.repeat(MARKUP_MAX_BYTES));
    expect(file(big, 'a.svg').class).toBe('none');
  });
  it('a scripted svg is still svg: it is only ever served sandboxed (see the policy table)', () => {
    expect(text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'evil.svg').class).toBe('svg');
  });
});

describe('classify: html (static vs active)', () => {
  const page = (body: string) => `<!doctype html>\n<html><head><title>acme</title><style>p{color:red}</style></head><body>${body}</body></html>`;
  it('static html at .html/.htm, as file or text; first tag after comments', () => {
    expect(text(page('<p>Hello <a href="https://acme.example">acme</a></p><img src="data:image/png;base64,AA">'), 'r/report.html')).toEqual({ class: 'html', mime: 'text/html' });
    expect(file(Buffer.from(`\uFEFF<!-- c -->\n<HTML><body>x</body></HTML>`), 'R.HTM').class).toBe('html');
    expect(text('<head><title>t</title></head>', 'a.html').class).toBe('html');
    expect(text('<body>t</body>', 'a.html').class).toBe('html');
  });
  it.each([
    ['script', '<script>alert(1)</script>'],
    ['SCRIPT upper case', '<SCRIPT src="x.js"></SCRIPT>'],
    ['event handler', '<img src=x onerror="alert(1)">'],
    ['event handler after slash', '<img/onload=alert(1)>'],
    ['javascript: url', '<a href="JavaScript:alert(1)">x</a>'],
    ['iframe', '<iframe src="/"></iframe>'],
    ['object', '<object data="x"></object>'],
    ['embed', '<embed src="x">'],
    ['form', '<form action="/api/v1/ops/write"><button>go</button></form>'],
    ['meta refresh', '<meta http-equiv="refresh" content="0;url=https://evil.example">'],
  ])('%s → html_active', (_n, body) => {
    expect(text(page(body), 'a.html')).toEqual({ class: 'html_active', mime: 'text/html' });
  });
  it('not html: other first tag, NUL, invalid UTF-8, too large', () => {
    expect(text('hello <html><body>x</body></html>', 'a.html').class).toBe('none');
    expect(text('<div>x</div>', 'a.html').class).toBe('none');
    expect(file(Buffer.from(page('\0')), 'a.html').class).toBe('none');
    expect(file(Buffer.concat([Buffer.from(page('x')), Buffer.from([0xff])]), 'a.html').class).toBe('none');
    expect(file(Buffer.from(page(' '.repeat(MARKUP_MAX_BYTES))), 'a.html').class).toBe('none');
  });
});

describe('classify: polyglots and the extension narrowing', () => {
  const html = '<!doctype html><html><body>hi</body></html>';
  it.each([
    ['PNG bytes at .html', file(png(10, 10), 'x.html'), 'none'],
    ['HTML at .png', file(Buffer.from(html), 'x.png'), 'none'],
    ['HTML text doc at .txt', text(html, 'x.txt'), 'none'],
    ['HTML text doc at .md', text(html, 'x.md'), 'none'],
    ['SVG at .html', text('<svg xmlns="http://www.w3.org/2000/svg"/>', 'x.html'), 'none'],
    ['HTML at .svg', text(html, 'x.svg'), 'none'],
    ['PDF at .png', file(pdf, 'x.png'), 'none'],
    ['PNG at .pdf', file(png(10, 10), 'x.pdf'), 'none'],
    ['MP4 at .png', file(mp4('isom'), 'x.png'), 'none'],
    ['PDF header then HTML at .html', file(Buffer.from(`%PDF-1.4\n${html}`), 'x.html'), 'none'],
    ['GIF header with HTML after it at .gif (an image, never html)', file(Buffer.concat([gif(5, 5), Buffer.from(html)]), 'x.gif'), 'image'],
    ['PNG at an unknown extension', file(png(10, 10), 'x.bin'), 'image'],
    ['PDF without extension', file(pdf, 'docs/manual'), 'pdf'],
    ['text kind never image', text('GIF89a\u0005\u0000\u0005\u0000', 'x.gif'), 'none'],
  ] as const)('%s → %s', (_n, c, cls) => {
    expect(c.class).toBe(cls);
  });
  it('none keeps a display MIME: the text MIME for documents, the signature for files', () => {
    expect(text('# t', 'a.md')).toEqual({ class: 'none', mime: 'text/markdown' });
    expect(file(Buffer.from('PK\u0003\u0004rest'), 'a.zip')).toEqual({ class: 'none', mime: 'application/zip' });
    expect(file(Buffer.from('plain'), 'a.bin')).toEqual({ class: 'none', mime: 'application/octet-stream' });
  });
});

describe('classifyCached', () => {
  it('reads the prefix once per (hash, extension class, kind); bounded', () => {
    let reads = 0;
    const bytes = png(4, 4);
    const head = (n: number) => {
      reads++;
      return bytes.subarray(0, n);
    };
    const h = `cache-${Date.now()}-${Math.random()}`;
    expect(classifyCached(h, bytes.length, 'a.png', 'file', head).class).toBe('image');
    expect(classifyCached(h, bytes.length, 'b/c.PNG', 'file', head).class).toBe('image');
    expect(reads).toBe(1);
    // Another extension class narrows differently: not served from the image entry.
    expect(classifyCached(h, bytes.length, 'a.html', 'file', head).class).toBe('none');
    expect(reads).toBe(2);
    for (let i = 0; i < 2100; i++) classifyCached(`${h}-${i}`, 1, 'x.bin', 'file', () => Buffer.from('x'));
    expect(mediaCacheSize()).toBeLessThanOrEqual(2000);
  });
});

describe('parseRange', () => {
  const tag = '"abc"';
  it.each([
    [undefined, undefined, 100, undefined],
    ['bytes=0-9', undefined, 100, { start: 0, end: 9 }],
    ['bytes=90-', undefined, 100, { start: 90, end: 99 }],
    ['bytes=-10', undefined, 100, { start: 90, end: 99 }],
    ['bytes=-500', undefined, 100, { start: 0, end: 99 }],
    ['bytes=50-500', undefined, 100, { start: 50, end: 99 }],
    ['bytes=100-', undefined, 100, 'unsatisfiable'],
    ['bytes=-0', undefined, 100, 'unsatisfiable'],
    ['bytes=0-', undefined, 0, 'unsatisfiable'],
    ['bytes=0-1,5-6', undefined, 100, undefined],
    ['bytes=9-1', undefined, 100, undefined],
    ['bytes=-', undefined, 100, undefined],
    ['items=0-1', undefined, 100, undefined],
    ['bytes=0-9', '"abc"', 100, { start: 0, end: 9 }],
    ['bytes=0-9', '"other"', 100, undefined],
    ['bytes=0-9', 'Wed, 21 Oct 2026 07:28:00 GMT', 100, undefined],
  ] as const)('%s (If-Range %s, size %d)', (range, ifRange, size, want) => {
    expect(parseRange(range, ifRange, size, tag)).toEqual(want);
  });
});

describe('header policy: one function of the class', () => {
  const ATTACHMENT = {
    'content-type': 'application/x-stored',
    'content-disposition': `attachment; filename="r_sum_.bin"; filename*=UTF-8''r%C3%A9sum%C3%A9.bin`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, no-store',
  };
  const base = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src 'self'; form-action 'none'; base-uri 'none'";
  const inlineHeaders = (type: string, csp: string) => ({
    'content-type': type,
    'content-disposition': `inline; filename="r_sum_.bin"; filename*=UTF-8''r%C3%A9sum%C3%A9.bin`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': csp,
    'cache-control': 'private, no-store',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
  });
  const MEDIA: Record<string, Classification> = {
    image: { class: 'image', mime: 'image/png', width: 1, height: 1 },
    svg: { class: 'svg', mime: 'image/svg+xml' },
    video: { class: 'video', mime: 'video/webm' },
    html: { class: 'html', mime: 'text/html' },
    html_active: { class: 'html_active', mime: 'text/html' },
    pdf: { class: 'pdf', mime: 'application/pdf' },
    none: { class: 'none', mime: 'application/octet-stream' },
  };
  const expected = (cls: string, inline: boolean, pdfInline: boolean) => {
    if (!inline) return ATTACHMENT;
    switch (cls) {
      case 'image':
        return inlineHeaders('image/png', `sandbox; ${base}; frame-ancestors 'none'`);
      case 'svg':
        return inlineHeaders('image/svg+xml', `sandbox; ${base}; frame-ancestors 'none'`);
      case 'video':
        return inlineHeaders('video/webm', `sandbox; ${base}; frame-ancestors 'none'`);
      case 'html':
        return inlineHeaders('text/html; charset=utf-8', `sandbox; ${base}; frame-ancestors 'self'`);
      case 'pdf':
        return pdfInline ? inlineHeaders('application/pdf', `${base}; frame-ancestors 'none'`) : ATTACHMENT;
      default:
        return ATTACHMENT;
    }
  };
  const cases = MEDIA_CLASSES.flatMap((c) => [false, true].flatMap((inline) => [false, true].map((pdfInline) => [c, inline, pdfInline] as const)));
  it.each(cases)('%s inline=%s pdfInline=%s', (cls, inline, pdfInline) => {
    const out = bodyHeaders({ media: MEDIA[cls]!, inline, pdfInline, filename: 'résumé.bin', attachmentType: 'application/x-stored' });
    expect(out.headers).toEqual(expected(cls, inline, pdfInline));
    expect(out.inline).toBe(inline && inlineAllowed(cls, pdfInline));
    if (out.inline && cls !== 'pdf') expect(out.headers['content-security-policy']).toMatch(/^sandbox; default-src 'none';/);
    if (out.inline) expect(out.headers['content-security-policy']).not.toMatch(/allow-|script-src|connect-src/);
  });
});
