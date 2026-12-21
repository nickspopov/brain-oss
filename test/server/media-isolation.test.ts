// file_get and doc_media isolation as raw-HTTP twin worlds: world A holds the hidden, deleted and moved documents, world B
// never had them. Each world is asked with its own credential at the same URL; status, headers and the whole body must
// be identical, with a visible positive control in world A.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WriteResult } from '../helpers/api.js';
import { buildWorld, type World } from '../helpers/fixtures.js';
import { startHarness, type Harness } from '../helpers/harness.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000040000000408060000000000000000000000000000000000000000', 'hex');

let a: Harness;
let b: Harness;
let wa: World;
let wb: World;

beforeEach(async () => {
  a = await startHarness();
  b = await startHarness();
  wa = buildWorld(a, 'rest');
  wb = buildWorld(b, 'rest');
});
afterEach(async () => {
  for (const h of [a, b]) expect(h.auditedCalls()).toBe(h.opCalls());
  await a.close();
  await b.close();
});

/** Everything but the per-response headers. */
async function answer(h: Harness, token: string, url: string, method = 'GET', headers: Record<string, string> = {}) {
  const res = await fetch(`${h.url}${url}`, { method, redirect: 'manual', headers: { authorization: `Bearer ${token}`, ...headers } });
  const { date: _d, connection: _c, 'keep-alive': _k, ...rest } = Object.fromEntries(res.headers.entries());
  return { status: res.status, headers: rest, body: await res.text() };
}

async function upload(w: World, who: 'alice-helper' | 'betabot', space: string, path: string): Promise<string> {
  const r = await w.client(who).call<WriteResult>('write', { space, path, content_base64: PNG.toString('base64'), message: 'm' });
  return r.doc!.id;
}

describe('file_get: missing, hidden, deleted and moved-away paths answer the same', () => {
  it('twin worlds, GET and HEAD, whole answers; positive controls redirect to the pinned inline head', async () => {
    const secret = await upload(wa, 'betabot', 'proj-beta', 'img/secret.png');
    const priv = await upload(wa, 'alice-helper', 'shared', 'private/p.png');
    wa.grant('shared', { principal: 'alphabot' }, 'none', { path: 'private/' });
    const gone = await upload(wa, 'alice-helper', 'shared', 'img/gone.png');
    await wa.client('alice-helper').call('delete', { id: gone });
    const moved = await upload(wa, 'alice-helper', 'shared', 'img/old.png');
    await wa.client('alice-helper').call('move', { id: moved, to_path: 'img/new.png' });
    // World B has unrelated content only.
    await upload(wb, 'alice-helper', 'shared', 'img/other.png');

    const urls = [
      '/api/v1/files/proj-beta/img/secret.png',
      '/api/v1/files/shared/private/p.png',
      '/api/v1/files/shared/img/gone.png',
      '/api/v1/files/shared/img/old.png',
      '/api/v1/files/no-such-space/img/x.png',
    ];
    for (const url of urls) {
      for (const method of ['GET', 'HEAD']) {
        const inA = await answer(a, wa.tokens.alphabot, url, method);
        const inB = await answer(b, wb.tokens.alphabot, url, method);
        expect(inA, `${method} ${url}`).toEqual(inB);
        expect(inA.status, `${method} ${url}`).toBe(404);
      }
    }
    // Positive controls: the same guard lets the right caller through.
    const ok = await answer(a, wa.tokens.betabot, '/api/v1/files/proj-beta/img/secret.png');
    expect(ok.status).toBe(302);
    expect(ok.headers.location).toBe(`/api/v1/docs/${secret}/raw?rev=1&inline=1`);
    expect(ok.headers['cache-control']).toBe('private, no-store');
    expect((await answer(a, wa.tokens['alice-helper'], '/api/v1/files/shared/private/p.png')).headers.location).toBe(`/api/v1/docs/${priv}/raw?rev=1&inline=1`);
    // A moved document is found only at its current path (its head rev is the move's revision).
    const now = await answer(a, wa.tokens.alphabot, '/api/v1/files/shared/img/new.png');
    expect(now.status).toBe(302);
    expect(now.headers.location).toBe(`/api/v1/docs/${moved}/raw?rev=2&inline=1`);
    // Following the redirect with the reader's credential gives the inline image.
    const img = await fetch(`${a.url}${now.headers.location!}`, { headers: { authorization: `Bearer ${wa.tokens.alphabot}` } });
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('content-disposition')).toMatch(/^inline; filename="new.png"/);
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
    // The path is case-insensitive like every Brain path, and URL-encoded segments decode.
    await upload(wa, 'alice-helper', 'shared', 'img/My Pic.png');
    expect((await answer(a, wa.tokens.alphabot, '/api/v1/files/shared/IMG/my%20pic.png')).status).toBe(302);
    // Without a credential nothing is resolved.
    const anon = await fetch(`${a.url}/api/v1/files/shared/img/new.png`, { redirect: 'manual' });
    expect(anon.status).toBe(401);
    expect(anon.headers.get('location')).toBeNull();
  });
});

describe('doc_media: hidden ids answer like missing ones', () => {
  it('twin worlds over the same ids (head, rev and Range variants); positive control', async () => {
    const secret = await upload(wa, 'betabot', 'proj-beta', 'img/secret.png');
    const priv = await upload(wa, 'alice-helper', 'shared', 'private/p.png');
    const privGone = await upload(wa, 'alice-helper', 'shared', 'private/gone.png');
    await wa.client('alice-helper').call('delete', { id: privGone });
    wa.grant('shared', { principal: 'alphabot' }, 'none', { path: 'private/' });
    for (const id of [secret, priv, privGone]) {
      for (const [url, headers] of [
        [`/api/v1/docs/${id}/media`, {}],
        [`/api/v1/docs/${id}/media?rev=1`, {}],
        [`/api/v1/docs/${id}/raw?inline=1`, { range: 'bytes=0-3' }],
        [`/api/v1/docs/${id}/raw?inline=1`, { range: 'bytes=999999-' }],
      ] as const) {
        const inA = await answer(a, wa.tokens.alphabot, url, 'GET', headers);
        const inB = await answer(b, wb.tokens.alphabot, url, 'GET', headers);
        expect(inA, url).toEqual(inB);
        expect(inA.status, url).toBe(404);
      }
    }
    const ok = await answer(a, wa.tokens.betabot, `/api/v1/docs/${secret}/media`);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({
      ok: true,
      result: { doc_id: secret, rev: 1, hash: expect.any(String), size: PNG.length, class: 'image', mime: 'image/png', width: 4, height: 4, inline: true },
    });
    // By id a deleted document stays readable to whoever may read it, exactly as raw and read by id (history).
    const gone = await upload(wa, 'alice-helper', 'shared', 'img/gone.png');
    await wa.client('alice-helper').call('delete', { id: gone });
    expect((await answer(a, wa.tokens.alphabot, `/api/v1/docs/${gone}/media?rev=1`)).status).toBe((await answer(a, wa.tokens.alphabot, `/api/v1/docs/${gone}/raw?rev=1`)).status);
  });
});
