// Seal format v1 (design §4; impl/SEAL-FORMAT.md, shared with the `brain secret` CLI): HPKE base mode,
// DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM via @hpke/core. info = "brain-secret/v1" + channel_id;
// aad = canonical JSON {v:1, channel_id, receiver, names (sorted)}; plaintext = canonical JSON {NAME: value}.
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';

/** Ciphertext: at most 64 KiB (the server refuses more). */
export const CT_MAX_BYTES = 64 * 1024;

export const suite = (): CipherSuite => new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** Keys sorted by UTF-16 code units (JS default sort), arrays in order, no whitespace. */
export function canonicalJson(v: Json): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k]!)}`)
    .join(',')}}`;
}

const utf8 = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;

export const infoBytes = (channelId: string): Uint8Array<ArrayBuffer> => utf8(`brain-secret/v1${channelId}`);

export const aadBytes = (channelId: string, receiver: string, names: readonly string[]): Uint8Array<ArrayBuffer> =>
  utf8(canonicalJson({ v: 1, channel_id: channelId, receiver, names: [...names].sort() }));

export const plaintextBytes = (values: ReadonlyMap<string, string>): Uint8Array<ArrayBuffer> => utf8(canonicalJson(Object.fromEntries(values)));

export function toB64url(bytes: Uint8Array | ArrayBuffer): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface SealInput {
  channelId: string;
  receiver: string;
  names: readonly string[];
  /** The receiver's one-time X25519 public key, 32 bytes base64url. */
  pubkey: string;
  /** Exactly the requested names. */
  values: ReadonlyMap<string, string>;
}

/** Seals the values for the channel's key; `enc` and `ct` base64url, as `secret_send` takes them. */
export async function seal(input: SealInput): Promise<{ enc: string; ct: string }> {
  const want = [...input.names].sort();
  const have = [...input.values.keys()].sort();
  if (want.length !== have.length || want.some((n, i) => n !== have[i])) throw new Error('values do not match the requested names');
  const raw = fromB64url(input.pubkey);
  if (raw.length !== 32) throw new Error('bad public key');
  const s = suite();
  const recipientPublicKey = await s.kem.deserializePublicKey(raw.buffer);
  const out = await s.seal({ recipientPublicKey, info: infoBytes(input.channelId).buffer }, plaintextBytes(input.values).buffer, aadBytes(input.channelId, input.receiver, input.names).buffer);
  if (out.ct.byteLength > CT_MAX_BYTES) throw new Error('too large');
  return { enc: toB64url(out.enc), ct: toB64url(out.ct) };
}
