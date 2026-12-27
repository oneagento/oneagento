import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import { MAX_SKEW_SECONDS, agentIdOf, sha256hex, verifySignature } from '@oneagento/network';
import type { AgentIdentity } from '@oneagento/network';

/**
 * WebRTC connection codes (spec 14 NET-701/702, ADR 0027): `AGENTO1:` + base64url (with padding)
 * of the zlib-compressed JSON `{v, role, agent_id, nonce, sdp, type}`, byte-compatible with
 * Python AgentO. Node adds `pubkey`, `signed_at` and `sig` (Python ignores fields it does not
 * know): a signed code proves which agent made it, and so the DTLS fingerprint in its SDP.
 */
export const CODE_PREFIX = 'AGENTO1:';
const CODE_VERSION = 1;
/** NET-702: inflating stops here (a real code is a few KiB). */
const MAX_DECODED_BYTES = 64 * 1024;
/** NET-511: a larger offer inside a handshake request is dropped. */
export const MAX_CODE_CHARS = 16 * 1024;
const SIGN_PREFIX = 'agento-webrtc/1';

export interface ConnectionCode {
  v: number;
  role: 'offer' | 'answer';
  agent_id: string;
  nonce: string;
  sdp: string;
  type: string;
  pubkey?: string;
  signed_at?: number;
  sig?: string;
}

/** A code that cannot be used; the message is what the operator or the agent reads. */
export class CodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodeError';
  }
}

// Python's json.dumps(separators=(",", ":")) keeps insertion order; so does JSON.stringify.
const ordered = (c: ConnectionCode): Record<string, unknown> => ({
  v: c.v, role: c.role, agent_id: c.agent_id, nonce: c.nonce, sdp: c.sdp, type: c.type,
  ...(c.pubkey ? { pubkey: c.pubkey, signed_at: c.signed_at, sig: c.sig } : {}),
});

/** NET-701. Python's urlsafe_b64encode keeps the `=` padding; Node's base64url drops it. */
export function encodeCode(c: ConnectionCode): string {
  const packed = deflateSync(Buffer.from(JSON.stringify(ordered(c)), 'utf8'), { level: 9 });
  return CODE_PREFIX + packed.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

/** NET-702: bounded inflate, then the shape. */
export function decodeCode(raw: string): ConnectionCode {
  const code = raw.trim();
  if (!code.startsWith(CODE_PREFIX)) throw new CodeError(`Not a valid OneAgento connection code — expected it to start with '${CODE_PREFIX}'.`);
  let data: unknown;
  try {
    const body = code.slice(CODE_PREFIX.length);
    if (!/^[A-Za-z0-9_-]*={0,2}$/.test(body)) throw new Error('not base64url');
    const json = inflateSync(Buffer.from(body, 'base64url'), { maxOutputLength: MAX_DECODED_BYTES });
    data = JSON.parse(json.toString('utf8'));
  } catch (err) {
    const why = err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' ? 'decoded payload exceeds the size limit' : err instanceof Error ? err.message : String(err);
    throw new CodeError(`Could not decode connection code: ${why}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || (data as { v?: unknown }).v !== CODE_VERSION) {
    throw new CodeError('Connection code is malformed or from an incompatible version.');
  }
  const o = data as Record<string, unknown>;
  for (const field of ['role', 'agent_id', 'nonce', 'sdp', 'type']) {
    if (typeof o[field] !== 'string' || !o[field]) throw new CodeError(`Connection code is missing required field '${field}'.`);
  }
  if (o.role !== 'offer' && o.role !== 'answer') throw new CodeError('Connection code is malformed or from an incompatible version.');
  return {
    v: CODE_VERSION, role: o.role, agent_id: o.agent_id as string, nonce: o.nonce as string, sdp: o.sdp as string, type: o.type as string,
    ...(typeof o.pubkey === 'string' ? { pubkey: o.pubkey } : {}),
    ...(typeof o.signed_at === 'number' ? { signed_at: o.signed_at } : {}),
    ...(typeof o.sig === 'string' ? { sig: o.sig } : {}),
  };
}

/** What a signed code's signature covers: everything that matters, the SDP (and so its DTLS fingerprint) included. */
export function codeMessage(c: Pick<ConnectionCode, 'role' | 'agent_id' | 'nonce' | 'sdp' | 'type'> & { signed_at: number }): string {
  return [SIGN_PREFIX, c.role, c.agent_id, sha256hex(c.nonce), sha256hex(c.sdp), c.type, String(c.signed_at)].join('|');
}

/** A code made by this agent, signed. */
export function makeCode(identity: AgentIdentity, c: { role: 'offer' | 'answer'; nonce: string; sdp: string; type: string }, nowSeconds: number): string {
  const base = { v: CODE_VERSION, role: c.role, agent_id: identity.agentId, nonce: c.nonce, sdp: c.sdp, type: c.type, signed_at: nowSeconds };
  return encodeCode({ ...base, pubkey: identity.pubkey, sig: identity.sign(codeMessage(base)) });
}

/**
 * Who made a code: the proven key, or why not. `unsigned` is a Python code (or one stripped of
 * its signature); anything else is a code that claims a signature and fails it.
 * A pasted code may take a while to arrive, so it may be up to `maxAgeSeconds` old.
 */
export function codeSigner(c: ConnectionCode, nowSeconds: number, maxAgeSeconds: number): { pubkey: string | null; problem: string | null } {
  if (!c.pubkey || !c.sig || c.signed_at === undefined) return { pubkey: null, problem: 'unsigned' };
  let id: string | undefined;
  try {
    id = agentIdOf(c.pubkey);
  } catch {
    id = undefined;
  }
  if (id !== c.agent_id) return { pubkey: null, problem: 'agent_id does not belong to the presented key' };
  if (c.signed_at > nowSeconds + MAX_SKEW_SECONDS || c.signed_at < nowSeconds - maxAgeSeconds - MAX_SKEW_SECONDS) return { pubkey: null, problem: 'the code has expired' };
  if (!verifySignature(c.pubkey, codeMessage({ ...c, signed_at: c.signed_at }), c.sig)) return { pubkey: null, problem: 'bad signature' };
  return { pubkey: c.pubkey, problem: null };
}

const fingerprints = (sdp: string): string[] => sdp.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('a=fingerprint:sha-256')).map((l) => l.slice(l.indexOf('fingerprint:') + 'fingerprint:'.length).trim());

/**
 * NET-710: a short number both operators can compare, from both sides' DTLS certificate
 * fingerprints. It is the same on both sides, and the same as Python's.
 */
export function dtlsSafetyNumber(localSdp: string, remoteSdp: string): string {
  const parts = [...fingerprints(localSdp), ...fingerprints(remoteSdp)].sort();
  const hex = createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');
  return [0, 4, 8, 12, 16, 20].map((i) => hex.slice(i, i + 4)).join('-');
}
