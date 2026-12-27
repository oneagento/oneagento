import { createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { agentIdOf, b64url, fromB64url, loadOrCreateKey, pubkeyOf } from '@oneagento/network';

/** Access tokens from `/oauth/token` live one hour (NET-212). */
export const TOKEN_TTL_SECONDS = 3600;
/** Clock difference tolerated when checking `exp` (NET-214). */
const LEEWAY_SECONDS = 30;
const LOOKS_LIKE_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/** The token key is its own file, never published: only this instance checks its tokens (SEC-V16). */
export const tokenKeyPath = (baseDir: string): string => join(baseDir, 'state', 'a2a_token_key.pem');

export interface A2aClaims {
  iss: string;
  sub: string;
  aud: string;
  scope: string;
  role: string;
  iat: number;
  exp: number;
  jti: string;
}

const encode = (value: unknown): string => b64url(Buffer.from(JSON.stringify(value), 'utf8'));

function decode(part: string): Record<string, unknown> | undefined {
  const bytes = fromB64url(part);
  if (!bytes) return undefined;
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Mints and checks the EdDSA access tokens of `/oauth/token` (NET-213, ADR 0018 §7). Unlike
 * Python, the key is separate from the agent identity, and every token names its issuer,
 * audience and key (`kid`), all of which are checked.
 */
export class TokenSigner {
  readonly kid: string;
  private readonly key: KeyObject;
  private readonly publicKey: KeyObject;

  constructor(key: KeyObject) {
    this.key = key;
    this.publicKey = createPublicKey(key);
    this.kid = agentIdOf(pubkeyOf(key));
  }

  static fromFile(path: string): TokenSigner {
    return new TokenSigner(loadOrCreateKey(path));
  }

  mint(m: { clientId: string; role: string; base: string; now?: number }): { token: string; claims: A2aClaims } {
    const iat = Math.floor((m.now ?? Date.now()) / 1000);
    const base = m.base.replace(/\/+$/, '');
    const claims: A2aClaims = { iss: base, sub: m.clientId, aud: base, scope: 'chat', role: m.role, iat, exp: iat + TOKEN_TTL_SECONDS, jti: randomBytes(16).toString('hex') };
    const input = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: this.kid })}.${encode(claims)}`;
    return { token: `${input}.${b64url(sign(null, Buffer.from(input, 'utf8'), this.key))}`, claims };
  }

  /** The claims of a token this instance minted for `base`, still valid; undefined otherwise. */
  check(token: string, base: string, now = Date.now()): A2aClaims | undefined {
    if (!LOOKS_LIKE_JWT.test(token) || token.startsWith('ak_')) return undefined;
    const [h = '', p = '', s = ''] = token.split('.');
    const header = decode(h);
    if (header?.alg !== 'EdDSA' || header.kid !== this.kid) return undefined;
    const sig = fromB64url(s);
    if (sig?.length !== 64) return undefined;
    try {
      if (!verify(null, Buffer.from(`${h}.${p}`, 'utf8'), this.publicKey, sig)) return undefined;
    } catch {
      return undefined;
    }
    const c = decode(p);
    if (!c) return undefined;
    const seconds = Math.floor(now / 1000);
    const want = base.replace(/\/+$/, '');
    const audOk = Array.isArray(c.aud) ? c.aud.includes(want) : c.aud === want;
    if (typeof c.sub !== 'string' || !c.sub || typeof c.exp !== 'number' || c.exp + LEEWAY_SECONDS < seconds) return undefined;
    if (c.iss !== want || !audOk) return undefined;
    return c as unknown as A2aClaims;
  }
}
