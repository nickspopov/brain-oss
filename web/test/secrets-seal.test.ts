// @vitest-environment node
// The sender page's seal (src/secrets/seal.ts) against the shared interop fixture test/fixtures/secret-seal-v1.json
// (the `brain secret` CLI opens the same file): byte-identical info and aad, the fixture's ciphertext opens with the
// page's own suite and info/aad, and what the page seals opens to exactly the values. Node environment: real WebCrypto.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { aadBytes, canonicalJson, fromB64url, infoBytes, plaintextBytes, seal, suite, toB64url } from '../src/secrets/seal';

const fx = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../test/fixtures/secret-seal-v1.json'), 'utf8')) as {
  ikm_r: string;
  pk_r: string;
  channel_id: string;
  receiver: string;
  names: string[];
  info: string;
  aad: string;
  aad_text: string;
  plaintext_text: string;
  values: Record<string, string>;
  enc: string;
  ct: string;
};

const receiverKey = async () => suite().kem.deriveKeyPair(fromB64url(fx.ikm_r).buffer);
const open = async (enc: string, ct: string, names = fx.names, receiver = fx.receiver) =>
  new TextDecoder().decode(
    await suite().open({ recipientKey: await receiverKey(), enc: fromB64url(enc).buffer, info: infoBytes(fx.channel_id).buffer }, fromB64url(ct).buffer, aadBytes(fx.channel_id, receiver, names).buffer),
  );

describe('seal format v1 (interop fixture)', () => {
  it('builds byte-identical info, aad and plaintext', async () => {
    expect(toB64url(infoBytes(fx.channel_id))).toBe(fx.info);
    expect(toB64url(aadBytes(fx.channel_id, fx.receiver, fx.names))).toBe(fx.aad);
    // Names are sorted inside the aad whatever order the request lists them in.
    expect(new TextDecoder().decode(aadBytes(fx.channel_id, fx.receiver, [...fx.names].reverse()))).toBe(fx.aad_text);
    expect(new TextDecoder().decode(plaintextBytes(new Map(Object.entries(fx.values))))).toBe(fx.plaintext_text);
    expect(toB64url(await suite().kem.serializePublicKey((await receiverKey()).publicKey))).toBe(fx.pk_r);
  });

  it("opens the fixture's ciphertext with the page's suite, info and aad", async () => {
    expect(JSON.parse(await open(fx.enc, fx.ct))).toEqual(fx.values);
    // Another receiver in the aad does not open.
    await expect(open(fx.enc, fx.ct, fx.names, 'someone-else')).rejects.toThrow();
  });

  it('what the page seals opens to exactly the values; a value set that is not the requested names is refused', async () => {
    const values = new Map(Object.entries(fx.values));
    const box = await seal({ channelId: fx.channel_id, receiver: fx.receiver, names: fx.names, pubkey: fx.pk_r, values });
    expect(box.enc).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(await open(box.enc, box.ct))).toEqual(fx.values);
    await expect(seal({ channelId: fx.channel_id, receiver: fx.receiver, names: fx.names, pubkey: fx.pk_r, values: new Map([['DUMMY_KEY', 'x']]) })).rejects.toThrow();
    await expect(seal({ channelId: fx.channel_id, receiver: fx.receiver, names: ['DUMMY_KEY'], pubkey: fx.pk_r, values: new Map([...values, ['DUMMY_OTHER', 'x']]) })).rejects.toThrow();
  });

  it('canonical JSON: keys sorted by code unit, arrays in order, no whitespace', () => {
    expect(canonicalJson({ b: 1, a: [2, 'x'], B: null })).toBe('{"B":null,"a":[2,"x"],"b":1}');
  });
});
