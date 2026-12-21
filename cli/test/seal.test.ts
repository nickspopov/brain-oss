// The seal format v1 (design §4): RFC 9180 test vectors for the suite, the shared interop fixture, and the checks
// the receiver makes on what it opens.
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Aes128Gcm, Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';
import { aadBytes, canonicalJson, fromB64url, infoBytes, newReceiverKey, openSealed, seal, suite, toB64url } from '../src/secret/seal.js';

const here = import.meta.dirname;
const hex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
const hexOf = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString('hex');

interface Vector {
  mode: number;
  kem_id: number;
  kdf_id: number;
  aead_id: number;
  info: string;
  ikmR: string;
  ikmE: string;
  skRm: string;
  pkRm: string;
  enc: string;
  encryptions: { aad: string; ct: string; nonce: string; pt: string }[];
}
const vendored = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/hpke-rfc9180-vectors.json'), 'utf8')) as { source_sha256: string; vectors: Vector[] };

describe('RFC 9180 test vectors (base mode, DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM and AES-256-GCM)', () => {
  it('the vendored subset is the expected one', () => {
    expect(vendored.source_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(vendored.vectors.map((v) => [v.mode, v.kem_id, v.kdf_id, v.aead_id])).toEqual([
      [0, 32, 1, 1],
      [0, 32, 1, 2],
    ]);
  });

  for (const v of vendored.vectors) {
    it(`aead ${v.aead_id}: derives the receiver key from ikmR, opens every encryption in order, seals deterministically from ikmE`, async () => {
      const s = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: v.aead_id === 2 ? new Aes256Gcm() : new Aes128Gcm() });
      const kp = await s.kem.deriveKeyPair(hex(v.ikmR).buffer);
      expect(hexOf(await s.kem.serializePublicKey(kp.publicKey))).toBe(v.pkRm);
      expect(hexOf(await s.kem.serializePrivateKey(kp.privateKey))).toBe(v.skRm);
      const recipient = await s.createRecipientContext({ recipientKey: kp, enc: hex(v.enc).buffer, info: hex(v.info).buffer });
      const sender = await s.createSenderContext({ recipientPublicKey: kp.publicKey, info: hex(v.info).buffer, ekm: hex(v.ikmE).buffer });
      expect(hexOf(sender.enc)).toBe(v.enc);
      expect(v.encryptions.length).toBeGreaterThan(256);
      for (const e of v.encryptions) {
        expect(hexOf(await recipient.open(hex(e.ct).buffer, hex(e.aad).buffer))).toBe(e.pt);
        expect(hexOf(await sender.seal(hex(e.pt).buffer, hex(e.aad).buffer))).toBe(e.ct);
      }
    });
  }

  it('the CLI suite is DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-256-GCM (the aead 2 vector)', async () => {
    const v = vendored.vectors.find((x) => x.aead_id === 2)!;
    const kp = await suite.kem.deriveKeyPair(hex(v.ikmR).buffer);
    const e = v.encryptions[0]!;
    const pt = await suite.open({ recipientKey: kp, enc: hex(v.enc).buffer, info: hex(v.info).buffer }, hex(e.ct).buffer, hex(e.aad).buffer);
    expect(hexOf(pt)).toBe(e.pt);
  });
});

interface Fixture {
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
}
const fixture = JSON.parse(fs.readFileSync(path.join(here, '../../test/fixtures/secret-seal-v1.json'), 'utf8')) as Fixture;

describe('seal format v1: the interop fixture shared with the web sender page', () => {
  it('builds byte-identical info and aad, and the same canonical plaintext', () => {
    expect(toB64url(infoBytes(fixture.channel_id))).toBe(fixture.info);
    expect(toB64url(aadBytes(fixture.channel_id, fixture.receiver, fixture.names))).toBe(fixture.aad);
    expect(toB64url(aadBytes(fixture.channel_id, fixture.receiver, [...fixture.names].reverse()))).toBe(fixture.aad);
    expect(Buffer.from(aadBytes(fixture.channel_id, fixture.receiver, fixture.names)).toString('utf8')).toBe(fixture.aad_text);
    expect(canonicalJson(fixture.values)).toBe(fixture.plaintext_text);
  });

  it('opens the fixture with the CLI code and gets exactly its values', async () => {
    const kp = await suite.kem.deriveKeyPair(fromB64url(fixture.ikm_r)!.buffer);
    expect(toB64url(await suite.kem.serializePublicKey(kp.publicKey))).toBe(fixture.pk_r);
    const got = await openSealed(kp, fixture.channel_id, fixture.receiver, fixture.names, fixture.enc, fixture.ct);
    expect(got).toEqual(fixture.values);
  });

  it('refuses the fixture for another channel, receiver or name list (AAD/info binding)', async () => {
    const kp = await suite.kem.deriveKeyPair(fromB64url(fixture.ikm_r)!.buffer);
    const tries: [string, string, string[]][] = [
      ['BAAAAAAAAAAAAAAAAAAAAA', fixture.receiver, fixture.names],
      [fixture.channel_id, 'other-agent', fixture.names],
      [fixture.channel_id, fixture.receiver, [fixture.names[0]!]],
    ];
    for (const [c, r, n] of tries) await expect(openSealed(kp, c, r, n, fixture.enc, fixture.ct)).rejects.toMatchObject({ kind: 'decrypt' });
  });
});

describe('receiver key and the receiver checks', () => {
  it('the private key is non-extractable, and seal → open round-trips', async () => {
    const key = await newReceiverKey();
    expect(key.pair.privateKey.extractable).toBe(false);
    await expect(webcrypto.subtle.exportKey('pkcs8', key.pair.privateKey)).rejects.toThrow();
    expect(key.pubkey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const values = { DUMMY_A: 'dummy-value-0001', DUMMY_B: "dummy 'quoted'\nline" };
    const s = await seal(key.pubkey, 'CCCCCCCCCCCCCCCCCCCCCC', 'test-agent', ['DUMMY_B', 'DUMMY_A'], values);
    expect(s.enc).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await openSealed(key.pair, 'CCCCCCCCCCCCCCCCCCCCCC', 'test-agent', ['DUMMY_A', 'DUMMY_B'], s.enc, s.ct)).toEqual(values);
  });

  it('refuses a plaintext whose keys are not exactly the names, or whose values are not strings', async () => {
    const key = await newReceiverKey();
    const id = 'DDDDDDDDDDDDDDDDDDDDDD';
    const names = ['DUMMY_A', 'DUMMY_B'];
    const sealRaw = async (plain: string) => {
      const { enc, ct } = await suite.seal(
        { recipientPublicKey: await suite.kem.deserializePublicKey(fromB64url(key.pubkey)!.buffer), info: infoBytes(id) },
        new Uint8Array(Buffer.from(plain)),
        aadBytes(id, 'test-agent', names),
      );
      return { enc: toB64url(enc), ct: toB64url(ct) };
    };
    for (const plain of ['{"DUMMY_A":"dummy-value-0001"}', '{"DUMMY_A":"x","DUMMY_B":"y","DUMMY_C":"z"}', '{"DUMMY_A":"x","DUMMY_B":1}', '["x"]', 'not json dummy-value-0002']) {
      const s = await sealRaw(plain);
      const err = await openSealed(key.pair, id, 'test-agent', names, s.enc, s.ct).catch((e: unknown) => e as Error);
      expect(err).toMatchObject({ kind: 'names' });
      expect(String((err as Error).message)).not.toContain('dummy-value');
    }
  });

  it('refuses malformed enc/ct and a tampered ciphertext', async () => {
    const key = await newReceiverKey();
    const s = await seal(key.pubkey, 'EEEEEEEEEEEEEEEEEEEEEE', 'test-agent', ['DUMMY_A'], { DUMMY_A: 'dummy-value-0003' });
    const flipped = toB64url(fromB64url(s.ct)!.map((b, i) => (i === 3 ? b ^ 1 : b)));
    for (const [enc, ct] of [[s.enc, flipped], ['short', s.ct], [s.enc, `${s.ct}=`], [s.enc, '']]) {
      await expect(openSealed(key.pair, 'EEEEEEEEEEEEEEEEEEEEEE', 'test-agent', ['DUMMY_A'], enc!, ct!)).rejects.toMatchObject({ kind: 'decrypt' });
    }
    await expect(seal('not-a-key', 'EEEEEEEEEEEEEEEEEEEEEE', 'test-agent', ['DUMMY_A'], { DUMMY_A: 'x' })).rejects.toMatchObject({ kind: 'key' });
  });
});
