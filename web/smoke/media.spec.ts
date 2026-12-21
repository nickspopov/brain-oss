// Playwright smoke of media (design media.md) against the real server and the built bundle: a file's Read view decides
// from doc_media (image with a lightbox, video, static HTML → /view, scripted HTML and PDF as downloads), /view frames
// static HTML sandboxed (the frame has an opaque origin: no cookie, no storage, no op calls), markdown embeds load
// through /api/v1/files, and files dropped on Library or pasted into the editor are uploaded and linked.
// MEDIA_SHOTS_DIR=dir also saves the Read view of an image and /view as PNGs (desktop only) for review.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';

const ALICE_PASSWORD = 'correct-horse-battery-staple';

function state(): { origin: string; tokens: Record<string, string> } {
  const p = process.env.SMOKE_STATE;
  if (!p) throw new Error('SMOKE_STATE is not set');
  return JSON.parse(fs.readFileSync(p, 'utf8')) as { origin: string; tokens: Record<string, string> };
}

// Only the violations a test expects (the frame's own CSP refusing a request) are allowed; any other one fails.
const violations = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const seen: string[] = [];
  violations.set(page, seen);
  page.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) seen.push(`${page.url()}: ${m.text()}`);
  });
});
test.afterEach(({ page }) => {
  expect(violations.get(page) ?? [], 'CSP violations').toEqual([]);
});

async function login(page: Page, next: string): Promise<void> {
  await page.goto(next);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel('Name').fill('alice');
  await page.getByLabel('Password').fill(ALICE_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: /^Account menu/ })).toBeVisible();
}

/** A small valid RGB PNG (a gradient), so the browser really decodes it. */
function png(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), data])) >>> 0);
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rows.set([(x * 255) / w, (y * 255) / h, 160], y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const CLIP = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'clip.webm'));
const STATIC_HTML = '<!doctype html><html><head><title>Report</title></head><body style="font-family:sans-serif"><h1>Quarterly report</h1><p>Static content, no scripts.</p><a href="https://example.com/">an outside link</a></body></html>';
const ACTIVE_HTML = '<!doctype html><html><body><p>hello</p><script>document.title = "ran"</script></body></html>';
const PDF = '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n';

/** Uploads bytes as the agent (token), a new path; returns the document id. */
async function upload(page: Page, filePath: string, bytes: Buffer | string): Promise<string> {
  const s = state();
  const url = `${s.origin}/api/v1/files/shared/${filePath.split('/').map(encodeURIComponent).join('/')}?expected_rev=0`;
  const res = await page.request.put(url, { headers: { Authorization: `Bearer ${s.tokens['alice-assistant']}`, 'Content-Type': 'application/octet-stream' }, data: Buffer.from(bytes) });
  const body = (await res.json()) as { ok: boolean; result: { doc: { id: string } }; error?: { code: string } };
  expect(body.ok, `upload ${filePath}: ${body.error?.code}`).toBe(true);
  return body.result.doc.id;
}

async function agentWrite(page: Page, docPath: string, content: string): Promise<void> {
  const s = state();
  const res = await page.request.post(`${s.origin}/api/v1/ops/write`, { headers: { Authorization: `Bearer ${s.tokens['alice-assistant']}` }, data: { space: 'shared', path: docPath, content, expected_rev: 0, message: 'create' } });
  expect(res.status()).toBe(200);
}

const shots = (name: string, project: string) => {
  const dir = process.env.MEDIA_SHOTS_DIR;
  return dir && project === 'desktop' ? path.join(dir, name) : null;
};

test('Read: image with lightbox, video, static HTML in /view sandboxed, scripted HTML and PDF as downloads', async ({ page }, info) => {
  const p = info.project.name;
  const dir = `media-${p}`;
  const img = await upload(page, `${dir}/chart.png`, png(320, 200));
  await upload(page, `${dir}/clip.webm`, CLIP);
  const html = await upload(page, `${dir}/report.html`, STATIC_HTML);
  await upload(page, `${dir}/active.html`, ACTIVE_HTML);
  await upload(page, `${dir}/scan.pdf`, PDF);
  await agentWrite(page, `${dir}/page.md`, '# Embeds\n\n![the chart](chart.png)\n\n![the clip](clip.webm)\n\n![missing](nothing-here.png)\n');

  // Image: decoded from the pinned inline bytes; the lightbox opens, Esc closes it and the focus returns.
  await login(page, `/s/shared/d/${dir}/chart.png`);
  const zoom = page.getByRole('button', { name: 'Enlarge chart.png' });
  const image = zoom.locator('img');
  await expect(image).toHaveAttribute('src', new RegExp(`^/api/v1/docs/${img}/raw\\?rev=1&inline=1$`));
  await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(320);
  await expect(page.getByText(/image\/png, .*320×200/)).toBeVisible();
  const shot = shots('read-image.png', p);
  if (shot) await page.screenshot({ path: shot });
  await zoom.click();
  const dialog = page.locator('dialog.lightbox');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(zoom).toBeFocused();
  await zoom.click();
  await expect(dialog).toBeVisible();
  // The backdrop: a point of the dialog element outside the image.
  await page.mouse.click(5, 5);
  await expect(dialog).toBeHidden();

  // Video: the element with controls and the pinned inline source; its metadata loads.
  await page.goto(`/s/shared/d/${dir}/clip.webm`);
  const video = page.locator('video.media-video');
  await expect(video).toHaveAttribute('src', /\/raw\?rev=1&inline=1$/);
  await expect(video).toHaveAttribute('controls', '');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThanOrEqual(1);

  // Static HTML: Open in new tab → /view, a banner over a sandboxed frame.
  await page.goto(`/s/shared/d/${dir}/report.html`);
  const open = page.getByRole('link', { name: 'Open in new tab' });
  await expect(open).toHaveAttribute('href', `/view/${html}?rev=1`);
  await expect(open).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(open).toHaveAttribute('target', '_blank');
  const [view] = await Promise.all([page.context().waitForEvent('page'), open.click()]);
  violations.set(view, []);
  const viewSeen = violations.get(view)!;
  view.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) viewSeen.push(m.text());
  });
  await expect(view).toHaveURL(new RegExp(`/view/${html}\\?rev=1$`));
  await expect(view.getByText('Uploaded file — not a Brain page. Shown without scripts; links are disabled.')).toBeVisible();
  const iframe = view.locator('iframe');
  await expect(iframe).toHaveAttribute('sandbox', '');
  await expect(view.frameLocator('iframe').getByRole('heading', { name: 'Quarterly report' })).toBeVisible();
  const viewShot = shots('view-html.png', p);
  if (viewShot) await view.screenshot({ path: viewShot });
  const frame = view.frames().find((f) => f.url().includes(`/api/v1/docs/${html}/raw`));
  expect(frame, 'the framed document').toBeTruthy();
  // From inside the frame: an opaque origin with no access to Brain's cookie or storage, and no op call.
  const inside = await frame!.evaluate(async () => {
    const attempt = (f: () => unknown) => {
      try {
        f();
        return 'allowed';
      } catch (e) {
        return (e as Error).name;
      }
    };
    let op = 'allowed';
    try {
      const res = await fetch('/api/v1/ops/whoami', { method: 'POST', headers: { 'X-Brain-Client': 'brain-web', 'Content-Type': 'application/json' }, body: '{}' });
      op = res.ok ? 'allowed' : `status ${res.status}`;
    } catch (e) {
      op = (e as Error).name;
    }
    return { origin: self.origin, cookie: attempt(() => document.cookie), storage: attempt(() => localStorage.length), op };
  });
  expect(inside.origin).toBe('null');
  expect(inside.cookie).toBe('SecurityError');
  expect(inside.storage).toBe('SecurityError');
  expect(inside.op).not.toBe('allowed');
  // The frame's own CSP (default-src 'none') refused that request: the one violation expected here.
  // A link in the file cannot take the frame out of Brain: the UI's CSP (frame-src from default-src 'self') refuses it.
  await view.frameLocator('iframe').getByRole('link', { name: 'an outside link' }).click();
  await expect.poll(() => viewSeen.some((v) => v.includes('example.com'))).toBe(true);
  expect(view.frames().some((f) => f.url().startsWith('https://example.com'))).toBe(false);
  expect(viewSeen.filter((v) => !v.includes('/api/v1/ops/whoami') && !v.includes('example.com'))).toEqual([]);
  await view.close();

  // Scripted HTML: download only.
  await page.goto(`/s/shared/d/${dir}/active.html`);
  await expect(page.getByText(/Contains scripts: download only/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in new tab' })).toHaveCount(0);
  await expect(page.locator('article iframe, article img, article video')).toHaveCount(0);

  // PDF with BRAIN_PDF_INLINE off: Download, no Open.
  await page.goto(`/s/shared/d/${dir}/scan.pdf`);
  await expect(page.getByText(/PDF: download it to read it/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in new tab' })).toHaveCount(0);
  await expect(page.locator('.file-card a.btn', { hasText: 'Download' })).toHaveAttribute('href', /\/raw\?rev=1$/);

  // Markdown embeds: through /api/v1/files (302 to the pinned inline bytes); a missing file leaves its alt text.
  await page.goto(`/s/shared/d/${dir}/page.md`);
  const embed = page.locator('.prose img[alt="the chart"]');
  await expect(embed).toHaveAttribute('src', `/api/v1/files/shared/${dir}/chart.png`);
  await expect.poll(() => embed.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(320);
  await expect(page.locator('.prose video')).toHaveAttribute('preload', 'none');
  await expect(page.getByText('[image: missing]')).toBeVisible();
});

/** Hands files to a drop target or the editor as a real DataTransfer from the page. */
async function filesEvent(page: Page, selector: string, type: 'drop' | 'paste', files: { name: string; type: string; base64: string }[]): Promise<void> {
  await page.evaluate(
    ({ selector, type, files }) => {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0))], f.name, { type: f.type }));
      const target = document.querySelector(selector)!;
      if (type === 'paste') {
        target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        return;
      }
      const rect = target.getBoundingClientRect();
      const at = { clientX: rect.left + 20, clientY: rect.top + 20, bubbles: true, cancelable: true, dataTransfer: dt };
      target.dispatchEvent(new DragEvent('dragover', at));
      target.dispatchEvent(new DragEvent('drop', at));
    },
    { selector, type, files },
  );
}

test('uploads: files dropped on Library, files pasted into the editor become links', async ({ page }, info) => {
  const p = info.project.name;
  const image = { type: 'image/png', base64: png(64, 40).toString('base64') };
  await agentWrite(page, `paste-${p}/notes.md`, '# Notes\n\n');

  await login(page, '/s/shared');
  await expect(page.locator('.lib-main.drop-zone')).toBeVisible();
  await filesEvent(page, '.lib-main.drop-zone', 'drop', [
    { name: `dropped-${p}.png`, ...image },
    { name: `dropped-${p}.txt`, type: 'text/plain', base64: Buffer.from('plain').toString('base64') },
  ]);
  const rows = page.locator('.drop-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole('link', { name: 'uploaded, revision 1' })).toHaveAttribute('href', `/s/shared/d/dropped-${p}.png`);
  await expect(rows.nth(1).getByRole('link', { name: 'uploaded, revision 1' })).toBeVisible();
  // The same name again: not replaced, the revision-checked replace is offered and works.
  await filesEvent(page, '.lib-main.drop-zone', 'drop', [{ name: `dropped-${p}.png`, ...image }]);
  await expect(rows.nth(2)).toContainText('already exists (revision 1): not replaced');
  await rows.nth(2).getByRole('button', { name: 'Replace: new revision on top of rev 1' }).click();
  await expect(rows.nth(2).getByRole('link', { name: /uploaded, revision 2|unchanged/ })).toBeVisible();

  await page.goto(`/s/shared/edit/paste-${p}/notes.md`);
  await expect(page.getByText(/Files upload immediately and stay even if you discard the draft\./)).toBeVisible();
  const content = page.locator('.cm-content');
  await content.click();
  await page.keyboard.press('Control+End');
  await filesEvent(page, '.cm-content', 'paste', [{ name: 'shot (1).png', ...image }]);
  await expect(content).toContainText('![shot \\(1\\).png](shot%20%281%29.png)');
  // Pasting the same name again picks the next free one.
  await filesEvent(page, '.cm-content', 'paste', [{ name: 'shot (1).png', ...image }]);
  await expect(content).toContainText('![shot \\(1\\)-2.png](shot%20%281%29-2.png)');
  const tab = page.getByRole('tab', { name: 'Preview' });
  if (await tab.isVisible()) await tab.click();
  const preview = page.locator('.pane.pv img').first();
  await expect.poll(() => preview.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBe(64);
});
