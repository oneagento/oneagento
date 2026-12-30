import type { Clock, PrincipalKind, TrustLevel } from '@oneagento/contracts';
import { registryKind } from '@oneagento/kernel';
import type { RateLimiter } from '@oneagento/kernel';
import type { ApiKeyStore } from './api-keys.ts';
import type { LoginService } from './logins.ts';
import type { Outbound } from './outbound.ts';
import type { PairingService } from './pairing.ts';

/** What a caller presented, in a form every surface (HTTP, WebSocket, chat channel) can fill in. */
export interface AuthContext {
  transport: 'http' | 'ws' | 'channel';
  /** Request headers with lower-case names. Empty for channels. */
  headers: Record<string, string>;
  /** Credentials carried in WebSocket subprotocols or a first frame: admin, apikey, visitor, jwt, device, login. */
  credentials: Record<string, string>;
  /** Address of the TCP peer. */
  clientHost?: string;
  channelType?: string;
  platformRef?: string;
  /** A connection that is open already and only asks whether its credential still stands: a token that ends soon may have ended. */
  openConnection?: boolean;
}

/** What an authenticator establishes. The chain turns it into a Principal using the role's policy. */
export interface Identity {
  kind: PrincipalKind;
  /** Stable within its kind. */
  id: string;
  /** Unset means the instance's default user. */
  userId?: string;
  /** Unset means the role named on the chain entry. */
  role?: string;
  trust?: TrustLevel;
  attributes?: Record<string, string>;
}

/**
 * "There was a credential for me, and it is not good." The next types are still asked, but the caller
 * never falls back to `local`. Returning nothing says "there was nothing for me to look at".
 */
export interface Refused {
  refused: true;
  /** For the operator's log, when the settings rather than the caller may be wrong. Never holds the credential. */
  hint?: string;
}
export const isRefused = (answer: Identity | Refused | undefined): answer is Refused => answer !== undefined && 'refused' in answer;

/**
 * "I cannot tell now." Thrown when the service that knows the answer does not give one. The caller hears
 * 503 instead of 401, so that nobody throws away a credential that is still good.
 */
export class SignInUnavailable extends Error {
  readonly code = 'sign_in_unavailable';
  readonly retryAfter: number;
  /** `too_many`: this address sent too many wrong credentials; it hears 429. */
  readonly reason: 'unavailable' | 'too_many';
  constructor(message: string, options: { retryAfter?: number; reason?: 'unavailable' | 'too_many' } = {}) {
    super(message);
    this.name = 'SignInUnavailable';
    this.retryAfter = options.retryAfter ?? 5;
    this.reason = options.reason ?? 'unavailable';
  }
}

/** By its code, not its class: a plugin may bring a copy of this package of its own. */
export const isSignInUnavailable = (err: unknown): err is SignInUnavailable => (err as { code?: unknown } | undefined)?.code === 'sign_in_unavailable';

export interface Authenticator {
  authenticate(ctx: AuthContext): Identity | Refused | undefined | Promise<Identity | Refused | undefined>;
}

/** Live providers: each is read at the moment of use, so rotation applies on the next request. */
export interface AuthServices {
  adminToken(): string | undefined;
  apiKeys(): ApiKeyStore | undefined;
  /** Device pairing, while `pairing.enabled` is on. Switching it off locks paired devices out at once. */
  pairing(): PairingService | undefined;
  /** Generated and stored on first use so visitor tokens survive a restart. */
  visitorSecret(): string | undefined;
  /** Resolves `${secret:NAME}` references in authenticator options. */
  resolveSecret(value: string | undefined): string | undefined;
  /** The user a chat-platform account is linked to, if any. */
  platformUser(channelType: string, platformRef: string): Promise<string | undefined>;
  /** Signs people in through Google, GitHub or a company. Needs the database. */
  logins(): LoginService | undefined;
  /** Calls an address from the settings and proves who is calling. */
  outbound(): Outbound;
  /** Per-minute counts, shared between servers where that is set up. */
  limiter: RateLimiter;
  clock: Clock;
}

export type AuthenticatorFactory = (options: Record<string, unknown>, services: AuthServices) => Authenticator;

/** Extension point: plugins add authenticator types by name; a later registration of a name replaces it. */
export const AUTHENTICATORS = registryKind<AuthenticatorFactory>('authenticator');

export function bearer(ctx: AuthContext): string {
  const h = ctx.headers.authorization ?? '';
  return /^bearer /i.test(h) ? h.slice(7).trim() : '';
}

/** Whether the caller presented a credential at all, in one of the places every surface knows. */
export function presentsCredential(ctx: AuthContext): boolean {
  const authorization = (ctx.headers.authorization ?? '').trim();
  return (authorization !== '' && !/^bearer$/i.test(authorization)) || Boolean(ctx.headers['x-api-key'] || ctx.headers['x-admin-token']) || Object.keys(ctx.credentials).length > 0;
}

export function httpContext(headers: Record<string, string | string[] | undefined>, clientHost?: string, transport: 'http' | 'ws' = 'http'): AuthContext {
  const flat: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) flat[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  const credentials: Record<string, string> = {};
  if (transport === 'ws') {
    // Browsers cannot set headers on a WebSocket, so credentials ride in subprotocol offers: `agento.<kind>.<value>`.
    for (const raw of (flat['sec-websocket-protocol'] ?? '').split(',')) {
      const m = /^agento\.([a-z]+)\.(.+)$/.exec(raw.trim());
      if (!m?.[1] || !m[2] || m[1] in credentials) continue;
      try {
        credentials[m[1]] = decodeURIComponent(m[2]);
      } catch {
        // a malformed offer is ignored
      }
    }
  }
  return { transport, headers: flat, credentials, clientHost };
}

export function channelContext(channelType: string, platformRef: string): AuthContext {
  return { transport: 'channel', headers: {}, credentials: {}, channelType, platformRef };
}
