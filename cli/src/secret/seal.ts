// The seal format v1 of secret channels (design §4, SEAL-FORMAT.md), the only crypto of the CLI: HPKE base mode
// (RFC 9180) with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM from @hpke/core. No custom crypto.
//   info = utf8("brain-secret/v1" + channel_id)
//   aad  = utf8(canonical JSON {channel_id, names (sorted), receiver, v: 1})
//   plaintext = utf8(canonical JSON {NAME: value})
import { webcrypto } from 'node:crypto';
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';

export type CryptoKey = webcrypto.CryptoKey;
export type CryptoKeyPair = webcrypto.CryptoKeyPair;

export const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });

/** Keys sorted by UTF-16 code units (JS default sort), arrays in order, JSON.stringify for scalars, no whitespace. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

const utf8 = (s: string): Uint8Array<ArrayBuffer> => new Uint8Array(Buffer.from(s, 'utf8'));

export const infoBytes = (channelId: string): Uint8Array<ArrayBuffer> => utf8(`brain-secret/v1${channelId}`);

export const aadBytes = (channelId: string, receiver: string, names: readonly string[]): Uint8Array<ArrayBuffer> =>
  utf8(canonicalJson({ v: 1, channel_id: channelId, receiver, names: [...names].sort() }));

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

/** Strict base64url without padding (Buffer alone accepts anything). */
export function fromB64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!B64URL_RE.test(s) || s.length % 4 === 1) return null;
  const b = Buffer.from(s, 'base64url');
  return b.toString('base64url') === s ? new Uint8Array(b) : null;
}

export const toB64url = (b: ArrayBuffer | Uint8Array): string => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString('base64url');

export interface ReceiverKey {
  /** The private key is non-extractable: it exists only inside this process's WebCrypto. */
  pair: CryptoKeyPair;
  /** Raw X25519 public key, base64url (43 characters). */
  pubkey: string;
}

export async function newReceiverKey(): Promise<ReceiverKey> {
  const pair = (await webcrypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  return { pair, pubkey: toB64url(await webcrypto.subtle.exportKey('raw', pair.publicKey)) };
}

/** Thrown by seal/open; carries no detail (the library's messages are never shown). */
export class SealFailure extends Error {
  constructor(readonly kind: 'key' | 'decrypt' | 'names') {
    super(kind);
  }
}

export interface Sealed {
  enc: string;
  ct: string;
}

/** Sender side: `values` must hold exactly `names` (checked by the caller). */
export async function seal(pubkey: string, channelId: string, receiver: string, names: readonly string[], values: Record<string, string>): Promise<Sealed> {
  const raw = fromB64url(pubkey);
  if (!raw || raw.length !== 32) throw new SealFailure('key');
  let recipientPublicKey: CryptoKey;
  try {
    recipientPublicKey = await suite.kem.deserializePublicKey(raw.buffer);
  } catch {
    throw new SealFailure('key');
  }
  const { enc, ct } = await suite.seal({ recipientPublicKey, info: infoBytes(channelId) }, utf8(canonicalJson(values)), aadBytes(channelId, receiver, names));
  return { enc: toB64url(enc), ct: toB64url(ct) };
}

/**
 * Receiver side: decrypts with the AAD built from its own channel id, receiver name and requested names, then checks
 * that the plaintext is an object of exactly those names with string values.
 */
export async function openSealed(
  key: CryptoKeyPair | CryptoKey,
  channelId: string,
  receiver: string,
  names: readonly string[],
  enc: string,
  ct: string,
): Promise<Record<string, string>> {
  const encBytes = fromB64url(enc);
  const ctBytes = fromB64url(ct);
  if (!encBytes || encBytes.length !== 32 || !ctBytes) throw new SealFailure('decrypt');
  let plain: ArrayBuffer;
  try {
    plain = await suite.open({ recipientKey: key, enc: encBytes.buffer, info: infoBytes(channelId) }, ctBytes.buffer, aadBytes(channelId, receiver, names));
  } catch {
    throw new SealFailure('decrypt');
  }
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    // JSON.parse messages quote their input (the values): never shown, never rethrown.
    parsed = JSON.parse(text);
  } catch {
    throw new SealFailure('names');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new SealFailure('names');
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const want = [...names].sort();
  if (keys.length !== want.length || keys.some((k, i) => k !== want[i])) throw new SealFailure('names');
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = obj[n];
    if (typeof v !== 'string') throw new SealFailure('names');
    out[n] = v;
  }
  return out;
}
