import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * One Ed25519 key per instance (spec 14 §4.5, architecture 11 §1). Every encoding here matches
 * Python AgentO byte for byte, so a Node and a Python agent can verify each other.
 */

/** base64url without padding (NET-402). */
export const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

/** Accepts base64url with or without padding (NET-402); undefined when it is not base64url. */
export function fromB64url(text: string): Buffer | undefined {
  const s = text.trim().replace(/=+$/, '');
  return /^[A-Za-z0-9_-]*$/.test(s) ? Buffer.from(s, 'base64url') : undefined;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, upper case, without padding. */
function base32(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export const sha256hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** NET-403: first 26 characters of lower-case base32(sha256(raw public key)). */
export function agentIdOf(pubkey: string): string {
  const raw = fromB64url(pubkey);
  if (raw?.length !== 32) throw new Error('not an Ed25519 public key');
  return base32(createHash('sha256').update(raw).digest()).toLowerCase().slice(0, 26);
}

function publicKeyOf(pubkey: string): KeyObject | undefined {
  const raw = fromB64url(pubkey);
  if (raw?.length !== 32) return undefined;
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64url(raw) }, format: 'jwk' });
  } catch {
    return undefined;
  }
}

/** Ed25519 verification of a UTF-8 message; false for a malformed key or signature. */
export function verifySignature(pubkey: string, message: string, signature: string): boolean {
  const key = publicKeyOf(pubkey);
  const sig = fromB64url(signature);
  if (!key || sig?.length !== 64) return false;
  try {
    return verify(null, Buffer.from(message, 'utf8'), key, sig);
  } catch {
    return false;
  }
}

/** How far a signature's time may be from ours (NET-406). */
export const MAX_SKEW_SECONDS = 300;

/**
 * NET-406: why a signed message is not acceptable, or null when it is. Checked in this order:
 * unsigned, a key that is not the claimed agent's, a stale or future time, a bad signature.
 */
export function checkSigned(
  claimedId: string, pubkey: string | undefined, signature: string | undefined, signedAt: number | string | undefined, message: string, nowSeconds: number,
): string | null {
  if (!pubkey || !signature || signedAt === undefined || signedAt === null || signedAt === '') return 'unsigned';
  let id: string | undefined;
  try {
    id = agentIdOf(pubkey);
  } catch {
    id = undefined;
  }
  if (id !== claimedId) return 'agent_id does not belong to the presented key';
  const at = Number(signedAt);
  if (!Number.isFinite(at) || Math.abs(nowSeconds - at) > MAX_SKEW_SECONDS) return 'signature timestamp too far from now';
  return verifySignature(pubkey, message, signature) ? null : 'bad signature';
}

/**
 * Signatures already taken, for as long as their time would still pass the freshness check:
 * the same signed handshake sent twice is refused the second time.
 */
export class ReplayCache {
  private readonly seen = new Map<string, number>();
  private readonly max: number;

  constructor(max = 10_000) {
    this.max = max;
  }

  /** True when this signature was already used; otherwise remembers it until `signedAt` + the skew window. */
  replayed(signature: string, signedAt: number, nowSeconds: number): boolean {
    for (const [sig, until] of this.seen) if (until < nowSeconds) this.seen.delete(sig);
    if (this.seen.has(signature)) return true;
    // Full: the oldest goes (a flood cannot grow memory without bound).
    if (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value as string);
    this.seen.set(signature, Number(signedAt) + MAX_SKEW_SECONDS);
    return false;
  }
}

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

/** NET-404: what the initiator of a P2P connection signs. */
export function requestMessage(m: { initiatorId: string; initiatorUrl: string; receiverUrl: string; clientSecret: string; webrtcOffer?: string; signedAt: number }): string {
  return ['agento-p2p-request/1', m.initiatorId, trimSlash(m.initiatorUrl), trimSlash(m.receiverUrl), sha256hex(m.clientSecret), sha256hex(m.webrtcOffer ?? ''), String(m.signedAt)].join('|');
}

/** NET-405: what the receiver signs when it accepts. */
export function acceptMessage(m: { receiverId: string; clientSecret: string; webrtcAnswer?: string; serverSecret?: string; signedAt: number }): string {
  return ['agento-p2p-accept/1', m.receiverId, sha256hex(m.clientSecret), sha256hex(m.webrtcAnswer ?? ''), sha256hex(m.serverSecret ?? ''), String(m.signedAt)].join('|');
}

/**
 * NET-407: the number two people read to each other to check they talk to the right agent.
 * The same on both sides, and different for every pair: 25 digits in groups of five.
 */
export function safetyNumber(pubkeyA: string, pubkeyB: string): string {
  const digest = createHash('sha256').update([pubkeyA, pubkeyB].sort().join(''), 'utf8').digest();
  const n = BigInt(`0x${digest.subarray(0, 16).toString('hex')}`);
  const digits = n.toString().padStart(25, '0').slice(-25);
  return digits.match(/.{5}/g)?.join(' ') ?? digits;
}

/** The public key as a JWK (A2A token verification, TST-1047). */
export function publicJwk(pubkey: string): { kty: 'OKP'; crv: 'Ed25519'; alg: 'EdDSA'; use: 'sig'; kid: string; x: string } {
  return { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid: agentIdOf(pubkey), x: pubkey.replace(/=+$/, '') };
}

/** NET-401: reads the PKCS#8 PEM key, or makes one (mode 0600, never overwriting a file). */
export function loadOrCreateKey(path: string): KeyObject {
  try {
    return parseKey(readFileSync(path, 'utf8'), path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  mkdirSync(dirname(path), { recursive: true });
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    // Another process made it first: use that one.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return parseKey(readFileSync(path, 'utf8'), path);
    throw err;
  }
  try {
    writeSync(fd, pem);
  } finally {
    closeSync(fd);
  }
  return privateKey;
}

/** NET-413: a new key at `path`; refuses when the file exists. */
export function createKeyFile(path: string): KeyObject {
  mkdirSync(dirname(path), { recursive: true });
  const { privateKey } = generateKeyPairSync('ed25519');
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  } finally {
    closeSync(fd);
  }
  return privateKey;
}

export function parseKey(pem: string, where = 'the key file'): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (err) {
    throw new Error(`${where} is not a readable private key: ${(err as Error).message}`, { cause: err });
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${where} holds a ${key.asymmetricKeyType ?? 'non-Ed25519'} key; an Ed25519 key is needed`);
  return key;
}

/** base64url (no padding) of the raw public key. */
export function pubkeyOf(key: KeyObject): string {
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { x?: string };
  if (!jwk.x) throw new Error('not an Ed25519 key');
  return jwk.x.replace(/=+$/, '');
}

/** This instance as other agents see it: its id, public key, and signatures made with its key. */
export class AgentIdentity {
  readonly pubkey: string;
  readonly agentId: string;
  private readonly key: KeyObject;

  constructor(key: KeyObject) {
    this.key = key;
    this.pubkey = pubkeyOf(key);
    this.agentId = agentIdOf(this.pubkey);
  }

  static fromFile(path: string): AgentIdentity {
    return new AgentIdentity(loadOrCreateKey(path));
  }

  /** base64url (no padding) Ed25519 signature over the message's UTF-8 bytes (NET-402). */
  sign(message: string): string {
    return b64url(sign(null, Buffer.from(message, 'utf8'), this.key));
  }

  safetyNumber(otherPubkey: string): string {
    return safetyNumber(this.pubkey, otherPubkey);
  }

  jwk(): ReturnType<typeof publicJwk> {
    return publicJwk(this.pubkey);
  }
}
