import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { fromB64url, sha256hex, verifySignature } from '@oneagento/network';
import type { AgentIdentity } from '@oneagento/network';

/**
 * End-to-end encryption between Node peers (ADR 0019 §3, wire v2). The handshake carries a
 * signed X25519 key from each side; the WebSocket frames are ChaCha20-Poly1305 under keys
 * derived from both, so a tunnel or proxy in between sees only ciphertext.
 */
export const E2E_VERSION = 1;
const PREFIX = 'agento-p2p-e2e/1';

/** What a side adds to its request or accept: its ephemeral key, signed by its identity key. */
export interface E2eOffer {
  v: number;
  key: string;
  sig: string;
}

export class E2eError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'E2eError';
  }
}

const trim = (url: string): string => url.replace(/\/+$/, '');

export function e2eRequestMessage(m: { initiatorId: string; receiverUrl: string; clientSecret: string; key: string; signedAt: number }): string {
  return `${PREFIX}|request|${m.initiatorId}|${trim(m.receiverUrl)}|${sha256hex(m.clientSecret)}|${m.key}|${m.signedAt}`;
}

export function e2eAcceptMessage(m: { receiverId: string; initiatorId: string; clientSecret: string; initiatorKey: string; receiverKey: string; signedAt: number }): string {
  return `${PREFIX}|accept|${m.receiverId}|${m.initiatorId}|${sha256hex(m.clientSecret)}|${m.initiatorKey}|${m.receiverKey}|${m.signedAt}`;
}

/** An offer as received: a well-formed object of this version, or undefined. */
export function parseOffer(raw: unknown): E2eOffer | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (o.v !== E2E_VERSION || typeof o.key !== 'string' || typeof o.sig !== 'string') return undefined;
  const key = fromB64url(o.key);
  if (!key || key.length !== 32) return undefined;
  return { v: E2E_VERSION, key: o.key, sig: o.sig };
}

/** True when `pubkey` (the peer's verified identity key) signed `offer` over `message`. */
export const offerVerifies = (pubkey: string, offer: E2eOffer, message: string): boolean => verifySignature(pubkey, message, offer.sig);

/** One side's key pair for one handshake. Thrown away once the session keys are made. */
export class Ephemeral {
  private privateKey: KeyObject | undefined;
  readonly key: string;

  constructor() {
    const pair = generateKeyPairSync('x25519');
    this.privateKey = pair.privateKey;
    this.key = (pair.publicKey.export({ format: 'jwk' }) as { x: string }).x;
  }

  /** The offer this side sends: its key and the identity signature over `message(key)`. */
  offer(identity: AgentIdentity, message: (key: string) => string): E2eOffer {
    return { v: E2E_VERSION, key: this.key, sig: identity.sign(message(this.key)) };
  }

  /** The shared secret with the peer's key; usable once. */
  agree(peerKey: string): Buffer {
    const own = this.privateKey;
    if (!own) throw new E2eError('this key was already used');
    this.privateKey = undefined;
    let shared: Buffer;
    try {
      shared = diffieHellman({ privateKey: own, publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peerKey }, format: 'jwk' }) });
    } catch {
      throw new E2eError('the peer sent an unusable key');
    }
    // A low-order point gives all zeros: the peer chose the "shared" key alone.
    if (shared.every((b) => b === 0)) throw new E2eError('the peer sent an unusable key');
    return shared;
  }
}

export interface SessionKeys {
  /** Initiator to receiver. */
  i2r: Buffer;
  r2i: Buffer;
  /** The initiator's WebSocket sign-in token (base64url). */
  wsToken: string;
}

/** HKDF-SHA256 over the shared secret, salted with the whole signed handshake. */
export function sessionKeys(shared: Buffer, transcript: { requestMessage: string; initiatorKey: string; acceptMessage: string; receiverKey: string }): SessionKeys {
  const salt = createHash('sha256').update([transcript.requestMessage, transcript.initiatorKey, transcript.acceptMessage, transcript.receiverKey].join('\n'), 'utf8').digest();
  const key = (info: string) => Buffer.from(hkdfSync('sha256', shared, salt, `agento-p2p/1 ${info}`, 32));
  return { i2r: key('i2r'), r2i: key('r2i'), wsToken: key('ws').toString('base64url') };
}

const nonceOf = (seq: number): Buffer => {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(BigInt(seq), 4);
  return n;
};
const aadOf = (sender: string, seq: number): Buffer => Buffer.from(`${PREFIX}|${sender}|${seq}`, 'utf8');

/**
 * One direction pair of an encrypted connection. `seal` makes the frame text to send; `open`
 * takes a received frame and gives its plaintext, refusing anything that does not decrypt or
 * that repeats or goes back in sequence.
 */
export class E2eChannel {
  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;
  private readonly ownId: string;
  private readonly peerId: string;
  private sendSeq = 0;
  private recvSeq = -1;

  constructor(o: { keys: SessionKeys; initiator: boolean; ownId: string; peerId: string }) {
    this.sendKey = o.initiator ? o.keys.i2r : o.keys.r2i;
    this.recvKey = o.initiator ? o.keys.r2i : o.keys.i2r;
    this.ownId = o.ownId;
    this.peerId = o.peerId;
  }

  seal(plaintext: string): string {
    const seq = this.sendSeq++;
    const cipher = createCipheriv('chacha20-poly1305', this.sendKey, nonceOf(seq), { authTagLength: 16 });
    cipher.setAAD(aadOf(this.ownId, seq), { plaintextLength: Buffer.byteLength(plaintext) });
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return JSON.stringify({ type: 'e2e', v: E2E_VERSION, seq, data: body.toString('base64url') });
  }

  open(frame: string): string {
    let parsed: { type?: unknown; v?: unknown; seq?: unknown; data?: unknown };
    try {
      parsed = JSON.parse(frame) as typeof parsed;
    } catch {
      throw new E2eError('not an encrypted frame');
    }
    if (parsed.type !== 'e2e' || parsed.v !== E2E_VERSION || typeof parsed.data !== 'string' || typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) {
      throw new E2eError('not an encrypted frame');
    }
    if (parsed.seq <= this.recvSeq) throw new E2eError('a repeated or out-of-order frame');
    const body = fromB64url(parsed.data);
    if (!body || body.length < 16) throw new E2eError('a damaged frame');
    try {
      const decipher = createDecipheriv('chacha20-poly1305', this.recvKey, nonceOf(parsed.seq), { authTagLength: 16 });
      decipher.setAAD(aadOf(this.peerId, parsed.seq), { plaintextLength: body.length - 16 });
      decipher.setAuthTag(body.subarray(body.length - 16));
      const plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString('utf8');
      this.recvSeq = parsed.seq;
      return plain;
    } catch {
      throw new E2eError('a frame that does not decrypt');
    }
  }
}
